package httpserver

import "sync"

const (
	maxPendingConns      = 64
	maxPendingConnsPerIP = 8
)

// pendingConns bounds WebSocket connections that have not finished authenticating.
type pendingConns struct {
	mu       sync.Mutex
	maxTotal int
	maxPerIP int
	total    int
	perIP    map[string]int
}

type pendingResult int

const (
	pendingOK pendingResult = iota
	pendingGlobalFull
	pendingIPFull
)

func newPendingConns(maxTotal, maxPerIP int) *pendingConns {
	return &pendingConns{maxTotal: maxTotal, maxPerIP: maxPerIP, perIP: make(map[string]int)}
}

// acquire reserves a slot. The returned release func is idempotent.
func (p *pendingConns) acquire(ip string) (release func(), res pendingResult) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.total >= p.maxTotal {
		return nil, pendingGlobalFull
	}
	if p.perIP[ip] >= p.maxPerIP {
		return nil, pendingIPFull
	}
	p.total++
	p.perIP[ip]++
	var once sync.Once
	return func() {
		once.Do(func() {
			p.mu.Lock()
			defer p.mu.Unlock()
			p.total--
			if p.perIP[ip] <= 1 {
				delete(p.perIP, ip)
			} else {
				p.perIP[ip]--
			}
		})
	}, pendingOK
}
