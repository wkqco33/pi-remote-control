package httpserver

import (
	"encoding/json"
	"io"
	"io/fs"
	"log/slog"
	"net/http"
	"sync"
	"sync/atomic"
	"time"

	"github.com/wkqco33/pi-remote-control/server/internal/config"
	"github.com/wkqco33/pi-remote-control/server/internal/hub"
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
	if !s.limiter.allow(rateLimitKey(ip, "sessions")) {
		s.rateLimited.Add(1)
		s.logger.Warn("sessions api rate limited", "remoteAddr", ip)
		w.Header().Set("Retry-After", "60")
		writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "rate limited"})
		return
	}
	if !tokenMatchesAny(s.tokens(), extractBearerToken(r), s.cfg.DevNoAuth) {
		s.authFailures.Add(1)
		s.limiter.recordFailure(rateLimitKey(ip, "sessions"))
		s.logger.Warn("sessions api unauthorized", "remoteAddr", ip)
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "unauthorized"})
		return
	}
	s.limiter.reset(rateLimitKey(ip, "sessions"))
	writeJSON(w, http.StatusOK, map[string]any{
		"sessions": s.hub.ListSessions(),
	})
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}
