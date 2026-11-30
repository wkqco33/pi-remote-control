package httpserver

import (
	"testing"
	"time"
)

func TestAuthLimiterBlocksAndResets(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	l := newAuthLimiter(3, time.Minute)
	l.now = func() time.Time { return now }

	if !l.allow("10.0.0.1") {
		t.Fatal("expected initial request to be allowed")
	}
	l.recordFailure("10.0.0.1")
	l.recordFailure("10.0.0.1")
	if !l.allow("10.0.0.1") {
		t.Fatal("expected 2 failures < limit 3 to still be allowed")
	}
	l.recordFailure("10.0.0.1")
	if l.allow("10.0.0.1") {
		t.Fatal("expected 3 failures to block")
	}
	if !l.allow("10.0.0.2") {
		t.Fatal("expected other IP to remain allowed")
	}

	now = now.Add(61 * time.Second)
	if !l.allow("10.0.0.1") {
		t.Fatal("expected window expiration to allow again")
	}

	l.recordFailure("10.0.0.1")
	l.recordFailure("10.0.0.1")
	l.recordFailure("10.0.0.1")
	l.reset("10.0.0.1")
	if !l.allow("10.0.0.1") {
		t.Fatal("expected reset to clear block")
	}
}
