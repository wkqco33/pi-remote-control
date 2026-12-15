package httpserver

import (
	"log/slog"
	"sync/atomic"

	"github.com/wkqco33/pi-remote-control/server/internal/protocol"
)

// tokens returns the primary server token followed by the previous tokens.
func (s *Server) tokens() []string {
	return s.cfg.AcceptedTokens()
}

func newCommandCounts() map[string]*atomic.Uint64 {
	counts := make(map[string]*atomic.Uint64, len(protocol.ClientCommandTypes))
	for _, t := range protocol.ClientCommandTypes {
		counts[t] = new(atomic.Uint64)
	}
	return counts
}

// auditClientCommand counts an allowed client command and logs who sent what.
// It never logs prompt text, attachments or pairing codes.
func (s *Server) auditClientCommand(clientID, remoteAddr string, env protocol.Envelope) {
	if c := s.commandCounts[env.Type]; c != nil {
		c.Add(1)
	}
	sessionID := env.SessionID
	if sessionID == "" {
		if p, err := protocol.DecodePayload[struct {
			SessionID string `json:"sessionId"`
		}](env.Payload); err == nil {
			sessionID = p.SessionID
		}
	}
	// Client-controlled strings are bounded so a frame cannot inflate the log.
	if !protocol.ValidSessionID(sessionID) {
		sessionID = ""
	}
	attrs := []any{"clientId", clipLog(clientID, maxLoggedID), "sessionId", sessionID, "type", env.Type, "remoteAddr", remoteAddr}
	switch env.Type {
	case protocol.TypeApprovalResponse:
		if p, err := protocol.DecodePayload[protocol.ApprovalResponsePayload](env.Payload); err == nil {
			attrs = append(attrs, slog.String("requestId", clipLog(p.RequestID, maxLoggedID)), slog.Bool("approved", p.Approved))
		}
	case protocol.TypeApprovalMode:
		if p, err := protocol.DecodePayload[protocol.ApprovalModePayload](env.Payload); err == nil {
			attrs = append(attrs, slog.Bool("autoApprove", p.AutoApprove))
		}
	case protocol.TypeSessionSpawn:
		if p, err := protocol.DecodePayload[protocol.SessionSpawnPayload](env.Payload); err == nil {
			attrs = append(attrs,
				slog.String("launcherId", clipLog(p.LauncherID, maxLoggedID)),
				slog.String("cwd", clipLog(p.Cwd, maxLoggedCwd)),
				slog.String("requestId", clipLog(p.RequestID, maxLoggedID)))
		}
	}
	s.logger.Info("client command", attrs...)
}

const (
	maxLoggedID   = 128
	maxLoggedType = 64
	maxLoggedCwd  = 256
)

// clipLog truncates a client-controlled string before it is logged.
func clipLog(s string, max int) string {
	if len(s) <= max {
		return s
	}
	return s[:max] + "…"
}
