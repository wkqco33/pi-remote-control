package config

import (
	"strings"
	"testing"
	"time"
)

func TestLoadRequiresTokenUnlessDevNoAuth(t *testing.T) {
	_, err := Load(nil, func(string) string { return "" })
	if err == nil {
		t.Fatal("expected error when token is missing and dev-no-auth is false")
	}

	cfg, err := Load([]string{"--dev-no-auth"}, func(string) string { return "" })
	if err != nil {
		t.Fatalf("unexpected error with --dev-no-auth: %v", err)
	}
	if !cfg.DevNoAuth {
		t.Fatal("expected DevNoAuth=true")
	}
	if cfg.Addr != "127.0.0.1:8787" {
		t.Fatalf("expected default IPv4 loopback at port 8787, got %q", cfg.Addr)
	}
}

func TestDevNoAuthRequiresLoopback(t *testing.T) {
	for _, addr := range []string{"127.0.0.1:8787", "[::1]:8787"} {
		if _, err := Load([]string{"--dev-no-auth", "--addr", addr}, func(string) string { return "" }); err != nil {
			t.Errorf("loopback address %q rejected: %v", addr, err)
		}
	}
	for _, addr := range []string{":8787", "0.0.0.0:8787", "[::]:8787", "192.0.2.1:8787", "relay.example:8787", "127.0.0.1"} {
		_, err := Load(nil, func(key string) string {
			switch key {
			case "PI_REMOTE_DEV_NO_AUTH":
				return "1"
			case "PI_REMOTE_ADDR":
				return addr
			default:
				return ""
			}
		})
		if err == nil {
			t.Errorf("dev-no-auth accepted unsafe or malformed address %q", addr)
		}
	}
}

func TestLoadEnvAndFlagOverride(t *testing.T) {
	env := map[string]string{
		"PI_REMOTE_ADDR":             ":9090",
		"PI_REMOTE_SERVER_TOKEN":     "secret-123",
		"PI_REMOTE_ALLOWED_ORIGINS":  "https://a.example.com, https://b.example.com",
		"PI_REMOTE_RING_BUFFER_SIZE": "128",
		"PI_REMOTE_AUTH_TIMEOUT":     "8s",
	}
	cfg, err := Load([]string{"--addr", ":7777"}, func(k string) string { return env[k] })
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if cfg.Addr != ":7777" {
		t.Fatalf("expected flag to override env addr, got %q", cfg.Addr)
	}
	if cfg.ServerToken != "secret-123" {
		t.Fatalf("unexpected token: %q", cfg.ServerToken)
	}
	if len(cfg.AllowedOrigins) != 2 || cfg.AllowedOrigins[0] != "https://a.example.com" || cfg.AllowedOrigins[1] != "https://b.example.com" {
		t.Fatalf("unexpected origins: %#v", cfg.AllowedOrigins)
	}
	if cfg.RingBufferSize != 128 {
		t.Fatalf("expected ring buffer 128, got %d", cfg.RingBufferSize)
	}
	if cfg.AuthTimeout != 8*time.Second {
		t.Fatalf("expected auth timeout 8s, got %v", cfg.AuthTimeout)
	}
}

func TestLoadRejectsInvalidValues(t *testing.T) {
	cases := []struct {
		name string
		args []string
	}{
		{name: "bad ring buffer", args: []string{"--dev-no-auth", "--ring-buffer-size", "0"}},
		{name: "bad max bytes", args: []string{"--dev-no-auth", "--max-message-bytes", "512"}},
		{name: "bad auth timeout", args: []string{"--dev-no-auth", "--auth-timeout", "0s"}},
		{name: "bad ping interval", args: []string{"--dev-no-auth", "--ping-interval", "-1s"}},
		{name: "bad log level", args: []string{"--dev-no-auth", "--log-level", "trace"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := Load(tc.args, func(string) string { return "" }); err == nil {
				t.Fatalf("expected error for %s", tc.name)
			}
		})
	}
}

func TestParseLogLevel(t *testing.T) {
	cfg, err := Load([]string{"--dev-no-auth", "--log-level", "debug"}, func(string) string { return "" })
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if cfg.ParseLogLevel().String() != "DEBUG" {
		t.Fatalf("expected DEBUG level, got %s", cfg.ParseLogLevel())
	}
}

func envMap(m map[string]string) func(string) string {
	return func(k string) string { return m[k] }
}

func TestTrustedProxiesParsing(t *testing.T) {
	cfg, err := Load(nil, envMap(map[string]string{
		"PI_REMOTE_DEV_NO_AUTH":     "1",
		"PI_REMOTE_TRUSTED_PROXIES": "10.0.0.0/8, 192.0.2.1,::1",
	}))
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"10.0.0.0/8", "192.0.2.1/32", "::1/128"}
	if len(cfg.TrustedProxies) != len(want) {
		t.Fatalf("got %v", cfg.TrustedProxies)
	}
	for i, w := range want {
		if cfg.TrustedProxies[i].String() != w {
			t.Errorf("entry %d: want %s got %s", i, w, cfg.TrustedProxies[i])
		}
	}

	// Flag overrides env.
	cfg, err = Load([]string{"--trusted-proxies", "172.16.0.0/12"}, envMap(map[string]string{
		"PI_REMOTE_DEV_NO_AUTH":     "1",
		"PI_REMOTE_TRUSTED_PROXIES": "10.0.0.0/8",
	}))
	if err != nil || len(cfg.TrustedProxies) != 1 || cfg.TrustedProxies[0].String() != "172.16.0.0/12" {
		t.Fatalf("flag override failed: %v %v", cfg.TrustedProxies, err)
	}

	// Default is empty.
	cfg, err = Load([]string{"--dev-no-auth"}, envMap(nil))
	if err != nil || len(cfg.TrustedProxies) != 0 {
		t.Fatalf("expected empty default, got %v %v", cfg.TrustedProxies, err)
	}
}

func TestTrustedProxiesInvalid(t *testing.T) {
	_, err := Load([]string{"--dev-no-auth", "--trusted-proxies", "10.0.0.0/8,nonsense"}, envMap(nil))
	if err == nil || !strings.Contains(err.Error(), "nonsense") {
		t.Fatalf("expected error naming entry, got %v", err)
	}
}

func TestTrustedProxiesIPv4Mapped(t *testing.T) {
	got, err := ParseTrustedProxies([]string{"::ffff:10.0.0.0/104"})
	if err != nil || len(got) != 1 || got[0].String() != "10.0.0.0/8" {
		t.Fatalf("mapped prefix: %v %v", got, err)
	}
	if _, err := ParseTrustedProxies([]string{"::ffff:0.0.0.0/80"}); err == nil {
		t.Fatal("expected error for a mapped prefix shorter than /96")
	}
}

func TestRingBufferBytes(t *testing.T) {
	cfg, err := Load([]string{"--dev-no-auth"}, envMap(nil))
	if err != nil || cfg.RingBufferBytes != DefaultRingBufferBytes {
		t.Fatalf("default: %d %v", cfg.RingBufferBytes, err)
	}
	cfg, err = Load([]string{"--dev-no-auth"}, envMap(map[string]string{"PI_REMOTE_RING_BUFFER_BYTES": "2048"}))
	if err != nil || cfg.RingBufferBytes != 2048 {
		t.Fatalf("env: %d %v", cfg.RingBufferBytes, err)
	}
	cfg, err = Load([]string{"--dev-no-auth", "--ring-buffer-bytes", "4096"}, envMap(map[string]string{"PI_REMOTE_RING_BUFFER_BYTES": "2048"}))
	if err != nil || cfg.RingBufferBytes != 4096 {
		t.Fatalf("flag: %d %v", cfg.RingBufferBytes, err)
	}
	for _, bad := range []string{"abc", "100"} {
		if _, err := Load([]string{"--dev-no-auth"}, envMap(map[string]string{"PI_REMOTE_RING_BUFFER_BYTES": bad})); err == nil {
			t.Errorf("expected error for %q", bad)
		}
	}
}

func TestPreviousTokens(t *testing.T) {
	env := func(m map[string]string) func(string) string { return func(k string) string { return m[k] } }

	cfg, err := Load(nil, env(map[string]string{
		"PI_REMOTE_SERVER_TOKEN":           "new",
		"PI_REMOTE_PREVIOUS_SERVER_TOKENS": "old1, ,old2",
	}))
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(cfg.PreviousServerTokens, "|"); got != "old1|old2" {
		t.Fatalf("env previous tokens = %q", got)
	}
	if got := strings.Join(cfg.AcceptedTokens(), "|"); got != "new|old1|old2" {
		t.Fatalf("accepted tokens = %q", got)
	}

	cfg, err = Load([]string{"--previous-tokens", "flagold"}, env(map[string]string{
		"PI_REMOTE_SERVER_TOKEN":           "new",
		"PI_REMOTE_PREVIOUS_SERVER_TOKENS": "envold",
	}))
	if err != nil || len(cfg.PreviousServerTokens) != 1 || cfg.PreviousServerTokens[0] != "flagold" {
		t.Fatalf("flag should override env: %v %v", cfg.PreviousServerTokens, err)
	}

	cases := []struct {
		name, token, prev, wantErr string
	}{
		{"equals primary", "same", "same", "equals the primary"},
		{"duplicate", "new", "old,old", "duplicate"},
		{"no primary", "", "old", "require a primary"},
	}
	for _, c := range cases {
		args := []string{"--previous-tokens", c.prev}
		if c.token == "" {
			args = append(args, "--dev-no-auth")
		}
		_, err := Load(args, env(map[string]string{"PI_REMOTE_SERVER_TOKEN": c.token}))
		if err == nil || !strings.Contains(err.Error(), c.wantErr) {
			t.Errorf("%s: err = %v, want containing %q", c.name, err, c.wantErr)
		}
		if err != nil && c.prev != "" && strings.Contains(err.Error(), c.prev) && c.prev != "old" {
			t.Errorf("%s: error leaks token value", c.name)
		}
	}
}

func TestWildcardAllowedOriginsRequiresDevNoAuth(t *testing.T) {
	if _, err := Load(nil, envMap(map[string]string{
		"PI_REMOTE_SERVER_TOKEN":    "secret",
		"PI_REMOTE_ALLOWED_ORIGINS": "*",
	})); err == nil || !strings.Contains(err.Error(), "dev-no-auth") {
		t.Fatalf("expected wildcard rejection, got %v", err)
	}
	if _, err := Load([]string{"--dev-no-auth", "--allowed-origins", "*"}, envMap(nil)); err != nil {
		t.Fatalf("dev-no-auth should allow wildcard origins: %v", err)
	}
}
