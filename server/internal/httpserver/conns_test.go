package httpserver

import "testing"

func TestPendingConnsLimits(t *testing.T) {
	p := newPendingConns(3, 2)
	r1, res := p.acquire("a")
	if res != pendingOK {
		t.Fatal("first acquire failed")
	}
	if _, res = p.acquire("a"); res != pendingOK {
		t.Fatal("second acquire failed")
	}
	if _, res = p.acquire("a"); res != pendingIPFull {
		t.Fatalf("expected per-IP cap, got %v", res)
	}
	if _, res = p.acquire("b"); res != pendingOK {
		t.Fatal("other IP should succeed")
	}
	if _, res = p.acquire("c"); res != pendingGlobalFull {
		t.Fatalf("expected global cap, got %v", res)
	}
	r1()
	r1() // idempotent
	if p.total != 2 {
		t.Fatalf("release must run once, total=%d", p.total)
	}
	if _, res = p.acquire("c"); res != pendingOK {
		t.Fatal("slot should be free after release")
	}
}
