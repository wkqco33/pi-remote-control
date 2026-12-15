package httpserver

import (
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	"github.com/wkqco33/pi-remote-control/server/internal/protocol"
)

func (s *Server) upgrader() websocket.Upgrader {
	return websocket.Upgrader{
		ReadBufferSize:  8192,
		WriteBufferSize: 8192,
		CheckOrigin: func(r *http.Request) bool {
			origin := strings.TrimSpace(r.Header.Get("Origin"))
			if origin == "" {
				return true
			}
			if len(s.cfg.AllowedOrigins) > 0 {
				for _, allowed := range s.cfg.AllowedOrigins {
					if allowed == "*" {
						// Wildcard is a development-only escape hatch; config
						// validation rejects it unless DevNoAuth is set.
						if s.cfg.DevNoAuth {
							return true
						}
						continue
					}
					if strings.EqualFold(allowed, origin) {
						return true
					}
				}
				return false
			}
			u, err := url.Parse(origin)
			if err != nil {
				return false
			}
			return strings.EqualFold(u.Host, r.Host)
		},
	}
}

// admitWS runs the pre-upgrade checks. On success the caller owns release and must
// call it when the authentication phase ends.
func (s *Server) admitWS(w http.ResponseWriter, ip string, kind string) (release func(), ok bool) {
	if s.draining.Load() {
		s.rejectedConnections.Add(1)
		w.Header().Set("Retry-After", "5")
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "server shutting down"})
		return nil, false
	}
	if !s.limiter.allow(rateLimitKey(ip, "ws-"+kind)) {
		s.rateLimited.Add(1)
		s.logger.Warn("websocket rate limited", "kind", kind, "remoteAddr", ip)
		w.Header().Set("Retry-After", "60")
		writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "rate limited"})
		return nil, false
	}
	release, res := s.pending.acquire(ip)
	switch res {
	case pendingGlobalFull:
		s.rejectedConnections.Add(1)
		s.logger.Warn("websocket pending limit reached", "kind", kind, "scope", "global", "remoteAddr", ip)
		w.Header().Set("Retry-After", "5")
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "too many pending connections"})
		return nil, false
	case pendingIPFull:
		s.rejectedConnections.Add(1)
		s.logger.Warn("websocket pending limit reached", "kind", kind, "scope", "ip", "remoteAddr", ip)
		w.Header().Set("Retry-After", "5")
		writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "too many pending connections"})
		return nil, false
	}
	return release, true
}

func (s *Server) registerPeer(p *wsPeer) {
	s.peersMu.Lock()
	s.peers[p] = struct{}{}
	s.peersMu.Unlock()
	// BeginShutdown may have taken its snapshot before this peer was added.
	if s.draining.Load() {
		closePeerGoingAway(p, time.Now().Add(time.Second))
	}
}

func (s *Server) unregisterPeer(p *wsPeer) {
	s.peersMu.Lock()
	delete(s.peers, p)
	s.peersMu.Unlock()
}

// BeginShutdown marks the server as draining and closes every live WebSocket with 1001.
func (s *Server) BeginShutdown() {
	if !s.draining.CompareAndSwap(false, true) {
		return
	}
	s.peersMu.Lock()
	live := make([]*wsPeer, 0, len(s.peers))
	for p := range s.peers {
		live = append(live, p)
	}
	s.peersMu.Unlock()
	s.logger.Info("draining websocket peers", "count", len(live))
	// One shared deadline and parallel closes bound the drain to about a second,
	// however many peers are stuck behind a slow write.
	deadline := time.Now().Add(time.Second)
	var wg sync.WaitGroup
	for _, p := range live {
		wg.Add(1)
		go func() {
			defer wg.Done()
			closePeerGoingAway(p, deadline)
		}()
	}
	wg.Wait()
}

func closePeerGoingAway(p *wsPeer, deadline time.Time) {
	msg := websocket.FormatCloseMessage(websocket.CloseGoingAway, "server shutting down")
	_ = p.conn.WriteControl(websocket.CloseMessage, msg, deadline)
	_ = p.conn.Close()
}

func (s *Server) sendWSError(conn *websocket.Conn, sessionID string, code string, message string) {
	if env, err := protocol.NewEnvelope(protocol.TypeError, sessionID, protocol.ErrorPayload{
		Code:    code,
		Message: message,
	}); err == nil {
		_ = conn.SetWriteDeadline(time.Now().Add(2 * time.Second))
		_ = conn.WriteJSON(env)
	}
}

func errString(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

type wsPeer struct {
	closeOnOverflow bool

	conn         *websocket.Conn
	pingInterval time.Duration
	out          chan protocol.Envelope
	closeOnce    sync.Once
	done         chan struct{}
	logger       *slog.Logger
	role         string
	id           string
	onDrop       func()
}

func newWSPeer(conn *websocket.Conn, pingInterval time.Duration, queueSize int) *wsPeer {
	return &wsPeer{
		conn:         conn,
		pingInterval: pingInterval,
		out:          make(chan protocol.Envelope, queueSize),
		done:         make(chan struct{}),
	}
}

func (s *Server) newPeer(conn *websocket.Conn, role, id string, queueSize int) *wsPeer {
	peer := newWSPeer(conn, s.cfg.PingInterval, queueSize)
	peer.logger = s.logger
	peer.role = role
	peer.id = id
	peer.onDrop = func() { s.droppedFrames.Add(1) }
	return peer
}

func (p *wsPeer) startRead() {
	p.conn.SetPongHandler(func(string) error {
		p.refreshReadDeadline()
		return nil
	})
	p.refreshReadDeadline()
}

func (p *wsPeer) refreshReadDeadline() {
	_ = p.conn.SetReadDeadline(time.Now().Add(p.pingInterval * 2))
}

func (p *wsPeer) enqueue(env protocol.Envelope) bool {
	select {
	case <-p.done:
		return false
	default:
	}
	select {
	case p.out <- env:
		return true
	default:
		if p.onDrop != nil {
			p.onDrop()
		}
		if p.logger != nil {
			p.logger.Warn("websocket send queue full, dropping frame", "role", p.role, "id", p.id, "type", env.Type, "closeOnOverflow", p.closeOnOverflow)
		}
		// Slow consumer: never block the hub lock or other peers.
		if p.closeOnOverflow {
			p.close()
			// Closing may flush to the network, so keep it off the caller's lock.
			go func() { _ = p.conn.Close() }()
		}
		return false
	}
}

func (p *wsPeer) close() {
	p.closeOnce.Do(func() {
		close(p.done)
	})
}

func (p *wsPeer) writeLoop() {
	ticker := time.NewTicker(p.pingInterval)
	defer ticker.Stop()

	for {
		select {
		case <-p.done:
			return
		case env := <-p.out:
			_ = p.conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
			if err := p.conn.WriteJSON(env); err != nil {
				if p.logger != nil {
					p.logger.Debug("websocket write failed", "role", p.role, "id", p.id, "error", err.Error())
				}
				_ = p.conn.Close()
				return
			}
		case <-ticker.C:
			_ = p.conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
			if err := p.conn.WriteMessage(websocket.PingMessage, nil); err != nil {
				if p.logger != nil {
					p.logger.Debug("websocket ping failed", "role", p.role, "id", p.id, "error", err.Error())
				}
				_ = p.conn.Close()
				return
			}
		}
	}
}
