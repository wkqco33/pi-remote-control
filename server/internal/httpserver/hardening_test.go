package httpserver

import (
	"bytes"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/wkqco33/pi-remote-control/server/internal/config"
	"github.com/wkqco33/pi-remote-control/server/internal/hub"
	"github.com/wkqco33/pi-remote-control/server/internal/protocol"
)

type lockedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func rotationConfig() config.Config {
	cfg := guardConfig()
	cfg.ServerToken = "primary-token"
	cfg.PreviousServerTokens = []string{"old-token"}
	return cfg
}

func newServerWith(t *testing.T, cfg config.Config, logger *slog.Logger) (*Server, *httptest.Server, string) {
	t.Helper()
	srv := New(cfg, hub.New(16, 1<<20), logger)
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)
	return srv, ts, "ws" + strings.TrimPrefix(ts.URL, "http")
}

func readEnv(t *testing.T, c *websocket.Conn) protocol.Envelope {
	t.Helper()
	_ = c.SetReadDeadline(time.Now().Add(2 * time.Second))
	var env protocol.Envelope
	if err := c.ReadJSON(&env); err != nil {
		t.Fatalf("read: %v", err)
	}
	return env
}

func dialClient(t *testing.T, wsBase, token, clientID string) (*websocket.Conn, protocol.Envelope) {
	t.Helper()
	c, _, err := websocket.DefaultDialer.Dial(wsBase+"/ws/client", nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = c.Close() })
	hello, _ := protocol.NewEnvelope(protocol.TypeClientHello, "", protocol.ClientHelloPayload{ServerToken: token, ClientID: clientID})
	_ = c.WriteJSON(hello)
	return c, readEnv(t, c)
}

func dialAgent(t *testing.T, wsBase, token string) *websocket.Conn {
	t.Helper()
	c, _, err := websocket.DefaultDialer.Dial(wsBase+"/ws/agent", nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = c.Close() })
	_ = c.WriteJSON(agentHello(token))
	return c
}

func TestPreviousTokenAcceptedOnAllEndpoints(t *testing.T) {
	_, ts, wsBase := newServerWith(t, rotationConfig(), testLogger())

	for _, tc := range []struct {
		token string
		want  int
	}{{"primary-token", 200}, {"old-token", 200}, {"wrong", 401}} {
		req, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/sessions", nil)
		req.Header.Set("Authorization", "Bearer "+tc.token)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != tc.want {
			t.Errorf("sessions token %q = %d, want %d", tc.token, resp.StatusCode, tc.want)
		}
	}

	for _, tc := range []struct {
		token string
		want  string
	}{{"primary-token", protocol.TypeClientWelcome}, {"old-token", protocol.TypeClientWelcome}, {"wrong", protocol.TypeError}} {
		if _, env := dialClient(t, wsBase, tc.token, "web-"+tc.token); env.Type != tc.want {
			t.Errorf("client token %q got %q, want %q", tc.token, env.Type, tc.want)
		}
	}

	// Agent with the previous token registers; a wrong token is rejected.
	agent := dialAgent(t, wsBase, "wrong")
	if env := readEnv(t, agent); env.Type != protocol.TypeError {
		t.Fatalf("wrong agent token got %q", env.Type)
	}
	dialAgent(t, wsBase, "old-token")
	deadline := time.Now().Add(time.Second)
	for {
		req, _ := http.NewRequest(http.MethodGet, ts.URL+"/metrics", nil)
		req.Header.Set("Authorization", "Bearer old-token")
		resp, _ := http.DefaultClient.Do(req)
		body, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if strings.Contains(string(body), "pi_remote_sessions 1\n") {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("agent with previous token never registered:\n%s", body)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestBrowserAuthPreviousToken(t *testing.T) {
	_, ts, _ := newServerWith(t, rotationConfig(), testLogger())
	for token, want := range map[string]int{"old-token": 204, "primary-token": 204, "wrong": 401} {
		req, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/browser-auth", nil)
		req.Header.Set("Origin", ts.URL)
		req.Header.Set("Authorization", "Bearer "+token)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != want {
			t.Errorf("browser-auth %q = %d, want %d", token, resp.StatusCode, want)
		}
	}
}

func TestCookieSignedWithPreviousTokenKeepsClientID(t *testing.T) {
	const origin = "https://relay.example"
	now := time.Unix(10000, 0)
	value := newBrowserAuthValue("old-token", origin, now.Add(browserAuthTTL))
	req := httptest.NewRequest(http.MethodGet, "http://relay.example/ws/client", nil)
	req.Header.Set("Origin", origin)
	req.AddCookie(&http.Cookie{Name: browserAuthCookie, Value: value})

	cookie, exp, used := verifyBrowserAuth(req, []string{"primary-token", "old-token"}, now)
	if exp.IsZero() || used != "old-token" || cookie != value {
		t.Fatalf("verify = (%q, %v, %q)", cookie, exp, used)
	}
	if _, exp, _ := verifyBrowserAuth(req, []string{"primary-token", "other"}, now); !exp.IsZero() {
		t.Fatal("cookie accepted with no matching token")
	}
	// The identity stays the same as before rotation (derived from the signing token).
	before := browserClientID("old-token", value, "tab")
	if got := browserClientID(used, cookie, "tab"); got != before {
		t.Fatal("client id changed after rotation")
	}
	if browserClientID("primary-token", value, "tab") == before {
		t.Fatal("test is vacuous: ids should differ per token")
	}
}

func TestTokenMatchesAny(t *testing.T) {
	tests := []struct {
		name     string
		tokens   []string
		provided string
		dev      bool
		want     bool
	}{
		{"primary", []string{"a", "b"}, "a", false, true},
		{"previous", []string{"a", "b"}, "b", false, true},
		{"wrong", []string{"a", "b"}, "c", false, false},
		{"empty provided", []string{"a", "b"}, "", false, false},
		{"empty primary no dev", []string{""}, "", false, false},
		{"dev no auth", []string{""}, "", true, true},
		{"dev with token configured", []string{"a"}, "x", true, false},
	}
	for _, tt := range tests {
		if got := tokenMatchesAny(tt.tokens, tt.provided, tt.dev); got != tt.want {
			t.Errorf("%s: got %v want %v", tt.name, got, tt.want)
		}
	}
}

func TestClientCommandAllowlist(t *testing.T) {
	buf := &lockedBuffer{}
	logger := slog.New(slog.NewTextHandler(buf, &slog.HandlerOptions{Level: slog.LevelDebug}))
	srv, ts, wsBase := newServerWith(t, guardConfig(), logger)
	agent := dialAgent(t, wsBase, "top-secret")
	client, welcome := dialClient(t, wsBase, "top-secret", "web-1")
	if welcome.Type != protocol.TypeClientWelcome {
		t.Fatalf("welcome = %q", welcome.Type)
	}
	_ = ts

	for _, bad := range []string{protocol.TypeHistoryRequest, "bogus.type"} {
		env, _ := protocol.NewEnvelope(bad, "s1", nil)
		_ = client.WriteJSON(env)
		got := readEnv(t, client)
		if got.Type != protocol.TypeError {
			t.Fatalf("%s: got %q", bad, got.Type)
		}
		payload, _ := protocol.DecodePayload[protocol.ErrorPayload](got.Payload)
		if payload.Code != "unsupported_type" {
			t.Fatalf("%s: code %q", bad, payload.Code)
		}
	}

	// Wait until the agent is registered, then relay allowed commands.
	deadline := time.Now().Add(time.Second)
	for len(srv.hub.ListSessions()) == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	prompt, _ := protocol.NewEnvelope(protocol.TypePromptSend, "s1", protocol.PromptSendPayload{Text: "SECRET-PROMPT-TEXT"})
	_ = client.WriteJSON(prompt)
	pair, _ := protocol.NewEnvelope(protocol.TypePairSubmit, "s1", protocol.PairSubmitPayload{Code: "PAIRCODE-987654"})
	_ = client.WriteJSON(pair)
	approve, _ := protocol.NewEnvelope(protocol.TypeApprovalResponse, "s1", protocol.ApprovalResponsePayload{RequestID: "req-1", Approved: true})
	_ = client.WriteJSON(approve)
	mode, _ := protocol.NewEnvelope(protocol.TypeApprovalMode, "s1", protocol.ApprovalModePayload{AutoApprove: true})
	_ = client.WriteJSON(mode)

	got := map[string]bool{}
	for len(got) < 4 {
		env := readEnv(t, agent)
		if env.Type != protocol.TypeHistoryRequest {
			got[env.Type] = true
		}
	}

	logs := buf.String()
	for _, secret := range []string{"SECRET-PROMPT-TEXT", "PAIRCODE-987654", "top-secret"} {
		if strings.Contains(logs, secret) {
			t.Errorf("log leaks %q", secret)
		}
	}
	for _, want := range []string{"client command", "type=prompt.send", "type=pair.submit", "requestId=req-1", "approved=true", "autoApprove=true", "client message type rejected"} {
		if !strings.Contains(logs, want) {
			t.Errorf("log missing %q", want)
		}
	}
	if srv.commandCounts[protocol.TypePromptSend].Load() != 1 || srv.commandCounts[protocol.TypeApprovalResponse].Load() != 1 {
		t.Fatal("command counters not incremented")
	}
	if _, ok := srv.commandCounts["bogus.type"]; ok || len(srv.commandCounts) != len(protocol.ClientCommandTypes) {
		t.Fatal("unknown type created a series")
	}
}

func metricsGet(t *testing.T, url, token string) (*http.Response, string) {
	t.Helper()
	req, _ := http.NewRequest(http.MethodGet, url+"/metrics", nil)
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	return resp, string(body)
}

func TestMetricsEndpoint(t *testing.T) {
	srv, ts, _ := newServerWith(t, rotationConfig(), testLogger())
	srv.commandCounts[protocol.TypePromptSend].Add(3)

	if resp, _ := metricsGet(t, ts.URL, ""); resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("no token = %d", resp.StatusCode)
	}
	if resp, _ := metricsGet(t, ts.URL, "wrong"); resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("wrong token = %d", resp.StatusCode)
	}
	resp, body := metricsGet(t, ts.URL, "old-token")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d", resp.StatusCode)
	}
	if ct := resp.Header.Get("Content-Type"); ct != "text/plain; version=0.0.4; charset=utf-8" {
		t.Fatalf("content-type = %q", ct)
	}
	if resp.Header.Get("Cache-Control") != "no-store" {
		t.Fatal("missing no-store")
	}
	for _, want := range []string{
		"# TYPE pi_remote_sessions gauge\npi_remote_sessions 0\n",
		"# TYPE pi_remote_clients gauge\n",
		"# TYPE pi_remote_uptime_seconds gauge\n",
		"# TYPE pi_remote_auth_failures_total counter\npi_remote_auth_failures_total 2\n",
		"# HELP pi_remote_rate_limited_total ",
		"pi_remote_dropped_frames_total 0\n",
		"pi_remote_rejected_connections_total 0\n",
		"pi_remote_agent_replacements_total 0\n",
		"# TYPE pi_remote_client_commands_total counter\n",
		"pi_remote_client_commands_total{type=\"prompt.send\"} 3\n",
		"pi_remote_client_commands_total{type=\"approval.mode\"} 0\n",
	} {
		if !strings.Contains(body, want) {
			t.Errorf("metrics missing %q\n%s", want, body)
		}
	}
	if strings.Index(body, `type="approval.mode"`) > strings.Index(body, `type="turn.abort"`) {
		t.Error("command series not sorted")
	}

	req, _ := http.NewRequest(http.MethodPost, ts.URL+"/metrics", nil)
	post, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = post.Body.Close()
	if post.StatusCode != http.StatusMethodNotAllowed {
		t.Fatalf("POST = %d", post.StatusCode)
	}
}

func TestMetricsDevNoAuthAndRateLimit(t *testing.T) {
	dev := config.Config{DevNoAuth: true, MaxMessageBytes: 1 << 20}
	_, ts, _ := newServerWith(t, dev, testLogger())
	if resp, _ := metricsGet(t, ts.URL, ""); resp.StatusCode != http.StatusOK {
		t.Fatalf("dev no-auth = %d", resp.StatusCode)
	}

	srv, ts2, _ := newServerWith(t, guardConfig(), testLogger())
	var last *http.Response
	for i := 0; i < defaultAuthFailureLimit+2; i++ {
		last, _ = metricsGet(t, ts2.URL, "wrong")
		if last.StatusCode == http.StatusTooManyRequests {
			break
		}
	}
	if last.StatusCode != http.StatusTooManyRequests || last.Header.Get("Retry-After") == "" {
		t.Fatalf("expected 429 with Retry-After, got %d", last.StatusCode)
	}
	if srv.rateLimited.Load() == 0 {
		t.Fatal("rateLimited not counted")
	}
}

func TestBrowserAuthCookieSignedWithPresentedToken(t *testing.T) {
	_, ts, _ := newServerWith(t, rotationConfig(), testLogger())
	for _, token := range []string{"old-token", "primary-token"} {
		req, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/browser-auth", nil)
		req.Header.Set("Origin", ts.URL)
		req.Header.Set("Authorization", "Bearer "+token)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_ = resp.Body.Close()
		var value string
		for _, c := range resp.Cookies() {
			if c.Name == browserAuthCookie {
				value = c.Value
			}
		}
		if value == "" {
			t.Fatalf("%s: no cookie issued", token)
		}
		// The cookie verifies under its own token and must not under the other one.
		now := time.Now()
		check := func(tokens []string) bool {
			r := httptest.NewRequest(http.MethodGet, ts.URL+"/ws/client", nil)
			r.Header.Set("Origin", ts.URL)
			r.AddCookie(&http.Cookie{Name: browserAuthCookie, Value: value})
			_, expires, _ := verifyBrowserAuth(r, tokens, now)
			return !expires.IsZero()
		}
		if !check([]string{token}) {
			t.Errorf("%s: cookie does not verify under its own token", token)
		}
		other := "primary-token"
		if token == other {
			other = "old-token"
		}
		if check([]string{other}) {
			t.Errorf("%s: cookie verifies under %s", token, other)
		}
	}
}

func TestMatchedToken(t *testing.T) {
	tokens := []string{"a", "", "b"}
	for provided, want := range map[string]string{"a": "a", "b": "b", "c": "", "": ""} {
		if got := matchedToken(tokens, provided); got != want {
			t.Errorf("matchedToken(%q) = %q, want %q", provided, got, want)
		}
	}
}

func TestClipLog(t *testing.T) {
	if got := clipLog("short", 10); got != "short" {
		t.Fatalf("got %q", got)
	}
	if got := clipLog(strings.Repeat("x", 100), 10); len(got) > 10+len("…") {
		t.Fatalf("not clipped: %d", len(got))
	}
}
