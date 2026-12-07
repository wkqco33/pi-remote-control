package protocol

import (
	"strings"
	"testing"
)

func TestLauncherHelloValidate(t *testing.T) {
	ok := LauncherHelloPayload{LauncherID: "box-1", Host: "h", Roots: []string{"/a"}, Version: "1"}
	tests := []struct {
		name   string
		mutate func(p *LauncherHelloPayload)
		valid  bool
	}{
		{"ok", func(p *LauncherHelloPayload) {}, true},
		{"empty id", func(p *LauncherHelloPayload) { p.LauncherID = "" }, false},
		{"bad id charset", func(p *LauncherHelloPayload) { p.LauncherID = "a b" }, false},
		{"id too long", func(p *LauncherHelloPayload) { p.LauncherID = strings.Repeat("a", 129) }, false},
		{"host max", func(p *LauncherHelloPayload) { p.Host = strings.Repeat("a", 253) }, true},
		{"host too long", func(p *LauncherHelloPayload) { p.Host = strings.Repeat("a", 254) }, false},
		{"version too long", func(p *LauncherHelloPayload) { p.Version = strings.Repeat("a", 65) }, false},
		{"16 roots", func(p *LauncherHelloPayload) { p.Roots = make([]string, 16) }, true},
		{"17 roots", func(p *LauncherHelloPayload) { p.Roots = make([]string, 17) }, false},
		{"root too long", func(p *LauncherHelloPayload) { p.Roots = []string{strings.Repeat("a", 513)} }, false},
	}
	for _, tt := range tests {
		p := ok
		tt.mutate(&p)
		if got := p.Validate() == nil; got != tt.valid {
			t.Errorf("%s: valid = %v, want %v", tt.name, got, tt.valid)
		}
	}
}

func TestSessionSpawnValidate(t *testing.T) {
	cwdAtByteLimit := "/" + strings.Repeat("가", 341)
	tests := []struct {
		name  string
		p     SessionSpawnPayload
		valid bool
	}{
		{"ok", SessionSpawnPayload{LauncherID: "l1", Cwd: "/x", RequestID: "r1"}, true},
		{"bad launcher", SessionSpawnPayload{LauncherID: "l 1", Cwd: "/x", RequestID: "r1"}, false},
		{"empty request", SessionSpawnPayload{LauncherID: "l1", Cwd: "/x"}, false},
		{"request too long", SessionSpawnPayload{LauncherID: "l1", Cwd: "/x", RequestID: strings.Repeat("r", 65)}, false},
		{"empty cwd", SessionSpawnPayload{LauncherID: "l1", RequestID: "r1"}, false},
		{"nul cwd", SessionSpawnPayload{LauncherID: "l1", Cwd: "/x\x00y", RequestID: "r1"}, false},
		{"cwd 1024", SessionSpawnPayload{LauncherID: "l1", Cwd: strings.Repeat("a", 1024), RequestID: "r1"}, true},
		{"cwd 1025", SessionSpawnPayload{LauncherID: "l1", Cwd: strings.Repeat("a", 1025), RequestID: "r1"}, false},
		{"UTF-8 cwd 1024 bytes", SessionSpawnPayload{LauncherID: "l1", Cwd: cwdAtByteLimit, RequestID: "r1"}, true},
		{"UTF-8 cwd 1025 bytes", SessionSpawnPayload{LauncherID: "l1", Cwd: cwdAtByteLimit + "a", RequestID: "r1"}, false},
	}
	for _, tt := range tests {
		if got := tt.p.Validate() == nil; got != tt.valid {
			t.Errorf("%s: valid = %v, want %v", tt.name, got, tt.valid)
		}
	}
}

func TestSpawnResultValidate(t *testing.T) {
	yes, neg, pid := true, int64(-1), int64(42)
	tests := []struct {
		name  string
		p     SpawnResultPayload
		valid bool
	}{
		{"ok", SpawnResultPayload{RequestID: "r1", OK: &yes, PID: &pid}, true},
		{"missing ok", SpawnResultPayload{RequestID: "r1"}, false},
		{"bad request", SpawnResultPayload{RequestID: "", OK: &yes}, false},
		{"code too long", SpawnResultPayload{RequestID: "r1", OK: &yes, Code: strings.Repeat("c", 65)}, false},
		{"message too long", SpawnResultPayload{RequestID: "r1", OK: &yes, Message: strings.Repeat("m", 513)}, false},
		{"negative pid", SpawnResultPayload{RequestID: "r1", OK: &yes, PID: &neg}, false},
	}
	for _, tt := range tests {
		if got := tt.p.Validate() == nil; got != tt.valid {
			t.Errorf("%s: valid = %v, want %v", tt.name, got, tt.valid)
		}
	}
}
