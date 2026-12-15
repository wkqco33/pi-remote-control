package httpserver

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/wkqco33/pi-remote-control/server/internal/protocol"
)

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
