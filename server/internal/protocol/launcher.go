package protocol

import (
	"errors"
	"strings"
)

// Limits for launcher payloads. roots are display-only; the relay never decides on them.
const (
	MaxLauncherHostLen    = 253
	MaxLauncherRoots      = 16
	MaxLauncherRootLen    = 512
	MaxLauncherVersionLen = 64
	MaxRequestIDLen       = 64
	MaxSpawnCwdBytes      = 1024
	MaxResultCodeLen      = 64
	MaxResultMessageLen   = 512
)

// LauncherHelloPayload is the first frame a launcher daemon sends on /ws/launcher.
type LauncherHelloPayload struct {
	ServerToken     string   `json:"serverToken"`
	LauncherID      string   `json:"launcherId"`
	Host            string   `json:"host"`
	Roots           []string `json:"roots"`
	Version         string   `json:"version"`
	ProtocolVersion int      `json:"protocolVersion"`
}

// LauncherSummary describes a connected launcher to clients.
type LauncherSummary struct {
	LauncherID  string   `json:"launcherId"`
	Host        string   `json:"host"`
	Roots       []string `json:"roots"`
	Version     string   `json:"version"`
	ConnectedAt int64    `json:"connectedAt"`
}

type LaunchersUpdatePayload struct {
	Launchers []LauncherSummary `json:"launchers"`
}

// SessionSpawnPayload asks a launcher to start a new pi process in Cwd.
type SessionSpawnPayload struct {
	LauncherID string `json:"launcherId"`
	Cwd        string `json:"cwd"`
	RequestID  string `json:"requestId"`
}

// SpawnResultPayload is the launcher's answer to session.spawn. OK is a pointer
// so a missing field is distinguishable from false.
type SpawnResultPayload struct {
	RequestID  string `json:"requestId"`
	LauncherID string `json:"launcherId"`
	OK         *bool  `json:"ok"`
	Code       string `json:"code,omitempty"`
	Message    string `json:"message,omitempty"`
	PID        *int64 `json:"pid,omitempty"`
}

// ValidRequestID reports whether id is 1-64 chars of letters, digits, '.', '_', ':' or '-'.
func ValidRequestID(id string) bool {
	return validID(id, MaxRequestIDLen)
}

// Validate checks a launcher.hello payload shape (not the token or protocol version).
func (p LauncherHelloPayload) Validate() error {
	if !ValidSessionID(p.LauncherID) {
		return errors.New("invalid launcherId")
	}
	if len(p.Host) > MaxLauncherHostLen {
		return errors.New("host too long")
	}
	if len(p.Version) > MaxLauncherVersionLen {
		return errors.New("version too long")
	}
	if len(p.Roots) > MaxLauncherRoots {
		return errors.New("too many roots")
	}
	for _, r := range p.Roots {
		if len(r) > MaxLauncherRootLen {
			return errors.New("root too long")
		}
	}
	return nil
}

// Validate checks a session.spawn payload.
func (p SessionSpawnPayload) Validate() error {
	if !ValidSessionID(p.LauncherID) {
		return errors.New("invalid launcherId")
	}
	if !ValidRequestID(p.RequestID) {
		return errors.New("invalid requestId")
	}
	if p.Cwd == "" || len(p.Cwd) > MaxSpawnCwdBytes || strings.ContainsRune(p.Cwd, 0) {
		return errors.New("invalid cwd")
	}
	return nil
}

// Validate checks a spawn.result payload from a launcher.
func (p SpawnResultPayload) Validate() error {
	if !ValidRequestID(p.RequestID) {
		return errors.New("invalid requestId")
	}
	if p.OK == nil {
		return errors.New("ok is required")
	}
	if len(p.Code) > MaxResultCodeLen {
		return errors.New("code too long")
	}
	if len(p.Message) > MaxResultMessageLen {
		return errors.New("message too long")
	}
	if p.PID != nil && *p.PID < 0 {
		return errors.New("invalid pid")
	}
	return nil
}
