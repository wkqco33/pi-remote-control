package protocol

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
)

const ProtocolVersion = 1

// Message types shared across Go relay, TypeScript extension, and Web UI.
const (
	TypeAgentHello       = "agent.hello"
	TypeClientHello      = "client.hello"
	TypeClientWelcome    = "client.welcome"
	TypeSessionsUpdate   = "sessions.update"
	TypeSessionSubscribe = "session.subscribe"
	TypeSessionUnsub     = "session.unsubscribe"
	TypeSessionState     = "session.state"
	TypeSessionOffline   = "session.offline"
	TypeSessionReplaced  = "session.replaced"
	TypeHistoryRequest   = "history.request"
	TypeHistorySnapshot  = "history.snapshot"
	TypeStreamStart      = "stream.start"
	TypeStreamDelta      = "stream.delta"
	TypeStreamEnd        = "stream.end"
	TypeToolStart        = "tool.start"
	TypeToolEnd          = "tool.end"
	TypeApprovalRequest  = "approval.request"
	TypeApprovalResponse = "approval.response"
	TypeApprovalMode     = "approval.mode"
	TypeApprovalResolved = "approval.resolved"
	TypeUIRequest        = "ui.request"
	TypeUIResponse       = "ui.response"
	TypeUIResolved       = "ui.resolved"
	TypeCommandsRequest  = "commands.request"
	TypeCommandsSnapshot = "commands.snapshot"
	TypeCommandResult    = "command.result"
	TypeDigestRequest    = "digest.request"
	TypeDigestSnapshot   = "digest.snapshot"
	TypePairRequired     = "pair.required"
	TypePairStatus       = "pair.status"
	TypePairSubmit       = "pair.submit"
	TypePairResult       = "pair.result"
	TypePromptSend       = "prompt.send"
	TypeTurnAbort        = "turn.abort"
	TypeLauncherHello    = "launcher.hello"
	TypeLaunchersUpdate  = "launchers.update"
	TypeSessionSpawn     = "session.spawn"
	TypeSpawnResult      = "spawn.result"
	TypeError            = "error"
	TypePing             = "ping"
	TypePong             = "pong"
)

// Envelope is the wire frame for all WebSocket messages.
type Envelope struct {
	Type      string          `json:"type"`
	SessionID string          `json:"sessionId,omitempty"`
	Seq       uint64          `json:"seq,omitempty"`
	TS        int64           `json:"ts,omitempty"`
	ClientID  string          `json:"clientId,omitempty"`
	Payload   json.RawMessage `json:"payload,omitempty"`
}

type AgentHelloPayload struct {
	ServerToken      string `json:"serverToken"`
	SessionID        string `json:"sessionId"`
	SessionName      string `json:"sessionName,omitempty"`
	Host             string `json:"host"`
	Cwd              string `json:"cwd"`
	Branch           string `json:"branch,omitempty"`
	Model            string `json:"model,omitempty"`
	ModelRef         string `json:"modelRef,omitempty"`
	ThinkingLevel    string `json:"thinkingLevel,omitempty"`
	State            string `json:"state"`
	RequirePairing   bool   `json:"requirePairing"`
	AutoApprove      *bool  `json:"autoApprove,omitempty"`
	ExtensionVersion string `json:"extensionVersion,omitempty"`
	// PreviousSessionID is set after /new, /resume or /fork so browsers can follow the replacement.
	PreviousSessionID string `json:"previousSessionId,omitempty"`
	// ReplaceReason is one of ReplaceReasons and says which command replaced the session.
	ReplaceReason   string `json:"replaceReason,omitempty"`
	ProtocolVersion int    `json:"protocolVersion"`
}

// ReplaceReasons lists the accepted values of AgentHelloPayload.ReplaceReason.
var ReplaceReasons = []string{"new", "resume", "fork"}

// ValidReplaceReason reports whether reason is one of ReplaceReasons.
func ValidReplaceReason(reason string) bool {
	for _, r := range ReplaceReasons {
		if r == reason {
			return true
		}
	}
	return false
}

// SessionReplacedPayload tells clients that session From was replaced by session To.
type SessionReplacedPayload struct {
	From   string `json:"from"`
	To     string `json:"to"`
	Reason string `json:"reason,omitempty"`
}

// ContextUsage is the share of the model context window in use. Tokens and
// Percent are nil right after a compaction, before pi has a new estimate.
type ContextUsage struct {
	Tokens        *int64   `json:"tokens"`
	ContextWindow int64    `json:"contextWindow"`
	Percent       *float64 `json:"percent"`
}

type ClientHelloPayload struct {
	ServerToken string `json:"serverToken"`
	ClientID    string `json:"clientId"`
}

type SessionSummary struct {
	SessionID        string `json:"sessionId"`
	SessionName      string `json:"sessionName,omitempty"`
	Host             string `json:"host"`
	Cwd              string `json:"cwd"`
	Branch           string `json:"branch,omitempty"`
	Model            string `json:"model,omitempty"`
	ModelRef         string `json:"modelRef,omitempty"`
	ThinkingLevel    string `json:"thinkingLevel,omitempty"`
	State            string `json:"state"`
	RunningTool      string `json:"runningTool,omitempty"`
	RequirePairing   bool   `json:"requirePairing"`
	ConnectedAt      int64  `json:"connectedAt"`
	LastSeq          uint64 `json:"lastSeq"`
	ExtensionVersion string `json:"extensionVersion,omitempty"`
	// AutoApprove is nil for agents that predate agent-side auto-approve.
	AutoApprove  *bool         `json:"autoApprove,omitempty"`
	ContextUsage *ContextUsage `json:"contextUsage,omitempty"`
}

type ClientWelcomePayload struct {
	ClientID string           `json:"clientId"`
	Sessions []SessionSummary `json:"sessions"`
	// Launchers is always present, empty when no launcher is connected.
	Launchers []LauncherSummary `json:"launchers"`
}

type SessionsUpdatePayload struct {
	Sessions []SessionSummary `json:"sessions"`
}

type SessionSubscribePayload struct {
	SessionID string `json:"sessionId"`
	LastSeq   uint64 `json:"lastSeq,omitempty"`
}

type SessionStatePayload struct {
	State         string        `json:"state"`
	SessionName   string        `json:"sessionName,omitempty"`
	Branch        string        `json:"branch,omitempty"`
	Model         string        `json:"model,omitempty"`
	ModelRef      string        `json:"modelRef,omitempty"`
	ThinkingLevel string        `json:"thinkingLevel,omitempty"`
	RunningTool   string        `json:"runningTool,omitempty"`
	AutoApprove   *bool         `json:"autoApprove,omitempty"`
	ContextUsage  *ContextUsage `json:"contextUsage,omitempty"`
}

type SessionOfflinePayload struct {
	SessionID string `json:"sessionId"`
	Reason    string `json:"reason,omitempty"`
}

type HistoryRequestPayload struct {
	ClientID       string `json:"clientId,omitempty"`
	PairStatusOnly bool   `json:"pairStatusOnly,omitempty"`
}

type PromptImage struct {
	MediaType string `json:"mediaType"`
	Data      string `json:"data"`
}

type PromptSendPayload struct {
	SessionID string        `json:"sessionId,omitempty"`
	Text      string        `json:"text"`
	DeliverAs string        `json:"deliverAs,omitempty"`
	Images    []PromptImage `json:"images,omitempty"`
}

type PairSubmitPayload struct {
	SessionID string `json:"sessionId,omitempty"`
	Code      string `json:"code"`
}

type ApprovalResponsePayload struct {
	SessionID string `json:"sessionId,omitempty"`
	RequestID string `json:"requestId"`
	Approved  bool   `json:"approved"`
}

// ApprovalModePayload toggles agent-side auto-approve.
type ApprovalModePayload struct {
	SessionID   string `json:"sessionId,omitempty"`
	AutoApprove bool   `json:"autoApprove"`
}

// UIResponsePayload answers an extension UI dialog bridged to the web.
// At most one of Confirmed (confirm dialogs) or Value (select/input/editor)
// carries the answer; Cancelled means the dialog was dismissed.
type UIResponsePayload struct {
	SessionID string  `json:"sessionId,omitempty"`
	RequestID string  `json:"requestId"`
	Cancelled bool    `json:"cancelled,omitempty"`
	Confirmed *bool   `json:"confirmed,omitempty"`
	Value     *string `json:"value,omitempty"`
}

type ErrorPayload struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// ClientCommandTypes lists the message types a client may relay to an agent.
// New web commands must be added here or the relay rejects them.
var ClientCommandTypes = []string{
	TypeApprovalMode,
	TypeApprovalResponse,
	TypeCommandsRequest,
	TypeDigestRequest,
	TypePairSubmit,
	TypePromptSend,
	TypeTurnAbort,
	TypeUIResponse,
	TypeSessionSpawn,
}

// IsClientCommand reports whether msgType is an allowed client command.
// history.request is server-generated and intentionally absent.
func IsClientCommand(msgType string) bool {
	for _, t := range ClientCommandTypes {
		if t == msgType {
			return true
		}
	}
	return false
}

// NewEnvelope encodes a typed payload into a wire Envelope.
func NewEnvelope(msgType string, sessionID string, payload any) (Envelope, error) {
	var raw json.RawMessage
	if payload != nil {
		b, err := json.Marshal(payload)
		if err != nil {
			return Envelope{}, fmt.Errorf("marshal %s payload: %w", msgType, err)
		}
		raw = b
	}
	return Envelope{
		Type:      msgType,
		SessionID: sessionID,
		TS:        time.Now().UnixMilli(),
		Payload:   raw,
	}, nil
}

// DecodePayload unmarshals an Envelope's raw JSON payload into T.
func DecodePayload[T any](raw json.RawMessage) (T, error) {
	var out T
	if len(raw) == 0 {
		return out, fmt.Errorf("empty payload")
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return out, err
	}
	return out, nil
}

// Limits for identifiers and agent-supplied metadata. Every string from a
// peer is bounded before it enters the hub, logs, or session summaries.
const (
	MaxSessionIDLen        = 128
	MaxClientIDLen         = 128
	MaxSessionNameLen      = 256
	MaxHostLen             = 253
	MaxCwdLen              = 1024
	MaxBranchLen           = 256
	MaxModelLen            = 256
	MaxModelRefLen         = 512
	MaxThinkingLevelLen    = 32
	MaxExtensionVersionLen = 64
	MaxStateLen            = 32
	MaxRunningToolLen      = 128
)

// ValidSessionID reports whether id is a non-empty session id of at most
// MaxSessionIDLen ASCII letters, digits, '.', '_', ':' or '-'. pi uses UUIDs.
func ValidSessionID(id string) bool {
	return validID(id, MaxSessionIDLen)
}

// ValidClientID reports whether id is a 1..MaxClientIDLen client id using the
// same charset as session ids. Browser tabs derive their id from their cookie.
func ValidClientID(id string) bool {
	return validID(id, MaxClientIDLen)
}

func validMetadata(value string, max int) bool {
	return len(value) <= max && !strings.ContainsRune(value, 0)
}

// Validate checks the shape and bounds of an agent.hello payload.
func (p AgentHelloPayload) Validate() error {
	if !ValidSessionID(p.SessionID) {
		return errors.New("invalid sessionId")
	}
	for _, check := range []struct {
		name  string
		value string
		max   int
	}{
		{"sessionName", p.SessionName, MaxSessionNameLen},
		{"host", p.Host, MaxHostLen},
		{"cwd", p.Cwd, MaxCwdLen},
		{"branch", p.Branch, MaxBranchLen},
		{"model", p.Model, MaxModelLen},
		{"modelRef", p.ModelRef, MaxModelRefLen},
		{"thinkingLevel", p.ThinkingLevel, MaxThinkingLevelLen},
		{"extensionVersion", p.ExtensionVersion, MaxExtensionVersionLen},
		{"state", p.State, MaxStateLen},
	} {
		if !validMetadata(check.value, check.max) {
			return fmt.Errorf("invalid %s", check.name)
		}
	}
	return nil
}

// Validate checks the shape and bounds of a session.state payload.
func (p SessionStatePayload) Validate() error {
	for _, check := range []struct {
		name  string
		value string
		max   int
	}{
		{"state", p.State, MaxStateLen},
		{"sessionName", p.SessionName, MaxSessionNameLen},
		{"branch", p.Branch, MaxBranchLen},
		{"model", p.Model, MaxModelLen},
		{"modelRef", p.ModelRef, MaxModelRefLen},
		{"thinkingLevel", p.ThinkingLevel, MaxThinkingLevelLen},
		{"runningTool", p.RunningTool, MaxRunningToolLen},
	} {
		if !validMetadata(check.value, check.max) {
			return fmt.Errorf("invalid %s", check.name)
		}
	}
	return nil
}

func validID(id string, maxLen int) bool {
	if id == "" || len(id) > maxLen {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		switch {
		case c >= 'a' && c <= 'z', c >= 'A' && c <= 'Z', c >= '0' && c <= '9':
		case c == '.', c == '_', c == ':', c == '-':
		default:
			return false
		}
	}
	return true
}
