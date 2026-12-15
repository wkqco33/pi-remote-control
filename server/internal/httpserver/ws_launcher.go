package httpserver

import (
	"net/http"
	"time"

	"github.com/gorilla/websocket"
	"github.com/wkqco33/pi-remote-control/server/internal/protocol"
)

// Launchers only receive session.spawn requests.
const launcherQueueSize = 64

func (s *Server) handleLauncherWS(w http.ResponseWriter, r *http.Request) {
	ip := s.remoteIP(r)
	release, ok := s.admitWS(w, ip, "launcher")
	if !ok {
		return
	}
	defer release()
	up := s.upgrader()
	conn, err := up.Upgrade(w, r, nil)
	if err != nil {
		s.logger.Warn("launcher websocket upgrade failed", "remoteAddr", ip, "error", err.Error())
		return
	}
	defer conn.Close()

	conn.SetReadLimit(s.cfg.MaxMessageBytes)
	_ = conn.SetReadDeadline(time.Now().Add(s.cfg.AuthTimeout))

	var helloEnv protocol.Envelope
	if err := conn.ReadJSON(&helloEnv); err != nil || helloEnv.Type != protocol.TypeLauncherHello {
		s.logger.Warn("launcher hello invalid", "remoteAddr", ip, "error", errString(err))
		s.sendWSError(conn, "", "auth_required", "expected launcher.hello first frame")
		return
	}
	hello, err := protocol.DecodePayload[protocol.LauncherHelloPayload](helloEnv.Payload)
	if err == nil {
		err = hello.Validate()
	}
	if err != nil {
		s.logger.Warn("launcher hello payload invalid", "remoteAddr", ip, "error", err.Error())
		s.sendWSError(conn, "", "invalid_hello", "invalid launcher.hello payload")
		return
	}
	if hello.ProtocolVersion != 0 && hello.ProtocolVersion != protocol.ProtocolVersion {
		s.logger.Warn("launcher unsupported protocol version", "launcherId", hello.LauncherID, "protocolVersion", hello.ProtocolVersion, "remoteAddr", ip)
		s.sendWSError(conn, "", "unsupported_protocol", "unsupported protocol version")
		return
	}
	if !tokenMatchesAny(s.tokens(), hello.ServerToken, s.cfg.DevNoAuth) {
		s.authFailures.Add(1)
		s.limiter.recordFailure(rateLimitKey(ip, "ws-launcher"))
		s.logger.Warn("launcher auth failed", "launcherId", hello.LauncherID, "host", clipLog(hello.Host, maxLoggedID), "remoteAddr", ip)
		s.sendWSError(conn, "", "unauthorized", "invalid server token")
		return
	}
	s.limiter.reset(rateLimitKey(ip, "ws-launcher"))
	release()
	_ = conn.SetReadDeadline(time.Time{})

	peer := s.newPeer(conn, "launcher", hello.LauncherID, launcherQueueSize)
	replaced := func() {
		msg := websocket.FormatCloseMessage(websocket.ClosePolicyViolation, "replaced")
		_ = conn.WriteControl(websocket.CloseMessage, msg, time.Now().Add(time.Second))
		_ = conn.Close()
	}
	gen := s.hub.RegisterLauncher(hello, peer.enqueue, func() { go replaced() })
	s.logger.Info("launcher connected", "launcherId", hello.LauncherID, "host", clipLog(hello.Host, maxLoggedID), "remoteAddr", ip)
	s.registerPeer(peer)
	defer func() {
		s.unregisterPeer(peer)
		peer.close()
		s.hub.UnregisterLauncher(hello.LauncherID, gen)
		s.logger.Info("launcher disconnected", "launcherId", hello.LauncherID)
	}()

	go peer.writeLoop()

	peer.startRead()

	for {
		var env protocol.Envelope
		if err := conn.ReadJSON(&env); err != nil {
			if websocket.IsUnexpectedCloseError(err, websocket.CloseNormalClosure, websocket.CloseGoingAway) {
				s.logger.Warn("launcher read error", "launcherId", hello.LauncherID, "error", err.Error())
			} else {
				s.logger.Debug("launcher read loop ended", "launcherId", hello.LauncherID, "error", err.Error())
			}
			return
		}
		peer.refreshReadDeadline()
		if env.Type == protocol.TypePing {
			if pong, err := protocol.NewEnvelope(protocol.TypePong, "", nil); err == nil {
				peer.enqueue(pong)
			}
			continue
		}
		if !s.hub.HandleLauncherEvent(hello.LauncherID, env) {
			s.logger.Warn("launcher message type ignored", "launcherId", hello.LauncherID, "type", clipLog(env.Type, maxLoggedType))
		}
	}
}
