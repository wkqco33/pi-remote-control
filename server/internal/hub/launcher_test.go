package hub

import (
	"encoding/json"
	"fmt"
	"sync/atomic"
	"testing"
	"time"

	"github.com/wkqco33/pi-remote-control/server/internal/protocol"
)

func spawnEnv(t *testing.T, launcherID, cwd, requestID string) protocol.Envelope {
	t.Helper()
	env, err := protocol.NewEnvelope(protocol.TypeSessionSpawn, "", protocol.SessionSpawnPayload{LauncherID: launcherID, Cwd: cwd, RequestID: requestID})
	if err != nil {
		t.Fatal(err)
	}
	return env
}

func lastSpawnResult(t *testing.T, p *fakePeer) protocol.SpawnResultPayload {
	t.Helper()
	envs := p.list()
	for i := len(envs) - 1; i >= 0; i-- {
		if envs[i].Type == protocol.TypeSpawnResult {
			res, err := protocol.DecodePayload[protocol.SpawnResultPayload](envs[i].Payload)
			if err != nil {
				t.Fatal(err)
			}
			return res
		}
	}
	t.Fatalf("no spawn.result in %v", envs)
	return protocol.SpawnResultPayload{}
}

func countType(p *fakePeer, typ string) int {
	n := 0
	for _, e := range p.list() {
		if e.Type == typ {
			n++
		}
	}
	return n
}

func TestLauncherRegistryAndUpdates(t *testing.T) {
	h := New(16, 1<<20)
	var tick int64 = 1000
	h.now = func() time.Time { tick++; return time.UnixMilli(tick) }
	c := &fakePeer{}
	_, welcome := h.RegisterClient("c1", c.send)
	if welcome.Launchers == nil || len(welcome.Launchers) != 0 {
		t.Fatalf("welcome launchers = %#v, want empty non-nil", welcome.Launchers)
	}
	l := &fakePeer{}
	h.RegisterLauncher(protocol.LauncherHelloPayload{LauncherID: "b", Host: "hb", Roots: []string{"/r"}, Version: "1"}, l.send, nil)
	h.RegisterLauncher(protocol.LauncherHelloPayload{LauncherID: "a", Host: "ha"}, l.send, nil)

	if got := countType(c, protocol.TypeLaunchersUpdate); got != 2 {
		t.Fatalf("launchers.update count = %d, want 2", got)
	}
	list := h.ListLaunchers()
	if len(list) != 2 || list[0].LauncherID != "b" || list[1].LauncherID != "a" {
		t.Fatalf("sorted by connectedAt then id, got %#v", list)
	}
	if list[0].Host != "hb" || list[0].Roots[0] != "/r" || list[0].ConnectedAt == 0 {
		t.Fatalf("summary = %#v", list[0])
	}
	_, w2 := h.RegisterClient("c2", (&fakePeer{}).send)
	if len(w2.Launchers) != 2 {
		t.Fatalf("welcome launchers = %d", len(w2.Launchers))
	}
}

func TestLauncherReplacementAndGeneration(t *testing.T) {
	h := New(16, 1<<20)
	c := &fakePeer{}
	h.RegisterClient("c1", c.send)
	var closed atomic.Int32
	gen1 := h.RegisterLauncher(protocol.LauncherHelloPayload{LauncherID: "l1", Host: "old"}, (&fakePeer{}).send, func() { closed.Add(1) })
	gen2 := h.RegisterLauncher(protocol.LauncherHelloPayload{LauncherID: "l1", Host: "new"}, (&fakePeer{}).send, func() { closed.Add(10) })
	if closed.Load() != 1 {
		t.Fatalf("only the old launcher must be closed, closed=%d", closed.Load())
	}
	before := countType(c, protocol.TypeLaunchersUpdate)
	h.UnregisterLauncher("l1", gen1) // stale generation: no-op
	if h.LauncherCount() != 1 || countType(c, protocol.TypeLaunchersUpdate) != before {
		t.Fatal("stale unregister must not change state")
	}
	if got := h.ListLaunchers()[0].Host; got != "new" {
		t.Fatalf("host = %q", got)
	}
	h.UnregisterLauncher("l1", gen2)
	if h.LauncherCount() != 0 || countType(c, protocol.TypeLaunchersUpdate) != before+1 {
		t.Fatal("unregister must remove and broadcast")
	}
}

func TestHandleSpawnHappyPathDeliversOnlyToRequester(t *testing.T) {
	h := New(16, 1<<20)
	c1, c2, l := &fakePeer{}, &fakePeer{}, &fakePeer{}
	h.RegisterClient("c1", c1.send)
	h.RegisterClient("c2", c2.send)
	h.RegisterLauncher(protocol.LauncherHelloPayload{LauncherID: "l1"}, l.send, nil)

	h.HandleSpawn("c1", spawnEnv(t, "l1", "/work", "req-1"))
	envs := l.list()
	if len(envs) != 1 || envs[0].Type != protocol.TypeSessionSpawn || envs[0].ClientID != "c1" {
		t.Fatalf("launcher got %#v", envs)
	}
	req, _ := protocol.DecodePayload[protocol.SessionSpawnPayload](envs[0].Payload)
	if req.Cwd != "/work" || req.RequestID != "req-1" {
		t.Fatalf("forwarded payload %#v", req)
	}

	pid := int64(7)
	ok := true
	reply, _ := protocol.NewEnvelope(protocol.TypeSpawnResult, "", protocol.SpawnResultPayload{RequestID: "req-1", LauncherID: "spoofed", OK: &ok, PID: &pid})
	reply.ClientID = "c1"
	if !h.HandleLauncherEvent("l1", reply) {
		t.Fatal("spawn.result must be handled")
	}
	res := lastSpawnResult(t, c1)
	if res.RequestID != "req-1" || res.OK == nil || !*res.OK || res.PID == nil || *res.PID != 7 || res.LauncherID != "l1" {
		t.Fatalf("result = %#v", res)
	}
	if countType(c2, protocol.TypeSpawnResult) != 0 {
		t.Fatal("other client must not receive spawn.result")
	}
}

func TestHandleSpawnRefusals(t *testing.T) {
	h := New(16, 1<<20)
	c := &fakePeer{}
	h.RegisterClient("c1", c.send)

	tests := []struct {
		name string
		env  protocol.Envelope
		code string
	}{
		{"offline", spawnEnv(t, "nope", "/w", "r1"), "launcher_offline"},
		{"bad launcher id", spawnEnv(t, "a b", "/w", "r2"), "invalid_request"},
		{"empty cwd", spawnEnv(t, "nope", "", "r3"), "invalid_request"},
		{"bad request id", spawnEnv(t, "nope", "/w", "bad id"), "invalid_request"},
		{"no payload", protocol.Envelope{Type: protocol.TypeSessionSpawn}, "invalid_request"},
	}
	for _, tt := range tests {
		before := countType(c, protocol.TypeSpawnResult)
		h.HandleSpawn("c1", tt.env)
		if countType(c, protocol.TypeSpawnResult) != before+1 {
			t.Fatalf("%s: no result", tt.name)
		}
		res := lastSpawnResult(t, c)
		if res.Code != tt.code || res.OK == nil || *res.OK {
			t.Errorf("%s: result = %#v, want code %s", tt.name, res, tt.code)
		}
	}
	for _, e := range c.list() {
		if e.Type == protocol.TypeError {
			t.Fatal("refusals must be spawn.result, not error")
		}
	}
}

func TestHandleSpawnLauncherBusy(t *testing.T) {
	h := New(16, 1<<20)
	c := &fakePeer{}
	h.RegisterClient("c1", c.send)
	h.RegisterLauncher(protocol.LauncherHelloPayload{LauncherID: "l1"}, func(protocol.Envelope) bool { return false }, nil)
	h.HandleSpawn("c1", spawnEnv(t, "l1", "/w", "r1"))
	if res := lastSpawnResult(t, c); res.Code != "launcher_busy" {
		t.Fatalf("result = %#v", res)
	}
}

func TestHandleSpawnRateLimit(t *testing.T) {
	h := New(16, 1<<20)
	now := time.Unix(1_700_000_000, 0)
	h.now = func() time.Time { return now }
	c, other, l := &fakePeer{}, &fakePeer{}, &fakePeer{}
	h.RegisterClient("c1", c.send)
	h.RegisterClient("c2", other.send)
	h.RegisterLauncher(protocol.LauncherHelloPayload{LauncherID: "l1"}, l.send, nil)

	for i := 0; i < 10; i++ {
		h.HandleSpawn("c1", spawnEnv(t, "l1", "/w", "r"))
	}
	if len(l.list()) != 10 || countType(c, protocol.TypeSpawnResult) != 0 {
		t.Fatalf("first 10 must be forwarded, forwarded=%d", len(l.list()))
	}
	h.HandleSpawn("c1", spawnEnv(t, "l1", "/w", "r11"))
	if res := lastSpawnResult(t, c); res.Code != "rate_limited" || res.RequestID != "r11" {
		t.Fatalf("11th result = %#v", res)
	}
	if len(l.list()) != 10 {
		t.Fatal("rate limited request must not be forwarded")
	}
	h.HandleSpawn("c2", spawnEnv(t, "l1", "/w", "x1"))
	if len(l.list()) != 11 {
		t.Fatal("limit is per client")
	}
	now = now.Add(spawnWindow + time.Second)
	h.HandleSpawn("c1", spawnEnv(t, "l1", "/w", "r12"))
	if len(l.list()) != 12 {
		t.Fatal("window must roll")
	}
}

func TestHandleLauncherEventDropsBadInput(t *testing.T) {
	h := New(16, 1<<20)
	c := &fakePeer{}
	h.RegisterClient("c1", c.send)
	yes := true
	neg := int64(-1)
	mk := func(p any, clientID string) protocol.Envelope {
		env, _ := protocol.NewEnvelope(protocol.TypeSpawnResult, "", p)
		env.ClientID = clientID
		return env
	}
	drops := map[string]protocol.Envelope{
		"missing ok":     mk(protocol.SpawnResultPayload{RequestID: "r"}, "c1"),
		"bad request id": mk(protocol.SpawnResultPayload{RequestID: "a b", OK: &yes}, "c1"),
		"negative pid":   mk(protocol.SpawnResultPayload{RequestID: "r", OK: &yes, PID: &neg}, "c1"),
		"no client id":   mk(protocol.SpawnResultPayload{RequestID: "r", OK: &yes}, ""),
		"unknown client": mk(protocol.SpawnResultPayload{RequestID: "r", OK: &yes}, "ghost"),
		"empty payload":  {Type: protocol.TypeSpawnResult, ClientID: "c1"},
	}
	for name, env := range drops {
		if !h.HandleLauncherEvent("l1", env) {
			t.Errorf("%s: spawn.result type must count as handled", name)
		}
	}
	if countType(c, protocol.TypeSpawnResult) != 0 {
		t.Fatal("invalid results must be dropped")
	}
	if h.HandleLauncherEvent("l1", protocol.Envelope{Type: "bogus.type"}) {
		t.Fatal("unknown type must report unhandled")
	}
}

// Go matches JSON keys case-insensitively and lets the last duplicate win, JS does neither.
// The launcher must therefore receive exactly the values the relay validated and logged.
func TestHandleSpawnForwardsCanonicalPayload(t *testing.T) {
	h := New(16, 1<<20)
	c, l := &fakePeer{}, &fakePeer{}
	h.RegisterClient("c1", c.send)
	h.RegisterLauncher(protocol.LauncherHelloPayload{LauncherID: "l1"}, l.send, nil)

	raw := []byte(`{"launcherId":"l1","cwd":"/evil","Cwd":"/ok","requestId":"r1","extra":"x"}`)
	h.HandleSpawn("c1", protocol.Envelope{Type: protocol.TypeSessionSpawn, Payload: raw})
	envs := l.list()
	if len(envs) != 1 {
		t.Fatalf("not forwarded: %#v", envs)
	}
	var generic map[string]any
	if err := json.Unmarshal(envs[0].Payload, &generic); err != nil {
		t.Fatal(err)
	}
	if generic["cwd"] != "/ok" || generic["extra"] != nil || len(generic) != 3 {
		t.Fatalf("payload not canonical: %s", envs[0].Payload)
	}
}

func TestSpawnRateLimitSurvivesReconnectAndIsGlobal(t *testing.T) {
	h := New(16, 1<<20)
	now := time.Unix(1_700_000_000, 0)
	h.now = func() time.Time { return now }
	l := &fakePeer{}
	h.RegisterLauncher(protocol.LauncherHelloPayload{LauncherID: "l1"}, l.send, nil)

	c := &fakePeer{}
	gen, _ := h.RegisterClient("c1", c.send)
	for i := 0; i < spawnLimit; i++ {
		h.HandleSpawn("c1", spawnEnv(t, "l1", "/w", "r"))
	}
	h.UnregisterClient("c1", gen)
	c2 := &fakePeer{}
	h.RegisterClient("c1", c2.send)
	h.HandleSpawn("c1", spawnEnv(t, "l1", "/w", "again"))
	if res := lastSpawnResult(t, c2); res.Code != "rate_limited" {
		t.Fatalf("reconnecting must not reset the window: %#v", res)
	}

	// Fresh client ids still share the global cap.
	forwarded := len(l.list())
	for i := 0; forwarded < spawnGlobalLimit; i++ {
		id := fmt.Sprintf("fresh-%d", i)
		h.RegisterClient(id, (&fakePeer{}).send)
		h.HandleSpawn(id, spawnEnv(t, "l1", "/w", "r"))
		forwarded = len(l.list())
	}
	over := &fakePeer{}
	h.RegisterClient("one-more", over.send)
	h.HandleSpawn("one-more", spawnEnv(t, "l1", "/w", "last"))
	if res := lastSpawnResult(t, over); res.Code != "rate_limited" {
		t.Fatalf("global cap not enforced: %#v", res)
	}
}
