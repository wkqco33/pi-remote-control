package httpserver

import (
	"fmt"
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

func TestAuthLimiterScopesAndCapacity(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	l := newAuthLimiter(2, time.Minute)
	l.now = func() time.Time { return now }

	metrics := rateLimitKey("10.0.0.1", "metrics")
	sessions := rateLimitKey("10.0.0.1", "sessions")
	l.recordFailure(metrics)
	l.recordFailure(metrics)
	if l.allow(metrics) {
		t.Fatal("metrics scope should be blocked")
	}
	if !l.allow(sessions) {
		t.Fatal("sessions scope must have its own failure budget")
	}
	l.reset(metrics)
	if !l.allow(metrics) {
		t.Fatal("reset should clear only its scope")
	}

	for i := 0; i < maxLimiterEntries+50; i++ {
		l.recordFailure(rateLimitKey(fmt.Sprintf("198.51.100.%d", i%65536)+fmt.Sprintf("-%d", i), "client"))
	}
	if len(l.buckets) > maxLimiterEntries {
		t.Fatalf("limiter grew to %d buckets, cap %d", len(l.buckets), maxLimiterEntries)
	}
}
