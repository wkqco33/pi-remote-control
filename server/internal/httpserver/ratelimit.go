package httpserver

import (
	"net"
	"net/http"
	"sync"
	"time"
)

const (
	defaultAuthFailureLimit  = 20
	defaultAuthFailureWindow = time.Minute
	maxLimiterEntries        = 4096
)

type failureBucket struct {
	count   int
	resetAt time.Time
}

// authLimiter tracks consecutive authentication failures per remote IP.
type authLimiter struct {
	mu      sync.Mutex
	limit   int
	window  time.Duration
	now     func() time.Time
	buckets map[string]failureBucket
}

func newAuthLimiter(limit int, window time.Duration) *authLimiter {
	if limit < 1 {
		limit = defaultAuthFailureLimit
	}
	if window <= 0 {
		window = defaultAuthFailureWindow
	}
	return &authLimiter{
		limit:   limit,
		window:  window,
		now:     time.Now,
		buckets: make(map[string]failureBucket),
	}
}

func (l *authLimiter) allow(ip string) bool {
	if ip == "" {
		return true
	}
	now := l.now()
	l.mu.Lock()
	defer l.mu.Unlock()

	b, ok := l.buckets[ip]
	if !ok {
		return true
	}
	if now.After(b.resetAt) {
		delete(l.buckets, ip)
		return true
	}
	return b.count < l.limit
}

func (l *authLimiter) recordFailure(ip string) int {
	if ip == "" {
		return 0
	}
	now := l.now()
	l.mu.Lock()
	defer l.mu.Unlock()

	if len(l.buckets) >= maxLimiterEntries {
		for k, v := range l.buckets {
			if now.After(v.resetAt) {
				delete(l.buckets, k)
			}
		}
	}

	b, ok := l.buckets[ip]
	if !ok || now.After(b.resetAt) {
		b = failureBucket{count: 1, resetAt: now.Add(l.window)}
		l.buckets[ip] = b
		return b.count
	}
	b.count++
	l.buckets[ip] = b
	return b.count
}

func (l *authLimiter) reset(ip string) {
	if ip == "" {
		return
	}
	l.mu.Lock()
	delete(l.buckets, ip)
	l.mu.Unlock()
}

func remoteIP(r *http.Request) string {
	if r == nil || r.RemoteAddr == "" {
		return ""
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}
