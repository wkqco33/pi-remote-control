package protocol

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestEnvelopeRoundTrip(t *testing.T) {
	env, err := NewEnvelope(TypeAgentHello, "sess-1", AgentHelloPayload{
		ServerToken:     "tok",
		SessionID:       "sess-1",
		Host:            "workstation",
		Cwd:             "/tmp/proj",
		State:           "idle",
		RequirePairing:  true,
		ProtocolVersion: ProtocolVersion,
	})
	if err != nil {
		t.Fatalf("NewEnvelope failed: %v", err)
	}

	raw, err := json.Marshal(env)
	if err != nil {
		t.Fatalf("json.Marshal failed: %v", err)
	}

	var decoded Envelope
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("json.Unmarshal failed: %v", err)
	}
	if decoded.Type != TypeAgentHello || decoded.SessionID != "sess-1" {
		t.Fatalf("unexpected envelope header: %#v", decoded)
	}

	hello, err := DecodePayload[AgentHelloPayload](decoded.Payload)
	if err != nil {
		t.Fatalf("DecodePayload failed: %v", err)
	}
	if hello.Host != "workstation" || !hello.RequirePairing || hello.ProtocolVersion != 1 {
		t.Fatalf("unexpected hello payload: %#v", hello)
	}
}

func TestDecodePayloadRejectsEmpty(t *testing.T) {
	if _, err := DecodePayload[ClientHelloPayload](nil); err == nil {
		t.Fatal("expected error for empty payload")
	}
}

func TestValidSessionID(t *testing.T) {
	valid := []string{"s1", "ephemeral-1234", "0193f2a4-7b1c-7d3e-9f00-123456789abc", "a.b_c:d"}
	for _, id := range valid {
		if !ValidSessionID(id) {
			t.Errorf("ValidSessionID(%q) = false, want true", id)
		}
	}
	long := make([]byte, MaxSessionIDLen+1)
	for i := range long {
		long[i] = 'a'
	}
	invalid := []string{"", "a b", "a/b", "<script>", "세션", string(long)}
	for _, id := range invalid {
		if ValidSessionID(id) {
			t.Errorf("ValidSessionID(%q) = true, want false", id)
		}
	}
}

func TestValidReplaceReason(t *testing.T) {
	for _, ok := range []string{"new", "resume", "fork"} {
		if !ValidReplaceReason(ok) {
			t.Fatalf("%q must be valid", ok)
		}
	}
	for _, bad := range []string{"", "quit", "reload", "NEW"} {
		if ValidReplaceReason(bad) {
			t.Fatalf("%q must be invalid", bad)
		}
	}
}

func TestContextUsageKeepsNullFields(t *testing.T) {
	raw, err := json.Marshal(ContextUsage{ContextWindow: 1000})
	if err != nil {
		t.Fatal(err)
	}
	if string(raw) != `{"tokens":null,"contextWindow":1000,"percent":null}` {
		t.Fatalf("unexpected json %s", raw)
	}
}

func TestIsClientCommand(t *testing.T) {
	tests := []struct {
		msgType string
		want    bool
	}{
		{TypePromptSend, true},
		{TypeTurnAbort, true},
		{TypeApprovalResponse, true},
		{TypeApprovalMode, true},
		{TypePairSubmit, true},
		{TypeCommandsRequest, true},
		{TypeDigestRequest, true},
		{TypeSessionSpawn, true},
		{TypeSpawnResult, false},
		{TypeLauncherHello, false},
		{TypeLaunchersUpdate, false},
		{TypeHistoryRequest, false},
		{TypeAgentHello, false},
		{TypeClientHello, false},
		{TypeStreamDelta, false},
		{TypePing, false},
		{"", false},
		{"unknown.type", false},
	}
	for _, tt := range tests {
		if got := IsClientCommand(tt.msgType); got != tt.want {
			t.Errorf("IsClientCommand(%q) = %v, want %v", tt.msgType, got, tt.want)
		}
	}
}

func TestValidClientID(t *testing.T) {
	valid := []string{"web-1", "browser-abc_123", "a.b_c:d", "x"}
	for _, id := range valid {
		if !ValidClientID(id) {
			t.Errorf("ValidClientID(%q) = false, want true", id)
		}
	}
	long := make([]byte, MaxClientIDLen+1)
	for i := range long {
		long[i] = 'a'
	}
	invalid := []string{"", "a b", "a/b", "<script>", "세션", string(long)}
	for _, id := range invalid {
		if ValidClientID(id) {
			t.Errorf("ValidClientID(%q) = true, want false", id)
		}
	}
}

func TestAgentHelloValidateBounds(t *testing.T) {
	base := AgentHelloPayload{
		SessionID:        "s1",
		SessionName:      "name",
		Host:             "host",
		Cwd:              "/repo",
		Branch:           "main",
		Model:            "small",
		ModelRef:         "acme/small",
		ThinkingLevel:    "low",
		ExtensionVersion: "1.2.3",
		State:            "idle",
	}
	if err := base.Validate(); err != nil {
		t.Fatalf("valid hello rejected: %v", err)
	}
	tooLong := func(n int) string { return strings.Repeat("x", n) }
	cases := []struct {
		name string
		edit func(*AgentHelloPayload)
	}{
		{"invalid sessionId", func(h *AgentHelloPayload) { h.SessionID = "bad id" }},
		{"sessionName", func(h *AgentHelloPayload) { h.SessionName = tooLong(MaxSessionNameLen + 1) }},
		{"host", func(h *AgentHelloPayload) { h.Host = tooLong(MaxHostLen + 1) }},
		{"cwd", func(h *AgentHelloPayload) { h.Cwd = tooLong(MaxCwdLen + 1) }},
		{"branch", func(h *AgentHelloPayload) { h.Branch = tooLong(MaxBranchLen + 1) }},
		{"model", func(h *AgentHelloPayload) { h.Model = tooLong(MaxModelLen + 1) }},
		{"modelRef", func(h *AgentHelloPayload) { h.ModelRef = tooLong(MaxModelRefLen + 1) }},
		{"thinkingLevel", func(h *AgentHelloPayload) { h.ThinkingLevel = tooLong(MaxThinkingLevelLen + 1) }},
		{"extensionVersion", func(h *AgentHelloPayload) { h.ExtensionVersion = tooLong(MaxExtensionVersionLen + 1) }},
		{"state", func(h *AgentHelloPayload) { h.State = tooLong(MaxStateLen + 1) }},
		{"nul host", func(h *AgentHelloPayload) { h.Host = "host\x00" }},
	}
	for _, tc := range cases {
		hello := base
		tc.edit(&hello)
		if err := hello.Validate(); err == nil {
			t.Errorf("%s: expected validation error", tc.name)
		}
	}
}

func TestSessionStateValidateBounds(t *testing.T) {
	valid := SessionStatePayload{State: "busy", SessionName: "n", Branch: "b", Model: "m", ModelRef: "p/m", ThinkingLevel: "high", RunningTool: "bash"}
	if err := valid.Validate(); err != nil {
		t.Fatalf("valid state rejected: %v", err)
	}
	if err := (SessionStatePayload{State: "busy", ModelRef: strings.Repeat("m", MaxModelRefLen+1)}).Validate(); err == nil {
		t.Fatal("oversized modelRef accepted")
	}
	if err := (SessionStatePayload{State: "idle", RunningTool: strings.Repeat("t", MaxRunningToolLen+1)}).Validate(); err == nil {
		t.Fatal("oversized runningTool accepted")
	}
}

func TestUIResponsePayloadRoundTrip(t *testing.T) {
	if !IsClientCommand(TypeUIResponse) {
		t.Fatal("ui.response must be a client command")
	}
	confirmed := true
	env, err := NewEnvelope(TypeUIResponse, "sess-1", UIResponsePayload{
		RequestID: "uip-1",
		Confirmed: &confirmed,
	})
	if err != nil {
		t.Fatalf("NewEnvelope failed: %v", err)
	}
	payload, err := DecodePayload[UIResponsePayload](env.Payload)
	if err != nil {
		t.Fatalf("DecodePayload failed: %v", err)
	}
	if payload.RequestID != "uip-1" || payload.Confirmed == nil || !*payload.Confirmed || payload.Cancelled {
		t.Fatalf("unexpected payload: %#v", payload)
	}
}
