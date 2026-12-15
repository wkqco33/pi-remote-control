package httpserver

import (
	"sync"
	"time"
)

const (
	defaultAuthFailureLimit  = 20
	defaultAuthFailureWindow = time.Minute
	maxLimiterEntries        = 4096
)

// rateLimitKey scopes a failure budget to one remote IP and endpoint pair so a
// successful login or a noisy endpoint cannot reset failures for another one.
func rateLimitKey(ip, scope string) string {
	return scope + "|" + ip
}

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

	b, exists := l.buckets[ip]
	if !exists && len(l.buckets) >= maxLimiterEntries {
		l.pruneLocked(now)
	}
	if !exists || now.After(b.resetAt) {
		b = failureBucket{count: 1, resetAt: now.Add(l.window)}
		l.buckets[ip] = b
		return b.count
	}
	b.count++
	l.buckets[ip] = b
	return b.count
}

// pruneLocked drops expired buckets, then the oldest live one if the table is
// still full, so spoofed addresses cannot grow it without bound.
func (l *authLimiter) pruneLocked(now time.Time) {
	for k, v := range l.buckets {
		if now.After(v.resetAt) {
			delete(l.buckets, k)
		}
	}
	if len(l.buckets) < maxLimiterEntries {
		return
	}
	var oldestKey string
	var oldest time.Time
	for k, v := range l.buckets {
		if oldestKey == "" || v.resetAt.Before(oldest) {
			oldestKey = k
			oldest = v.resetAt
		}
	}
	if oldestKey != "" {
		delete(l.buckets, oldestKey)
	}
}

func (l *authLimiter) reset(ip string) {
	if ip == "" {
		return
	}
	l.mu.Lock()
	delete(l.buckets, ip)
	l.mu.Unlock()
}
