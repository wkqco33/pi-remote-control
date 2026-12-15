package httpserver

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/wkqco33/pi-remote-control/server/internal/config"
	"github.com/wkqco33/pi-remote-control/server/internal/hub"
	"github.com/wkqco33/pi-remote-control/server/internal/protocol"
)

func guardConfig() config.Config {
	return config.Config{
		ServerToken:     "top-secret",
		RingBufferSize:  16,
		MaxMessageBytes: 1 << 20,
		AuthTimeout:     2 * time.Second,
		PingInterval:    10 * time.Second,
	}
}

func newGuardServer(t *testing.T) (*Server, *httptest.Server, string) {
	t.Helper()
	srv := New(guardConfig(), hub.New(16, 1<<20), testLogger())
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)
	return srv, ts, "ws" + strings.TrimPrefix(ts.URL, "http")
}

func dialStatus(t *testing.T, url string) (*websocket.Conn, int) {
	t.Helper()
	c, resp, err := websocket.DefaultDialer.Dial(url, nil)
	if err != nil {
		if resp == nil {
			t.Fatalf("dial: %v", err)
		}
		return nil, resp.StatusCode
	}
	return c, http.StatusSwitchingProtocols
}

func agentHello(token string) protocol.Envelope {
	env, _ := protocol.NewEnvelope(protocol.TypeAgentHello, "s1", protocol.AgentHelloPayload{
		ServerToken: token, SessionID: "s1", Host: "h", Cwd: "/tmp", State: "idle", ProtocolVersion: 1,
	})
	return env
}

func TestRateLimitedBeforeUpgrade(t *testing.T) {
	srv, ts, wsBase := newGuardServer(t)
	for i := 0; i < defaultAuthFailureLimit; i++ {
		for _, scope := range []string{"ws-agent", "ws-client"} {
			srv.limiter.recordFailure(rateLimitKey("127.0.0.1", scope))
		}
	}
	for _, path := range []string{"/ws/agent", "/ws/client"} {
		resp, err := http.Get(ts.URL + path)
		if err != nil {
			t.Fatal(err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusTooManyRequests || resp.Header.Get("Retry-After") != "60" {
			t.Fatalf("%s: status=%d retry=%q", path, resp.StatusCode, resp.Header.Get("Retry-After"))
		}
		if _, code := dialStatus(t, wsBase+path); code != http.StatusTooManyRequests {
			t.Fatalf("%s dial status %d", path, code)
		}
	}
	if srv.rateLimited.Load() == 0 {
		t.Fatal("rateLimited not incremented")
	}
}

func TestPendingCapsAndReleaseOnAuthFailure(t *testing.T) {
	srv, _, wsBase := newGuardServer(t)
	srv.pending = newPendingConns(2, 1)

	c1, code := dialStatus(t, wsBase+"/ws/agent")
	if code != http.StatusSwitchingProtocols {
		t.Fatalf("first dial %d", code)
	}
	defer c1.Close()
	// Same IP, per-IP cap 1.
	if _, code = dialStatus(t, wsBase+"/ws/agent"); code != http.StatusTooManyRequests {
		t.Fatalf("expected 429, got %d", code)
	}
	if srv.rejectedConnections.Load() != 1 {
		t.Fatalf("rejectedConnections=%d", srv.rejectedConnections.Load())
	}

	// Auth failure releases the slot.
	_ = c1.WriteJSON(agentHello("wrong"))
	var env protocol.Envelope
	if err := c1.ReadJSON(&env); err != nil || env.Type != protocol.TypeError {
		t.Fatalf("expected error frame: %v %#v", err, env)
	}
	deadline := time.Now().Add(2 * time.Second)
	for {
		c2, code := dialStatus(t, wsBase+"/ws/agent")
		if code == http.StatusSwitchingProtocols {
			_ = c2.Close()
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("slot not released, last status %d", code)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestPendingGlobalCap(t *testing.T) {
	srv, _, wsBase := newGuardServer(t)
	srv.pending = newPendingConns(1, 5)
	c1, code := dialStatus(t, wsBase+"/ws/client")
	if code != http.StatusSwitchingProtocols {
		t.Fatalf("first dial %d", code)
	}
	defer c1.Close()
	_, code = dialStatus(t, wsBase+"/ws/client")
	if code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503, got %d", code)
	}
}

func TestPendingReleasedAfterSuccessfulAuth(t *testing.T) {
	srv, _, wsBase := newGuardServer(t)
	srv.pending = newPendingConns(1, 1)
	c1, _ := dialStatus(t, wsBase+"/ws/agent")
	defer c1.Close()
	_ = c1.WriteJSON(agentHello("top-secret"))
	deadline := time.Now().Add(2 * time.Second)
	for {
		c2, code := dialStatus(t, wsBase+"/ws/client")
		if code == http.StatusSwitchingProtocols {
			_ = c2.Close()
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("slot not released after auth, status %d", code)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestBeginShutdownClosesPeersAndDrains(t *testing.T) {
	srv, ts, wsBase := newGuardServer(t)
	c, _ := dialStatus(t, wsBase+"/ws/agent")
	defer c.Close()
	_ = c.WriteJSON(agentHello("top-secret"))
	deadline := time.Now().Add(2 * time.Second)
	for {
		srv.peersMu.Lock()
		n := len(srv.peers)
		srv.peersMu.Unlock()
		if n == 1 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("peer not registered")
		}
		time.Sleep(5 * time.Millisecond)
	}

	srv.BeginShutdown()
	srv.BeginShutdown() // idempotent

	_ = c.SetReadDeadline(time.Now().Add(2 * time.Second))
	for {
		_, _, err := c.ReadMessage()
		if err == nil {
			continue
		}
		if !websocket.IsCloseError(err, websocket.CloseGoingAway) {
			t.Fatalf("expected close 1001, got %v", err)
		}
		break
	}

	resp, err := http.Get(ts.URL + "/readyz")
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("readyz status %d", resp.StatusCode)
	}
	resp, err = http.Get(ts.URL + "/healthz")
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("healthz status %d", resp.StatusCode)
	}
	if _, code := dialStatus(t, wsBase+"/ws/agent"); code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 while draining, got %d", code)
	}
}
