package httpserver

import (
	"fmt"
	"io"
	"net/http"
	"slices"
	"time"
)

type metricSample struct {
	name, help, kind string
	value            float64
}

// handleMetrics serves Prometheus text exposition format 0.0.4.
func (s *Server) handleMetrics(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", "GET")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	ip := s.remoteIP(r)
	if !s.limiter.allow(rateLimitKey(ip, "metrics")) {
		s.rateLimited.Add(1)
		s.logger.Warn("metrics rate limited", "remoteAddr", ip)
		w.Header().Set("Retry-After", "60")
		http.Error(w, "rate limited", http.StatusTooManyRequests)
		return
	}
	if !tokenMatchesAny(s.tokens(), extractBearerToken(r), s.cfg.DevNoAuth) {
		s.authFailures.Add(1)
		s.limiter.recordFailure(rateLimitKey(ip, "metrics"))
		s.logger.Warn("metrics unauthorized", "remoteAddr", ip)
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	s.limiter.reset(rateLimitKey(ip, "metrics"))
	w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
	s.writeMetrics(w)
}

func (s *Server) writeMetrics(w io.Writer) {
	samples := []metricSample{
		{"pi_remote_sessions", "Connected agent sessions.", "gauge", float64(len(s.hub.ListSessions()))},
		{"pi_remote_clients", "Connected clients.", "gauge", float64(s.hub.ClientCount())},
		{"pi_remote_launchers", "Connected launchers.", "gauge", float64(s.hub.LauncherCount())},
		{"pi_remote_uptime_seconds", "Seconds since the server started.", "gauge", time.Since(s.startedAt).Seconds()},
		{"pi_remote_auth_failures_total", "Failed authentication attempts.", "counter", float64(s.authFailures.Load())},
		{"pi_remote_rate_limited_total", "Requests rejected by the rate limiter.", "counter", float64(s.rateLimited.Load())},
		{"pi_remote_dropped_frames_total", "WebSocket frames dropped on full queues.", "counter", float64(s.droppedFrames.Load())},
		{"pi_remote_rejected_connections_total", "Connections rejected before authentication.", "counter", float64(s.rejectedConnections.Load())},
		{"pi_remote_agent_replacements_total", "Agent connections replaced by a newer one.", "counter", float64(s.agentReplacements.Load())},
	}
	for _, m := range samples {
		fmt.Fprintf(w, "# HELP %s %s\n# TYPE %s %s\n%s %s\n", m.name, m.help, m.name, m.kind, m.name, formatMetric(m.value))
	}
	const name = "pi_remote_client_commands_total"
	fmt.Fprintf(w, "# HELP %s Allowed client commands received, by message type.\n# TYPE %s counter\n", name, name)
	types := make([]string, 0, len(s.commandCounts))
	for t := range s.commandCounts {
		types = append(types, t)
	}
	slices.Sort(types)
	for _, t := range types {
		fmt.Fprintf(w, "%s{type=%q} %d\n", name, t, s.commandCounts[t].Load())
	}
}

func formatMetric(v float64) string {
	return fmt.Sprintf("%g", v)
}
