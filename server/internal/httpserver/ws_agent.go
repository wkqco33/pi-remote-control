package httpserver

import (
	"net/http"
	"time"

	"github.com/gorilla/websocket"
	"github.com/wkqco33/pi-remote-control/server/internal/protocol"
)

const agentQueueSize = 128

func (s *Server) handleAgentWS(w http.ResponseWriter, r *http.Request) {
	ip := s.remoteIP(r)
	release, ok := s.admitWS(w, ip, "agent")
	if !ok {
		return
	}
	defer release()
	up := s.upgrader()
	conn, err := up.Upgrade(w, r, nil)
	if err != nil {
		s.logger.Warn("agent websocket upgrade failed", "remoteAddr", ip, "error", err.Error())
		return
	}
	defer conn.Close()

	conn.SetReadLimit(s.cfg.MaxMessageBytes)
	_ = conn.SetReadDeadline(time.Now().Add(s.cfg.AuthTimeout))

	var helloEnv protocol.Envelope
	if err := conn.ReadJSON(&helloEnv); err != nil || helloEnv.Type != protocol.TypeAgentHello {
		s.logger.Warn("agent hello invalid", "remoteAddr", ip, "error", errString(err))
		s.sendWSError(conn, "", "auth_required", "expected agent.hello first frame")
		return
	}
	hello, err := protocol.DecodePayload[protocol.AgentHelloPayload](helloEnv.Payload)
	if err == nil {
		err = hello.Validate()
	}
	if err != nil {
		s.logger.Warn("agent hello payload invalid", "remoteAddr", ip, "error", errString(err))
		s.sendWSError(conn, "", "invalid_hello", "invalid agent.hello payload")
		return
	}
	if hello.ProtocolVersion != 0 && hello.ProtocolVersion != protocol.ProtocolVersion {
		s.logger.Warn("agent unsupported protocol version", "sessionId", hello.SessionID, "protocolVersion", hello.ProtocolVersion, "remoteAddr", ip)
		s.sendWSError(conn, hello.SessionID, "unsupported_protocol", "unsupported protocol version")
		return
	}
	if hello.PreviousSessionID != "" && !protocol.ValidSessionID(hello.PreviousSessionID) {
		// Only used to let the web follow a replaced session, so drop it rather than refuse the agent.
		s.logger.Warn("agent previousSessionId invalid", "sessionId", hello.SessionID, "remoteAddr", ip)
		hello.PreviousSessionID = ""
	}
	if hello.ReplaceReason != "" && !protocol.ValidReplaceReason(hello.ReplaceReason) {
		s.logger.Warn("agent replaceReason invalid", "sessionId", hello.SessionID, "remoteAddr", ip)
		hello.ReplaceReason = ""
	}
	if !tokenMatchesAny(s.tokens(), hello.ServerToken, s.cfg.DevNoAuth) {
		s.authFailures.Add(1)
		s.limiter.recordFailure(rateLimitKey(ip, "ws-agent"))
		s.logger.Warn("agent auth failed", "sessionId", hello.SessionID, "host", clipLog(hello.Host, maxLoggedID), "remoteAddr", ip)
		s.sendWSError(conn, hello.SessionID, "unauthorized", "invalid server token")
		return
	}
	s.limiter.reset(rateLimitKey(ip, "ws-agent"))
	release()
	_ = conn.SetReadDeadline(time.Time{})

	peer := s.newPeer(conn, "agent", hello.SessionID, agentQueueSize)
	gen := s.hub.RegisterAgent(hello, peer.enqueue)
	s.logger.Info("agent connected", "sessionId", hello.SessionID, "host", clipLog(hello.Host, maxLoggedID), "remoteAddr", ip)
	s.registerPeer(peer)
	defer func() {
		s.unregisterPeer(peer)
		peer.close()
		s.hub.UnregisterAgent(hello.SessionID, gen, "connection closed")
		s.logger.Info("agent disconnected", "sessionId", hello.SessionID)
	}()

	go peer.writeLoop()

	peer.startRead()

	for {
		var env protocol.Envelope
		if err := conn.ReadJSON(&env); err != nil {
			if websocket.IsUnexpectedCloseError(err, websocket.CloseNormalClosure, websocket.CloseGoingAway) {
				s.logger.Warn("agent read error", "sessionId", hello.SessionID, "error", err.Error())
			} else {
				s.logger.Debug("agent read loop ended", "sessionId", hello.SessionID, "error", err.Error())
			}
			return
		}
		peer.refreshReadDeadline()
		if env.Type == protocol.TypePing {
			if pong, err := protocol.NewEnvelope(protocol.TypePong, hello.SessionID, nil); err == nil {
				peer.enqueue(pong)
			}
			continue
		}
		s.hub.HandleAgentEvent(hello.SessionID, gen, env)
	}
}
