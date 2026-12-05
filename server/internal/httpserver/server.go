package httpserver

import (
	"encoding/json"
	"io"
	"io/fs"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
	"github.com/wkqco33/pi-remote-control/server/internal/config"
	"github.com/wkqco33/pi-remote-control/server/internal/hub"
	"github.com/wkqco33/pi-remote-control/server/internal/protocol"
)

const (
	agentQueueSize = 128
	// Launchers only receive session.spawn requests.
	launcherQueueSize = 64
	// Clients receive replay bursts of up to one ring buffer per subscribed session.
	clientQueueSize = 4096
)

// Server serves the embedded Web UI, REST endpoints, and WebSocket relays.
type Server struct {
	cfg           config.Config
	hub           *hub.Hub
	logger        *slog.Logger
	mux           *http.ServeMux
	limiter       *authLimiter
	startedAt     time.Time
	authFailures  atomic.Uint64
	rateLimited   atomic.Uint64
	droppedFrames atomic.Uint64

	agentReplacements atomic.Uint64
	// commandCounts has one entry per allowed client command and is read-only after New.
	commandCounts map[string]*atomic.Uint64

	rejectedConnections atomic.Uint64
	pending             *pendingConns
	draining            atomic.Bool
	peersMu             sync.Mutex
	peers               map[*wsPeer]struct{}
}

func New(cfg config.Config, h *hub.Hub, logger *slog.Logger) *Server {
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	s := &Server{
		cfg:       cfg,
		hub:       h,
		logger:    logger,
		mux:       http.NewServeMux(),
		limiter:   newAuthLimiter(defaultAuthFailureLimit, defaultAuthFailureWindow),
		startedAt: time.Now(),
		pending:   newPendingConns(maxPendingConns, maxPendingConnsPerIP),
		peers:     make(map[*wsPeer]struct{}),

		commandCounts: newCommandCounts(),
	}
	h.SetOnAgentReplace(func(sessionID string) {
		s.agentReplacements.Add(1)
		s.logger.Warn("agent connection replaced", "sessionId", sessionID)
	})
	s.routes()
	return s
}

func (s *Server) Handler() http.Handler {
	return s.mux
}

func (s *Server) routes() {
	s.mux.HandleFunc("/healthz", s.handleHealth)
	s.mux.HandleFunc("/readyz", s.handleReady)
	s.mux.HandleFunc("/metrics", s.handleMetrics)
	s.mux.HandleFunc("/api/sessions", s.handleSessions)
	s.mux.HandleFunc("/api/browser-auth", s.handleBrowserAuth)
	s.mux.HandleFunc("/ws/agent", s.handleAgentWS)
	s.mux.HandleFunc("/ws/client", s.handleClientWS)
	s.mux.HandleFunc("/ws/launcher", s.handleLauncherWS)

	sub, err := fs.Sub(staticFS, "static")
	if err != nil {
		panic(err)
	}
	static, err := newStaticHandler(sub)
	if err != nil {
		panic(err)
	}
	s.mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		static.ServeHTTP(w, r)
	})
}

func (s *Server) handleReady(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodGet && s.draining.Load() {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"status": "draining"})
		return
	}
	s.handleHealth(w, r)
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"status":    "ok",
		"sessions":  len(s.hub.ListSessions()),
		"clients":   s.hub.ClientCount(),
		"launchers": s.hub.LauncherCount(),
		"uptimeSec": int64(time.Since(s.startedAt).Seconds()),
		"metrics": map[string]uint64{
			"authFailures":        s.authFailures.Load(),
			"rateLimited":         s.rateLimited.Load(),
			"droppedFrames":       s.droppedFrames.Load(),
			"rejectedConnections": s.rejectedConnections.Load(),
		},
	})
}

func (s *Server) handleSessions(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	ip := s.remoteIP(r)
	if !s.limiter.allow(ip) {
		s.rateLimited.Add(1)
		s.logger.Warn("sessions api rate limited", "remoteAddr", ip)
		w.Header().Set("Retry-After", "60")
		writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "rate limited"})
		return
	}
	if !tokenMatchesAny(s.tokens(), extractBearerToken(r), s.cfg.DevNoAuth) {
		s.authFailures.Add(1)
		s.limiter.recordFailure(ip)
		s.logger.Warn("sessions api unauthorized", "remoteAddr", ip)
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "unauthorized"})
		return
	}
	s.limiter.reset(ip)
	writeJSON(w, http.StatusOK, map[string]any{
		"sessions": s.hub.ListSessions(),
	})
}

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
					if allowed == "*" || strings.EqualFold(allowed, origin) {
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
	if !s.limiter.allow(ip) {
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
	if err != nil || !protocol.ValidSessionID(hello.SessionID) {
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
		s.limiter.recordFailure(ip)
		s.logger.Warn("agent auth failed", "sessionId", hello.SessionID, "host", hello.Host, "remoteAddr", ip)
		s.sendWSError(conn, hello.SessionID, "unauthorized", "invalid server token")
		return
	}
	s.limiter.reset(ip)
	release()
	_ = conn.SetReadDeadline(time.Time{})

	peer := newWSPeer(conn, s.cfg.PingInterval, agentQueueSize)
	peer.logger = s.logger
	peer.role = "agent"
	peer.id = hello.SessionID
	peer.onDrop = func() { s.droppedFrames.Add(1) }
	gen := s.hub.RegisterAgent(hello, peer.enqueue)
	s.logger.Info("agent connected", "sessionId", hello.SessionID, "host", hello.Host, "remoteAddr", ip)
	s.registerPeer(peer)
	defer func() {
		s.unregisterPeer(peer)
		peer.close()
		s.hub.UnregisterAgent(hello.SessionID, gen, "connection closed")
		s.logger.Info("agent disconnected", "sessionId", hello.SessionID)
	}()

	go peer.writeLoop()

	conn.SetPongHandler(func(string) error {
		_ = conn.SetReadDeadline(time.Now().Add(s.cfg.PingInterval * 2))
		return nil
	})
	_ = conn.SetReadDeadline(time.Now().Add(s.cfg.PingInterval * 2))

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
		_ = conn.SetReadDeadline(time.Now().Add(s.cfg.PingInterval * 2))
		if env.Type == protocol.TypePing {
			if pong, err := protocol.NewEnvelope(protocol.TypePong, hello.SessionID, nil); err == nil {
				peer.enqueue(pong)
			}
			continue
		}
		s.hub.HandleAgentEvent(hello.SessionID, env)
	}
}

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
	if err != nil || strings.TrimSpace(hello.ClientID) == "" {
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
			s.limiter.recordFailure(ip)
			s.logger.Warn("client auth failed", "clientId", hello.ClientID, "remoteAddr", ip)
			s.sendWSError(conn, "", "unauthorized", "invalid server token")
			return
		}
		hello.ClientID = browserClientID(cookieToken, cookie, hello.ClientID)
		timer := time.AfterFunc(time.Until(expires), func() { _ = conn.Close() })
		defer timer.Stop()
	}
	s.limiter.reset(ip)
	release()
	_ = conn.SetReadDeadline(time.Time{})

	peer := newWSPeer(conn, s.cfg.PingInterval, clientQueueSize)
	peer.logger = s.logger
	peer.role = "client"
	peer.id = hello.ClientID
	peer.onDrop = func() { s.droppedFrames.Add(1) }
	// A silently dropped event cannot be recovered; reconnecting replays it.
	peer.closeOnOverflow = true
	gen, welcome := s.hub.RegisterClient(hello.ClientID, peer.enqueue)
	s.logger.Info("client connected", "clientId", hello.ClientID, "remoteAddr", ip)
	s.registerPeer(peer)
	defer func() {
		s.unregisterPeer(peer)
		peer.close()
		s.hub.UnregisterClient(hello.ClientID, gen)
		s.logger.Info("client disconnected", "clientId", hello.ClientID)
	}()

	go peer.writeLoop()

	if welcomeEnv, err := protocol.NewEnvelope(protocol.TypeClientWelcome, "", welcome); err == nil {
		peer.enqueue(welcomeEnv)
	}

	conn.SetPongHandler(func(string) error {
		_ = conn.SetReadDeadline(time.Now().Add(s.cfg.PingInterval * 2))
		return nil
	})
	_ = conn.SetReadDeadline(time.Now().Add(s.cfg.PingInterval * 2))

	for {
		var env protocol.Envelope
		if err := conn.ReadJSON(&env); err != nil {
			if websocket.IsUnexpectedCloseError(err, websocket.CloseNormalClosure, websocket.CloseGoingAway) {
				s.logger.Warn("client read error", "clientId", hello.ClientID, "error", err.Error())
			} else {
				s.logger.Debug("client read loop ended", "clientId", hello.ClientID, "error", err.Error())
			}
			return
		}
		_ = conn.SetReadDeadline(time.Now().Add(s.cfg.PingInterval * 2))

		switch env.Type {
		case protocol.TypePing:
			if pong, err := protocol.NewEnvelope(protocol.TypePong, "", nil); err == nil {
				peer.enqueue(pong)
			}
		case protocol.TypeSessionSubscribe:
			sub, err := protocol.DecodePayload[protocol.SessionSubscribePayload](env.Payload)
			if err != nil || !protocol.ValidSessionID(sub.SessionID) {
				s.logger.Warn("invalid session.subscribe payload", "clientId", hello.ClientID, "error", errString(err))
				continue
			}
			s.hub.Subscribe(hello.ClientID, sub.SessionID, sub.LastSeq)
		case protocol.TypeSessionUnsub:
			sub, err := protocol.DecodePayload[protocol.SessionSubscribePayload](env.Payload)
			if err != nil || !protocol.ValidSessionID(sub.SessionID) {
				s.logger.Warn("invalid session.unsubscribe payload", "clientId", hello.ClientID, "error", errString(err))
				continue
			}
			s.hub.Unsubscribe(hello.ClientID, sub.SessionID)
		case protocol.TypeSessionSpawn:
			s.auditClientCommand(hello.ClientID, ip, env)
			s.hub.HandleSpawn(hello.ClientID, env)
		default:
			if !protocol.IsClientCommand(env.Type) {
				s.logger.Warn("client message type rejected", "clientId", hello.ClientID, "type", clipLog(env.Type, maxLoggedType), "remoteAddr", ip)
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
		s.limiter.recordFailure(ip)
		s.logger.Warn("launcher auth failed", "launcherId", hello.LauncherID, "host", clipLog(hello.Host, maxLoggedID), "remoteAddr", ip)
		s.sendWSError(conn, "", "unauthorized", "invalid server token")
		return
	}
	s.limiter.reset(ip)
	release()
	_ = conn.SetReadDeadline(time.Time{})

	peer := newWSPeer(conn, s.cfg.PingInterval, launcherQueueSize)
	peer.logger = s.logger
	peer.role = "launcher"
	peer.id = hello.LauncherID
	peer.onDrop = func() { s.droppedFrames.Add(1) }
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

	conn.SetPongHandler(func(string) error {
		_ = conn.SetReadDeadline(time.Now().Add(s.cfg.PingInterval * 2))
		return nil
	})
	_ = conn.SetReadDeadline(time.Now().Add(s.cfg.PingInterval * 2))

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
		_ = conn.SetReadDeadline(time.Now().Add(s.cfg.PingInterval * 2))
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

func (s *Server) sendWSError(conn *websocket.Conn, sessionID string, code string, message string) {
	if env, err := protocol.NewEnvelope(protocol.TypeError, sessionID, protocol.ErrorPayload{
		Code:    code,
		Message: message,
	}); err == nil {
		_ = conn.SetWriteDeadline(time.Now().Add(2 * time.Second))
		_ = conn.WriteJSON(env)
	}
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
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
