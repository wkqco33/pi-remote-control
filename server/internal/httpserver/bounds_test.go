package httpserver

import (
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/wkqco33/pi-remote-control/server/internal/config"
	"github.com/wkqco33/pi-remote-control/server/internal/hub"
	"github.com/wkqco33/pi-remote-control/server/internal/protocol"
)

func TestClientHelloRejectsInvalidClientID(t *testing.T) {
	_, _, wsBase := newServerWith(t, guardConfig(), testLogger())
	for _, clientID := range []string{"", "has space", "a/b", strings.Repeat("a", protocol.MaxClientIDLen+1)} {
		c, _, err := websocket.DefaultDialer.Dial(wsBase+"/ws/client", nil)
		if err != nil {
			t.Fatal(err)
		}
		hello, _ := protocol.NewEnvelope(protocol.TypeClientHello, "", protocol.ClientHelloPayload{ServerToken: "top-secret", ClientID: clientID})
		_ = c.WriteJSON(hello)
		env := readEnv(t, c)
		_ = c.Close()
		if env.Type != protocol.TypeError {
			t.Fatalf("clientId %q: got %q, want error", clientID, env.Type)
		}
		payload, _ := protocol.DecodePayload[protocol.ErrorPayload](env.Payload)
		if payload.Code != "invalid_hello" {
			t.Fatalf("clientId %q: code %q", clientID, payload.Code)
		}
	}
}

func TestAgentHelloRejectsOversizedMetadata(t *testing.T) {
	_, _, wsBase := newServerWith(t, guardConfig(), testLogger())
	cases := map[string]func(*protocol.AgentHelloPayload){
		"sessionName": func(h *protocol.AgentHelloPayload) { h.SessionName = strings.Repeat("n", protocol.MaxSessionNameLen+1) },
		"host":        func(h *protocol.AgentHelloPayload) { h.Host = strings.Repeat("h", protocol.MaxHostLen+1) },
		"cwd":         func(h *protocol.AgentHelloPayload) { h.Cwd = strings.Repeat("c", protocol.MaxCwdLen+1) },
		"branch":      func(h *protocol.AgentHelloPayload) { h.Branch = strings.Repeat("b", protocol.MaxBranchLen+1) },
		"model":       func(h *protocol.AgentHelloPayload) { h.Model = strings.Repeat("m", protocol.MaxModelLen+1) },
		"extensionVersion": func(h *protocol.AgentHelloPayload) {
			h.ExtensionVersion = strings.Repeat("v", protocol.MaxExtensionVersionLen+1)
		},
	}
	for name, edit := range cases {
		hello := protocol.AgentHelloPayload{
			ServerToken:     "top-secret",
			SessionID:       "s1",
			Host:            "h",
			Cwd:             "/tmp",
			State:           "idle",
			ProtocolVersion: protocol.ProtocolVersion,
		}
		edit(&hello)
		c, _, err := websocket.DefaultDialer.Dial(wsBase+"/ws/agent", nil)
		if err != nil {
			t.Fatal(err)
		}
		env, _ := protocol.NewEnvelope(protocol.TypeAgentHello, "s1", hello)
		_ = c.WriteJSON(env)
		got := readEnv(t, c)
		_ = c.Close()
		if got.Type != protocol.TypeError {
			t.Fatalf("%s: got %q, want error", name, got.Type)
		}
		payload, _ := protocol.DecodePayload[protocol.ErrorPayload](got.Payload)
		if payload.Code != "invalid_hello" {
			t.Fatalf("%s: code %q", name, payload.Code)
		}
	}
}

func TestWildcardOriginNeedsDevNoAuthAtCheckOrigin(t *testing.T) {
	cfg := guardConfig()
	cfg.AllowedOrigins = []string{"*"}
	srv, ts, wsBase := newServerWith(t, cfg, testLogger())
	if srv.upgrader().CheckOrigin(&http.Request{Header: http.Header{"Origin": {"https://evil.example"}}}) {
		t.Fatal("non-dev wildcard origin must not accept an arbitrary origin")
	}
	_ = ts
	headers := http.Header{}
	headers.Set("Origin", "https://evil.example")
	if _, resp, err := websocket.DefaultDialer.Dial(wsBase+"/ws/client", headers); err == nil || resp == nil || resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected cross-origin rejection, got %v %v", err, resp)
	}

	dev := config.Config{DevNoAuth: true, AllowedOrigins: []string{"*"}, MaxMessageBytes: 1 << 20, AuthTimeout: time.Second, PingInterval: 10 * time.Second}
	devSrv := New(dev, hub.New(8, 1<<20), testLogger())
	if !devSrv.upgrader().CheckOrigin(&http.Request{Header: http.Header{"Origin": {"https://dev.example"}}}) {
		t.Fatal("dev-no-auth wildcard origin should be accepted")
	}
}
