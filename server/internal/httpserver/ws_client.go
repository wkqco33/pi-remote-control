package httpserver

import (
	"net/http"
	"time"

	"github.com/gorilla/websocket"
	"github.com/wkqco33/pi-remote-control/server/internal/protocol"
)

// Clients receive replay bursts of up to one ring buffer per subscribed session.
const clientQueueSize = 4096

func (s *Server) handleClientWS(w http.ResponseWriter, r *http.Request) {
	ip := s.remoteIP(r)
	release, ok := s.admitWS(w, ip, "client")
	if !ok {
		return
	}
	defer release()
	up := s.upgrader()
	conn, err := up.Upgrade(w, r, nil)
	if err != nil {
		s.logger.Warn("client websocket upgrade failed", "remoteAddr", ip, "error", err.Error())
		return
	}
	defer conn.Close()

	conn.SetReadLimit(s.cfg.MaxMessageBytes)
	_ = conn.SetReadDeadline(time.Now().Add(s.cfg.AuthTimeout))

	var helloEnv protocol.Envelope
	if err := conn.ReadJSON(&helloEnv); err != nil || helloEnv.Type != protocol.TypeClientHello {
		s.logger.Warn("client hello invalid", "remoteAddr", ip, "error", errString(err))
		s.sendWSError(conn, "", "auth_required", "expected client.hello first frame")
		return
	}
	hello, err := protocol.DecodePayload[protocol.ClientHelloPayload](helloEnv.Payload)
	if err != nil || !protocol.ValidClientID(hello.ClientID) {
		s.logger.Warn("client hello payload invalid", "remoteAddr", ip, "error", errString(err))
		s.sendWSError(conn, "", "invalid_hello", "invalid client.hello payload")
		return
	}
	if !tokenMatchesAny(s.tokens(), hello.ServerToken, s.cfg.DevNoAuth) {
		var cookie, cookieToken string
		var expires time.Time
		if hello.ServerToken == "" {
			cookie, expires, cookieToken = verifyBrowserAuth(r, s.tokens(), time.Now())
		}
		if expires.IsZero() {
			s.authFailures.Add(1)
			s.limiter.recordFailure(rateLimitKey(ip, "ws-client"))
			s.logger.Warn("client auth failed", "clientId", clipLog(hello.ClientID, maxLoggedID), "remoteAddr", ip)
			s.sendWSError(conn, "", "unauthorized", "invalid server token")
			return
		}
		hello.ClientID = browserClientID(cookieToken, cookie, hello.ClientID)
		if !protocol.ValidClientID(hello.ClientID) {
			s.logger.Warn("client identity invalid", "remoteAddr", ip)
			s.sendWSError(conn, "", "invalid_hello", "invalid client identity")
			return
		}
		timer := time.AfterFunc(time.Until(expires), func() { _ = conn.Close() })
		defer timer.Stop()
	}
	s.limiter.reset(rateLimitKey(ip, "ws-client"))
	release()
	_ = conn.SetReadDeadline(time.Time{})

	peer := s.newPeer(conn, "client", hello.ClientID, clientQueueSize)
	// A silently dropped event cannot be recovered; reconnecting replays it.
	peer.closeOnOverflow = true
	gen, welcome := s.hub.RegisterClient(hello.ClientID, peer.enqueue)
	s.logger.Info("client connected", "clientId", clipLog(hello.ClientID, maxLoggedID), "remoteAddr", ip)
	s.registerPeer(peer)
	defer func() {
		s.unregisterPeer(peer)
		peer.close()
		s.hub.UnregisterClient(hello.ClientID, gen)
		s.logger.Info("client disconnected", "clientId", clipLog(hello.ClientID, maxLoggedID))
	}()

	go peer.writeLoop()

	if welcomeEnv, err := protocol.NewEnvelope(protocol.TypeClientWelcome, "", welcome); err == nil {
		peer.enqueue(welcomeEnv)
	}

	peer.startRead()

	for {
		var env protocol.Envelope
		if err := conn.ReadJSON(&env); err != nil {
			if websocket.IsUnexpectedCloseError(err, websocket.CloseNormalClosure, websocket.CloseGoingAway) {
				s.logger.Warn("client read error", "clientId", clipLog(hello.ClientID, maxLoggedID), "error", err.Error())
			} else {
				s.logger.Debug("client read loop ended", "clientId", clipLog(hello.ClientID, maxLoggedID), "error", err.Error())
			}
			return
		}
		peer.refreshReadDeadline()

		switch env.Type {
		case protocol.TypePing:
			if pong, err := protocol.NewEnvelope(protocol.TypePong, "", nil); err == nil {
				peer.enqueue(pong)
			}
		case protocol.TypeSessionSubscribe:
			sub, err := protocol.DecodePayload[protocol.SessionSubscribePayload](env.Payload)
			if err != nil || !protocol.ValidSessionID(sub.SessionID) {
				s.logger.Warn("invalid session.subscribe payload", "clientId", clipLog(hello.ClientID, maxLoggedID), "error", errString(err))
				continue
			}
			s.hub.Subscribe(hello.ClientID, sub.SessionID, sub.LastSeq)
		case protocol.TypeSessionUnsub:
			sub, err := protocol.DecodePayload[protocol.SessionSubscribePayload](env.Payload)
			if err != nil || !protocol.ValidSessionID(sub.SessionID) {
				s.logger.Warn("invalid session.unsubscribe payload", "clientId", clipLog(hello.ClientID, maxLoggedID), "error", errString(err))
				continue
			}
			s.hub.Unsubscribe(hello.ClientID, sub.SessionID)
		case protocol.TypeSessionSpawn:
			s.auditClientCommand(hello.ClientID, ip, env)
			s.hub.HandleSpawn(hello.ClientID, env)
		default:
			if !protocol.IsClientCommand(env.Type) {
				s.logger.Warn("client message type rejected", "clientId", clipLog(hello.ClientID, maxLoggedID), "type", clipLog(env.Type, maxLoggedType), "remoteAddr", ip)
				if errEnv, err := protocol.NewEnvelope(protocol.TypeError, env.SessionID, protocol.ErrorPayload{
					Code:    "unsupported_type",
					Message: "unsupported message type",
				}); err == nil {
					peer.enqueue(errEnv)
				}
				continue
			}
			s.auditClientCommand(hello.ClientID, ip, env)
			s.hub.HandleClientCommand(hello.ClientID, env)
		}
	}
}
