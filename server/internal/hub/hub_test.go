package hub

import (
	"sync"
	"testing"

	"github.com/wkqco33/pi-remote-control/server/internal/protocol"
)

type fakePeer struct {
	mu   sync.Mutex
	envs []protocol.Envelope
}

func (f *fakePeer) send(env protocol.Envelope) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.envs = append(f.envs, env)
	return true
}

func (f *fakePeer) list() []protocol.Envelope {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]protocol.Envelope, len(f.envs))
	copy(out, f.envs)
	return out
}

func TestHubRoutingAndReplay(t *testing.T) {
	h := New(16, 1<<20)
	agentPeer := &fakePeer{}
	clientPeer := &fakePeer{}

	gen := h.RegisterAgent(protocol.AgentHelloPayload{
		SessionID: "s1",
		Host:      "host1",
		Cwd:       "/repo",
		State:     "idle",
	}, agentPeer.send)

	cGen, welcome := h.RegisterClient("c1", clientPeer.send)
	defer h.UnregisterClient("c1", cGen)

	if len(welcome.Sessions) != 1 || welcome.Sessions[0].SessionID != "s1" {
		t.Fatalf("unexpected welcome sessions: %#v", welcome.Sessions)
	}

	h.Subscribe("c1", "s1", 0)
	// Initial subscribe triggers history.request to agent.
	if len(agentPeer.list()) != 1 || agentPeer.list()[0].Type != protocol.TypeHistoryRequest {
		t.Fatalf("expected history.request to agent, got %#v", agentPeer.list())
	}

	// Agent emits stream.delta
	deltaEnv, _ := protocol.NewEnvelope(protocol.TypeStreamDelta, "s1", map[string]string{"kind": "text", "delta": "hi"})
	h.HandleAgentEvent("s1", gen, deltaEnv)

	if len(clientPeer.list()) != 1 || clientPeer.list()[0].Seq != 1 {
		t.Fatalf("expected client to receive seq 1 delta, got %#v", clientPeer.list())
	}

	// Client sends prompt.send
	promptEnv, _ := protocol.NewEnvelope(protocol.TypePromptSend, "s1", protocol.PromptSendPayload{Text: "hello"})
	h.HandleClientCommand("c1", promptEnv)

	agentMsgs := agentPeer.list()
	if len(agentMsgs) != 2 || agentMsgs[1].Type != protocol.TypePromptSend || agentMsgs[1].ClientID != "c1" {
		t.Fatalf("expected prompt.send routed to agent with clientId, got %#v", agentMsgs)
	}

	// A new client restores history without replaying the old stream first.
	client2 := &fakePeer{}
	c2Gen, _ := h.RegisterClient("c2", client2.send)
	defer h.UnregisterClient("c2", c2Gen)
	h.Subscribe("c2", "s1", 0)
	request := expectHistoryRequest(t, agentPeer, "c2")
	if request.PairStatusOnly || len(client2.list()) != 0 {
		t.Fatalf("expected fresh history request, got %#v and %#v", request, client2.list())
	}
	snapshot, _ := protocol.NewEnvelope(protocol.TypeHistorySnapshot, "s1", map[string]bool{"paired": true})
	snapshot.ClientID = "c2"
	h.HandleAgentEvent("s1", gen, snapshot)
	if msgs := client2.list(); len(msgs) != 1 || msgs[0].Type != protocol.TypeHistorySnapshot || msgs[0].Seq != 1 {
		t.Fatalf("expected snapshot with replay baseline 1, got %#v", msgs)
	}

	// Stale unregister does not remove active agent
	h.UnregisterAgent("s1", gen+999, "stale")
	if len(h.ListSessions()) != 1 {
		t.Fatal("stale unregister should not remove active session")
	}

	// Real unregister notifies subscribers
	h.UnregisterAgent("s1", gen, "closed")
	if len(h.ListSessions()) != 0 {
		t.Fatal("expected 0 sessions after unregister")
	}
	foundOffline := false
	for _, e := range clientPeer.list() {
		if e.Type == protocol.TypeSessionOffline {
			foundOffline = true
		}
	}
	if !foundOffline {
		t.Fatal("expected session.offline sent to subscribed client")
	}
}

func TestHubResumeAndPrivatePairing(t *testing.T) {
	h := New(2, 1<<20)
	agent := &fakePeer{}
	gen := h.RegisterAgent(protocol.AgentHelloPayload{SessionID: "s1", RequirePairing: true}, agent.send)
	resuming, other := &fakePeer{}, &fakePeer{}
	h.RegisterClient("resume", resuming.send)
	h.RegisterClient("other", other.send)
	h.Subscribe("other", "s1", 0)

	for _, target := range []string{"", "other", "resume"} {
		challenge, _ := protocol.NewEnvelope(protocol.TypePairRequired, "s1", nil)
		challenge.ClientID = target
		h.HandleAgentEvent("s1", gen, challenge)
	}
	if msgs := other.list(); len(msgs) != 1 || msgs[0].Type != protocol.TypePairRequired || msgs[0].ClientID != "other" || msgs[0].Seq != 0 {
		t.Fatalf("expected only the targeted challenge without a sequence, got %#v", msgs)
	}
	if len(resuming.list()) != 0 || h.ListSessions()[0].LastSeq != 0 {
		t.Fatal("pairing messages must stay outside the broadcast and replay ring")
	}

	delta, _ := protocol.NewEnvelope(protocol.TypeStreamDelta, "s1", nil)
	h.HandleAgentEvent("s1", gen, delta)
	h.HandleAgentEvent("s1", gen, delta)
	h.HandleAgentEvent("s1", gen, delta)
	h.Subscribe("resume", "s1", 1)
	if !expectHistoryRequest(t, agent, "resume").PairStatusOnly {
		t.Fatal("resume should request only fresh pairing status after replay")
	}
	if msgs := resuming.list(); len(msgs) != 2 || msgs[0].Seq != 2 || msgs[1].Seq != 3 {
		t.Fatalf("expected incremental replay from sequence 1, got %#v", msgs)
	}

	status, _ := protocol.NewEnvelope(protocol.TypePairStatus, "s1", map[string]bool{"paired": true})
	status.ClientID = "resume"
	h.HandleAgentEvent("s1", gen, status)
	if msgs := resuming.list(); len(msgs) != 3 || msgs[2].Type != protocol.TypePairStatus || msgs[2].Seq != 0 {
		t.Fatalf("expected targeted pairing status, got %#v", msgs)
	}
	if msgs := other.list(); len(msgs) != 4 {
		t.Fatalf("pairing status leaked to another client: %#v", msgs)
	}

	h.HandleAgentEvent("s1", gen, delta)
	for _, seq := range []uint64{1, 9} {
		h.Subscribe("resume", "s1", seq)
		if expectHistoryRequest(t, agent, "resume").PairStatusOnly {
			t.Fatalf("sequence %d should request a fresh snapshot", seq)
		}
	}
	if msgs := resuming.list(); len(msgs) != 4 {
		t.Fatalf("unexpected replay with an unusable cursor: %#v", msgs)
	}
}

func TestReplacedAgentEventsDoNotChangeSession(t *testing.T) {
	h := New(8, 1<<20)
	sessionID := "s1"
	hello := protocol.AgentHelloPayload{SessionID: sessionID, State: "idle"}
	oldGeneration := h.RegisterAgent(hello, (&fakePeer{}).send)
	delta, _ := protocol.NewEnvelope(protocol.TypeStreamDelta, sessionID, nil)
	h.HandleAgentEvent(sessionID, oldGeneration, delta)

	viewer := &fakePeer{}
	h.RegisterClient("viewer", viewer.send)
	h.Subscribe("viewer", sessionID, 0)
	newGeneration := h.RegisterAgent(hello, (&fakePeer{}).send)
	before := len(viewer.list())
	staleState, _ := protocol.NewEnvelope(protocol.TypeSessionState, sessionID, protocol.SessionStatePayload{State: "busy"})
	staleHistory, _ := protocol.NewEnvelope(protocol.TypeHistorySnapshot, sessionID, nil)
	staleHistory.ClientID = "viewer"
	h.HandleAgentEvent(sessionID, oldGeneration, staleState)
	h.HandleAgentEvent(sessionID, oldGeneration, staleHistory)
	h.UnregisterAgent(sessionID, oldGeneration, "old connection closed")

	sessions := h.ListSessions()
	if len(sessions) != 1 || sessions[0].State != "idle" || sessions[0].LastSeq != 1 {
		t.Fatalf("old connection changed the replacement session: %+v", sessions)
	}
	if got := viewer.list()[before:]; len(got) != 0 {
		t.Fatalf("old connection delivered events to the viewer: %+v", got)
	}

	h.HandleAgentEvent(sessionID, newGeneration, delta)
	if got := viewer.list()[before:]; len(got) != 1 || got[0].Type != protocol.TypeStreamDelta || got[0].Seq != 2 {
		t.Fatalf("expected replacement connection's live event at sequence 2, got %+v", got)
	}
	reconnecting := &fakePeer{}
	h.RegisterClient("reconnecting", reconnecting.send)
	h.Subscribe("reconnecting", sessionID, 1)
	if got := reconnecting.list(); len(got) != 1 || got[0].Type != protocol.TypeStreamDelta || got[0].Seq != 2 {
		t.Fatalf("expected only the replacement connection's event in replay, got %+v", got)
	}
}

func expectHistoryRequest(t *testing.T, agent *fakePeer, target string) protocol.HistoryRequestPayload {
	t.Helper()
	msgs := agent.list()
	if len(msgs) == 0 {
		t.Fatal("agent did not receive a history request")
	}
	env := msgs[len(msgs)-1]
	payload, err := protocol.DecodePayload[protocol.HistoryRequestPayload](env.Payload)
	if err != nil || env.Type != protocol.TypeHistoryRequest || env.ClientID != target || payload.ClientID != target {
		t.Fatalf("expected history request for %q, got %#v and %v", target, env, err)
	}
	return payload
}

func TestSessionStatePropagatesAutoApprove(t *testing.T) {
	h := New(8, 1<<20)
	off, on := false, true
	gen := h.RegisterAgent(protocol.AgentHelloPayload{SessionID: "s1", AutoApprove: &off, ExtensionVersion: "1.2.3"}, func(protocol.Envelope) bool { return true })
	if got := h.ListSessions()[0].ExtensionVersion; got != "1.2.3" {
		t.Fatalf("expected extension version from hello, got %q", got)
	}
	if got := h.ListSessions()[0].AutoApprove; got == nil || *got {
		t.Fatalf("expected autoApprove=false from hello, got %v", got)
	}

	env, err := protocol.NewEnvelope(protocol.TypeSessionState, "s1", protocol.SessionStatePayload{State: "busy", AutoApprove: &on})
	if err != nil {
		t.Fatal(err)
	}
	h.HandleAgentEvent("s1", gen, env)
	if got := h.ListSessions()[0].AutoApprove; got == nil || !*got {
		t.Fatalf("expected autoApprove=true after session.state, got %v", got)
	}
}

func TestSessionStatePropagatesModelRef(t *testing.T) {
	h := New(8, 1<<20)
	gen := h.RegisterAgent(protocol.AgentHelloPayload{SessionID: "s1", Model: "small", ModelRef: "acme/small"}, func(protocol.Envelope) bool { return true })
	if got := h.ListSessions()[0].ModelRef; got != "acme/small" {
		t.Fatalf("expected modelRef from hello, got %q", got)
	}
	env, err := protocol.NewEnvelope(protocol.TypeSessionState, "s1", protocol.SessionStatePayload{State: "idle", Model: "large", ModelRef: "acme/large"})
	if err != nil {
		t.Fatal(err)
	}
	h.HandleAgentEvent("s1", gen, env)
	if got := h.ListSessions()[0].ModelRef; got != "acme/large" {
		t.Fatalf("expected modelRef from session.state, got %q", got)
	}
}

func TestCommandCatalogReachesOnlyTheRequester(t *testing.T) {
	h := New(8, 1<<20)
	gen := h.RegisterAgent(protocol.AgentHelloPayload{SessionID: "s1"}, func(protocol.Envelope) bool { return true })
	received := map[string]int{}
	for _, id := range []string{"a", "b"} {
		h.RegisterClient(id, func(env protocol.Envelope) bool {
			if env.Type == protocol.TypeCommandsSnapshot {
				received[id]++
			}
			return true
		})
		h.Subscribe(id, "s1", 0)
	}

	env, err := protocol.NewEnvelope(protocol.TypeCommandsSnapshot, "s1", map[string]any{"commands": []string{}})
	if err != nil {
		t.Fatal(err)
	}
	env.ClientID = "a"
	h.HandleAgentEvent("s1", gen, env)

	if received["a"] != 1 || received["b"] != 0 {
		t.Fatalf("unexpected delivery: %v", received)
	}
	if got := h.ListSessions()[0].LastSeq; got != 0 {
		t.Fatalf("catalog must not enter the replay buffer, lastSeq=%d", got)
	}
}

func TestHandleClientCommandReportsAgentBusyWhenSendFails(t *testing.T) {
	h := New(8, 1<<20)
	h.RegisterAgent(protocol.AgentHelloPayload{SessionID: "s1"}, func(protocol.Envelope) bool { return false })

	var clientErrs []protocol.ErrorPayload
	h.RegisterClient("c1", func(env protocol.Envelope) bool {
		if env.Type == protocol.TypeError {
			if p, err := protocol.DecodePayload[protocol.ErrorPayload](env.Payload); err == nil {
				clientErrs = append(clientErrs, p)
			}
		}
		return true
	})

	cmdEnv, err := protocol.NewEnvelope(protocol.TypePromptSend, "s1", protocol.PromptSendPayload{Text: "hi"})
	if err != nil {
		t.Fatal(err)
	}
	h.HandleClientCommand("c1", cmdEnv)

	if len(clientErrs) != 1 || clientErrs[0].Code != "agent_busy" {
		t.Fatalf("expected agent_busy error, got %#v", clientErrs)
	}
}

func TestSessionReplacedReachesEveryClientWithoutSubscribing(t *testing.T) {
	h := New(8, 1<<20)
	noop := func(protocol.Envelope) bool { return true }
	h.RegisterAgent(protocol.AgentHelloPayload{SessionID: "old"}, noop)
	a, b := &fakePeer{}, &fakePeer{}
	h.RegisterClient("a", a.send)
	h.RegisterClient("b", b.send)

	h.RegisterAgent(protocol.AgentHelloPayload{SessionID: "new", PreviousSessionID: "old", ReplaceReason: "resume"}, noop)

	for name, peer := range map[string]*fakePeer{"a": a, "b": b} {
		var got []protocol.Envelope
		for _, env := range peer.list() {
			if env.Type == protocol.TypeSessionReplaced {
				got = append(got, env)
			}
		}
		if len(got) != 1 || got[0].SessionID != "new" {
			t.Fatalf("client %s: expected one session.replaced for new, got %+v", name, got)
		}
		payload, err := protocol.DecodePayload[protocol.SessionReplacedPayload](got[0].Payload)
		if err != nil || payload.From != "old" || payload.To != "new" || payload.Reason != "resume" {
			t.Fatalf("client %s: unexpected payload %+v err=%v", name, payload, err)
		}
	}
	if _, ok := h.clients["a"].subscriptions["new"]; ok {
		t.Fatal("hub must not subscribe clients to the replacement")
	}
}

func TestSessionReplacedSkippedWithoutRealPredecessor(t *testing.T) {
	h := New(8, 1<<20)
	peer := &fakePeer{}
	h.RegisterClient("a", peer.send)
	noop := func(protocol.Envelope) bool { return true }
	h.RegisterAgent(protocol.AgentHelloPayload{SessionID: "s1"}, noop)
	h.RegisterAgent(protocol.AgentHelloPayload{SessionID: "s1", PreviousSessionID: "s1"}, noop)
	for _, env := range peer.list() {
		if env.Type == protocol.TypeSessionReplaced {
			t.Fatalf("unexpected session.replaced: %+v", env)
		}
	}
}

func TestStateEventUpdatesThinkingLevelAndContextUsage(t *testing.T) {
	h := New(8, 1<<20)
	noop := func(protocol.Envelope) bool { return true }
	gen := h.RegisterAgent(protocol.AgentHelloPayload{SessionID: "s1", ThinkingLevel: "low"}, noop)
	if got := h.ListSessions()[0]; got.ThinkingLevel != "low" || got.ContextUsage != nil {
		t.Fatalf("unexpected initial summary: %+v", got)
	}

	tokens, percent := int64(60000), 30.0
	send := func(st protocol.SessionStatePayload) {
		env, err := protocol.NewEnvelope(protocol.TypeSessionState, "s1", st)
		if err != nil {
			t.Fatal(err)
		}
		h.HandleAgentEvent("s1", gen, env)
	}
	send(protocol.SessionStatePayload{State: "idle", ThinkingLevel: "high",
		ContextUsage: &protocol.ContextUsage{Tokens: &tokens, ContextWindow: 200000, Percent: &percent}})
	got := h.ListSessions()[0]
	if got.ThinkingLevel != "high" || got.ContextUsage == nil || *got.ContextUsage.Tokens != 60000 || got.ContextUsage.ContextWindow != 200000 {
		t.Fatalf("state not applied: %+v", got)
	}

	// A state without these fields keeps the last known values; a new usage replaces the old one.
	send(protocol.SessionStatePayload{State: "busy"})
	got = h.ListSessions()[0]
	if got.ThinkingLevel != "high" || got.ContextUsage == nil {
		t.Fatalf("absent fields must not clear: %+v", got)
	}
	send(protocol.SessionStatePayload{State: "idle", ContextUsage: &protocol.ContextUsage{ContextWindow: 100000}})
	got = h.ListSessions()[0]
	if got.ContextUsage.Tokens != nil || got.ContextUsage.Percent != nil || got.ContextUsage.ContextWindow != 100000 {
		t.Fatalf("usage not replaced: %+v", got.ContextUsage)
	}
}
