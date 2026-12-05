package httpserver

import (
	"io"
	"log/slog"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/wkqco33/pi-remote-control/server/internal/protocol"
)

func launcherHello(token, id string) protocol.LauncherHelloPayload {
	return protocol.LauncherHelloPayload{ServerToken: token, LauncherID: id, Host: "box", Roots: []string{"/work", "/src"}, Version: "0.1.0", ProtocolVersion: 1}
}

func rawLauncher(t *testing.T, wsBase string) *websocket.Conn {
	t.Helper()
	c, _, err := websocket.DefaultDialer.Dial(wsBase+"/ws/launcher", nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = c.Close() })
	return c
}

func dialLauncher(t *testing.T, wsBase string, hello protocol.LauncherHelloPayload) *websocket.Conn {
	t.Helper()
	c := rawLauncher(t, wsBase)
	env, _ := protocol.NewEnvelope(protocol.TypeLauncherHello, "", hello)
	if err := c.WriteJSON(env); err != nil {
		t.Fatal(err)
	}
	return c
}

func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timeout waiting for %s", what)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// readUntil returns the first frame of the given type, skipping others.
func readUntil(t *testing.T, c *websocket.Conn, typ string) protocol.Envelope {
	t.Helper()
	for i := 0; i < 20; i++ {
		if env := readEnv(t, c); env.Type == typ {
			return env
		}
	}
	t.Fatalf("no %s frame", typ)
	return protocol.Envelope{}
}

func TestLauncherHelloRejected(t *testing.T) {
	long := strings.Repeat("a", 254)
	tests := []struct {
		name  string
		hello protocol.LauncherHelloPayload
		code  string
	}{
		{"bad id", launcherHello("top-secret", "a b"), "invalid_hello"},
		{"empty id", launcherHello("top-secret", ""), "invalid_hello"},
		{"host too long", func() protocol.LauncherHelloPayload { h := launcherHello("top-secret", "l1"); h.Host = long; return h }(), "invalid_hello"},
		{"too many roots", func() protocol.LauncherHelloPayload {
			h := launcherHello("top-secret", "l1")
			h.Roots = make([]string, 17)
			return h
		}(), "invalid_hello"},
		{"wrong protocol", func() protocol.LauncherHelloPayload {
			h := launcherHello("top-secret", "l1")
			h.ProtocolVersion = 99
			return h
		}(), "unsupported_protocol"},
		{"bad token", launcherHello("wrong", "l1"), "unauthorized"},
	}
	for _, tt := range tests {
		srv, _, wsBase := newServerWith(t, guardConfig(), nil)
		c := dialLauncher(t, wsBase, tt.hello)
		env := readEnv(t, c)
		payload, _ := protocol.DecodePayload[protocol.ErrorPayload](env.Payload)
		if env.Type != protocol.TypeError || payload.Code != tt.code {
			t.Errorf("%s: got %s/%s, want error/%s", tt.name, env.Type, payload.Code, tt.code)
		}
		_ = c.SetReadDeadline(time.Now().Add(2 * time.Second))
		if _, _, err := c.ReadMessage(); err == nil {
			t.Errorf("%s: connection must close", tt.name)
		}
		if srv.hub.LauncherCount() != 0 {
			t.Errorf("%s: launcher registered", tt.name)
		}
	}
}

func TestLauncherWrongFirstFrame(t *testing.T) {
	_, _, wsBase := newServerWith(t, guardConfig(), nil)
	c := rawLauncher(t, wsBase)
	env, _ := protocol.NewEnvelope(protocol.TypeAgentHello, "", nil)
	_ = c.WriteJSON(env)
	got := readEnv(t, c)
	payload, _ := protocol.DecodePayload[protocol.ErrorPayload](got.Payload)
	if payload.Code != "auth_required" {
		t.Fatalf("code = %q", payload.Code)
	}
}

func TestLauncherUpdatesAndWelcome(t *testing.T) {
	srv, _, wsBase := newServerWith(t, guardConfig(), nil)
	client, welcome := dialClient(t, wsBase, "top-secret", "web-1")
	w, _ := protocol.DecodePayload[protocol.ClientWelcomePayload](welcome.Payload)
	if w.Launchers == nil || len(w.Launchers) != 0 {
		t.Fatalf("welcome launchers = %#v", w.Launchers)
	}
	if !strings.Contains(string(welcome.Payload), `"launchers":[]`) {
		t.Fatalf("welcome must carry launchers:[] — %s", welcome.Payload)
	}

	l := dialLauncher(t, wsBase, launcherHello("top-secret", "l1"))
	upd := readUntil(t, client, protocol.TypeLaunchersUpdate)
	p, _ := protocol.DecodePayload[protocol.LaunchersUpdatePayload](upd.Payload)
	if len(p.Launchers) != 1 || p.Launchers[0].LauncherID != "l1" || p.Launchers[0].Host != "box" || len(p.Launchers[0].Roots) != 2 || p.Launchers[0].ConnectedAt == 0 {
		t.Fatalf("update = %#v", p)
	}
	_, welcome2 := dialClient(t, wsBase, "top-secret", "web-2")
	w2, _ := protocol.DecodePayload[protocol.ClientWelcomePayload](welcome2.Payload)
	if len(w2.Launchers) != 1 {
		t.Fatalf("late client welcome launchers = %#v", w2.Launchers)
	}

	_ = l.Close()
	upd = readUntil(t, client, protocol.TypeLaunchersUpdate)
	p, _ = protocol.DecodePayload[protocol.LaunchersUpdatePayload](upd.Payload)
	if len(p.Launchers) != 0 {
		t.Fatalf("after disconnect = %#v", p)
	}
	waitFor(t, "launcher gone", func() bool { return srv.hub.LauncherCount() == 0 })
}

func TestLauncherReplacedClosesOldWith1008(t *testing.T) {
	srv, _, wsBase := newServerWith(t, guardConfig(), nil)
	old := dialLauncher(t, wsBase, launcherHello("top-secret", "l1"))
	waitFor(t, "first launcher", func() bool { return srv.hub.LauncherCount() == 1 })
	_ = dialLauncher(t, wsBase, launcherHello("top-secret", "l1"))

	_ = old.SetReadDeadline(time.Now().Add(2 * time.Second))
	var closeErr *websocket.CloseError
	for {
		_, _, err := old.ReadMessage()
		if err == nil {
			continue
		}
		var ok bool
		if closeErr, ok = err.(*websocket.CloseError); !ok {
			t.Fatalf("err = %v", err)
		}
		break
	}
	if closeErr.Code != websocket.ClosePolicyViolation || closeErr.Text != "replaced" {
		t.Fatalf("close = %d %q", closeErr.Code, closeErr.Text)
	}
	time.Sleep(50 * time.Millisecond)
	if srv.hub.LauncherCount() != 1 {
		t.Fatal("old connection teardown must not unregister the replacement")
	}
}

func spawnFrame(launcherID, cwd, requestID string) protocol.Envelope {
	env, _ := protocol.NewEnvelope(protocol.TypeSessionSpawn, "", protocol.SessionSpawnPayload{LauncherID: launcherID, Cwd: cwd, RequestID: requestID})
	return env
}

func TestSpawnEndToEnd(t *testing.T) {
	buf := &lockedBuffer{}
	logger := slog.New(slog.NewTextHandler(buf, &slog.HandlerOptions{Level: slog.LevelDebug}))
	srv, _, wsBase := newServerWith(t, guardConfig(), logger)
	launcher := dialLauncher(t, wsBase, launcherHello("top-secret", "l1"))
	waitFor(t, "launcher", func() bool { return srv.hub.LauncherCount() == 1 })
	c1, _ := dialClient(t, wsBase, "top-secret", "web-1")
	c2, _ := dialClient(t, wsBase, "top-secret", "web-2")

	_ = c1.WriteJSON(spawnFrame("l1", "/work/proj", "req-1"))
	fwd := readUntil(t, launcher, protocol.TypeSessionSpawn)
	if fwd.ClientID != "web-1" {
		t.Fatalf("clientId = %q", fwd.ClientID)
	}
	req, _ := protocol.DecodePayload[protocol.SessionSpawnPayload](fwd.Payload)
	if req.Cwd != "/work/proj" || req.RequestID != "req-1" || req.LauncherID != "l1" {
		t.Fatalf("forwarded %#v", req)
	}

	pid, ok := int64(4242), true
	reply, _ := protocol.NewEnvelope(protocol.TypeSpawnResult, "", protocol.SpawnResultPayload{RequestID: "req-1", LauncherID: "l1", OK: &ok, PID: &pid})
	reply.ClientID = fwd.ClientID
	_ = launcher.WriteJSON(reply)
	got := readUntil(t, c1, protocol.TypeSpawnResult)
	res, _ := protocol.DecodePayload[protocol.SpawnResultPayload](got.Payload)
	if res.RequestID != "req-1" || res.PID == nil || *res.PID != 4242 {
		t.Fatalf("result %#v", res)
	}

	// c2 must see nothing; ping it to prove the stream is quiet up to a later frame.
	ping, _ := protocol.NewEnvelope(protocol.TypePing, "", nil)
	_ = c2.WriteJSON(ping)
	for {
		env := readEnv(t, c2)
		if env.Type == protocol.TypeSpawnResult {
			t.Fatal("other client got spawn.result")
		}
		if env.Type == protocol.TypePong {
			break
		}
	}

	logs := buf.String()
	for _, want := range []string{"type=session.spawn", "launcherId=l1", "cwd=/work/proj", "requestId=req-1"} {
		if !strings.Contains(logs, want) {
			t.Errorf("audit log missing %q", want)
		}
	}
	if strings.Contains(logs, "top-secret") {
		t.Error("log leaks token")
	}
	if srv.commandCounts[protocol.TypeSessionSpawn].Load() != 1 {
		t.Fatal("session.spawn not counted")
	}
}

func TestSpawnOfflineInvalidAndRateLimit(t *testing.T) {
	_, _, wsBase := newServerWith(t, guardConfig(), nil)
	c, _ := dialClient(t, wsBase, "top-secret", "web-1")

	_ = c.WriteJSON(spawnFrame("ghost", "/w", "r1"))
	res, _ := protocol.DecodePayload[protocol.SpawnResultPayload](readUntil(t, c, protocol.TypeSpawnResult).Payload)
	if res.Code != "launcher_offline" || res.Message != "launcher is not connected" || res.OK == nil || *res.OK {
		t.Fatalf("offline = %#v", res)
	}
	_ = c.WriteJSON(spawnFrame("ghost", "", "r2"))
	res, _ = protocol.DecodePayload[protocol.SpawnResultPayload](readUntil(t, c, protocol.TypeSpawnResult).Payload)
	if res.Code != "invalid_request" {
		t.Fatalf("invalid = %#v", res)
	}
	for i := 3; i <= 10; i++ { // invalid requests do not count; r1 + these 8 = 9 attempts so far
		_ = c.WriteJSON(spawnFrame("ghost", "/w", "r"+string(rune('0'+i%10))))
		readUntil(t, c, protocol.TypeSpawnResult)
	}
	_ = c.WriteJSON(spawnFrame("ghost", "/w", "last"))
	_ = c.WriteJSON(spawnFrame("ghost", "/w", "limited"))
	var codes []string
	for len(codes) < 2 {
		r, _ := protocol.DecodePayload[protocol.SpawnResultPayload](readUntil(t, c, protocol.TypeSpawnResult).Payload)
		codes = append(codes, r.Code)
	}
	if codes[0] != "launcher_offline" { // the 10th attempt is still allowed
		t.Fatalf("codes = %v", codes)
	}
	if codes[1] != "rate_limited" {
		t.Fatalf("expected rate_limited as the final result, got %v", codes)
	}
}

func TestLauncherIgnoresBadMessages(t *testing.T) {
	buf := &lockedBuffer{}
	logger := slog.New(slog.NewTextHandler(buf, &slog.HandlerOptions{Level: slog.LevelDebug}))
	srv, _, wsBase := newServerWith(t, guardConfig(), logger)
	launcher := dialLauncher(t, wsBase, launcherHello("top-secret", "l1"))
	waitFor(t, "launcher", func() bool { return srv.hub.LauncherCount() == 1 })
	c, _ := dialClient(t, wsBase, "top-secret", "web-1")

	unknown, _ := protocol.NewEnvelope("bogus.launcher.type", "", nil)
	_ = launcher.WriteJSON(unknown)
	yes := true
	for _, p := range []protocol.SpawnResultPayload{{RequestID: "bad id", OK: &yes}, {RequestID: "r1"}} {
		env, _ := protocol.NewEnvelope(protocol.TypeSpawnResult, "", p)
		env.ClientID = "web-1"
		_ = launcher.WriteJSON(env)
	}
	// Valid result after the bad ones proves the connection survived and order held.
	good, _ := protocol.NewEnvelope(protocol.TypeSpawnResult, "", protocol.SpawnResultPayload{RequestID: "ok1", OK: &yes})
	good.ClientID = "web-1"
	_ = launcher.WriteJSON(good)
	res, _ := protocol.DecodePayload[protocol.SpawnResultPayload](readUntil(t, c, protocol.TypeSpawnResult).Payload)
	if res.RequestID != "ok1" {
		t.Fatalf("first delivered result = %#v, bad ones must be dropped", res)
	}
	if !strings.Contains(buf.String(), "launcher message type ignored") {
		t.Error("unknown type must be logged")
	}
}

func TestLauncherBusyWhenQueueFull(t *testing.T) {
	srv, _, wsBase := newServerWith(t, guardConfig(), nil)
	// Register directly so the queue never drains.
	srv.hub.RegisterLauncher(launcherHello("", "stuck"), func(protocol.Envelope) bool { return false }, nil)
	c, _ := dialClient(t, wsBase, "top-secret", "web-1")
	_ = c.WriteJSON(spawnFrame("stuck", "/w", "r1"))
	res, _ := protocol.DecodePayload[protocol.SpawnResultPayload](readUntil(t, c, protocol.TypeSpawnResult).Payload)
	if res.Code != "launcher_busy" {
		t.Fatalf("result = %#v", res)
	}
}

func TestLauncherClosedOnShutdown(t *testing.T) {
	srv, _, wsBase := newServerWith(t, guardConfig(), nil)
	l := dialLauncher(t, wsBase, launcherHello("top-secret", "l1"))
	waitFor(t, "launcher", func() bool { return srv.hub.LauncherCount() == 1 })
	waitFor(t, "peer registered", func() bool {
		srv.peersMu.Lock()
		defer srv.peersMu.Unlock()
		return len(srv.peers) == 1
	})
	srv.BeginShutdown()
	_ = l.SetReadDeadline(time.Now().Add(2 * time.Second))
	for {
		_, _, err := l.ReadMessage()
		if err == nil {
			continue
		}
		ce, ok := err.(*websocket.CloseError)
		if !ok || ce.Code != websocket.CloseGoingAway {
			t.Fatalf("err = %v, want 1001", err)
		}
		break
	}
}

func TestLauncherMetricsAndHealth(t *testing.T) {
	srv, ts, wsBase := newServerWith(t, guardConfig(), nil)
	_ = dialLauncher(t, wsBase, launcherHello("top-secret", "l1"))
	_ = dialLauncher(t, wsBase, launcherHello("top-secret", "l2"))
	waitFor(t, "launchers", func() bool { return srv.hub.LauncherCount() == 2 })

	_, body := metricsGet(t, ts.URL, "top-secret")
	for _, want := range []string{"# TYPE pi_remote_launchers gauge\npi_remote_launchers 2\n", `pi_remote_client_commands_total{type="session.spawn"} 0`} {
		if !strings.Contains(body, want) {
			t.Errorf("metrics missing %q", want)
		}
	}
	resp, err := http.Get(ts.URL + "/healthz")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	health, _ := io.ReadAll(resp.Body)
	if !strings.Contains(string(health), `"launchers":2`) {
		t.Errorf("healthz = %s", health)
	}
}
