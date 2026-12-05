package protocol

import (
	"encoding/json"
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
