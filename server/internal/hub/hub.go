package hub

import (
	"sort"
	"sync"
	"time"

	"github.com/wkqco33/pi-remote-control/server/internal/protocol"
)

// SendFunc enqueues an envelope for delivery without blocking.
// Returning false signals that the peer's buffer is full or closed.
type SendFunc func(env protocol.Envelope) bool

type agentEntry struct {
	gen     uint64
	summary protocol.SessionSummary
	ring    *RingBuffer
	send    SendFunc
	// paired holds the client ids the agent reported as paired for this session.
	paired map[string]struct{}
}

type clientEntry struct {
	gen           uint64
	id            string
	send          SendFunc
	subscriptions map[string]struct{}
}

// Hub routes messages between connected pi agents and web/mobile clients.
type Hub struct {
	mu             sync.RWMutex
	ringSize       int
	ringBytes      int64
	nextGen        uint64
	agents         map[string]*agentEntry
	clients        map[string]*clientEntry
	onAgentReplace func(sessionID string)
	launchers      map[string]*launcherEntry
	spawnTimes     map[string][]time.Time
	pairTimes      map[string][]time.Time
	now            func() time.Time
}

func New(ringSize int, ringBytes int64) *Hub {
	if ringSize < 1 {
		ringSize = 1
	}
	return &Hub{
		ringSize:  ringSize,
		ringBytes: ringBytes,
		agents:    make(map[string]*agentEntry),
		clients:   make(map[string]*clientEntry),

		launchers:  make(map[string]*launcherEntry),
		spawnTimes: make(map[string][]time.Time),
		pairTimes:  make(map[string][]time.Time),
		now:        time.Now,
	}
}

// RegisterAgent registers or replaces an active pi session.
// Returns the connection generation token used for events and unregistration.
func (h *Hub) RegisterAgent(hello protocol.AgentHelloPayload, send SendFunc) uint64 {
	h.mu.Lock()
	h.nextGen++
	gen := h.nextGen

	existing, exists := h.agents[hello.SessionID]
	var ring *RingBuffer
	if exists {
		ring = existing.ring
	} else {
		ring = NewRingBuffer(h.ringSize, h.ringBytes)
	}

	state := hello.State
	if state == "" {
		state = "idle"
	}

	h.agents[hello.SessionID] = &agentEntry{
		gen:    gen,
		ring:   ring,
		send:   send,
		paired: make(map[string]struct{}),
		summary: protocol.SessionSummary{
			SessionID:        hello.SessionID,
			SessionName:      hello.SessionName,
			Host:             hello.Host,
			Cwd:              hello.Cwd,
			Branch:           hello.Branch,
			Model:            hello.Model,
			ModelRef:         hello.ModelRef,
			ThinkingLevel:    hello.ThinkingLevel,
			State:            state,
			RequirePairing:   hello.RequirePairing,
			AutoApprove:      hello.AutoApprove,
			ExtensionVersion: hello.ExtensionVersion,
			ConnectedAt:      time.Now().UnixMilli(),
			LastSeq:          ring.LastSeq(),
		},
	}
	clients := h.snapshotClientsLocked()
	h.broadcastSessionsUpdate(clients)
	h.broadcastSessionReplaced(clients, hello)
	h.mu.Unlock()
	if exists && h.onAgentReplace != nil {
		h.onAgentReplace(hello.SessionID)
	}
	return gen
}

// SetOnAgentReplace sets an optional callback invoked when a sessionId is replaced by a new agent connection.
func (h *Hub) SetOnAgentReplace(fn func(sessionID string)) {
	h.mu.Lock()
	h.onAgentReplace = fn
	h.mu.Unlock()
}

// UnregisterAgent removes an agent if its generation matches the active one.
func (h *Hub) UnregisterAgent(sessionID string, gen uint64, reason string) {
	h.mu.Lock()
	agent, ok := h.agents[sessionID]
	if !ok || agent.gen != gen {
		h.mu.Unlock()
		return
	}
	delete(h.agents, sessionID)
	subs := h.subscribedClientsLocked(sessionID)
	allClients := h.snapshotClientsLocked()

	if env, err := protocol.NewEnvelope(protocol.TypeSessionOffline, sessionID, protocol.SessionOfflinePayload{
		SessionID: sessionID,
		Reason:    reason,
	}); err == nil {
		for _, c := range subs {
			c.send(env)
		}
	}
	h.broadcastSessionsUpdate(allClients)
	h.mu.Unlock()
}

// RegisterClient registers a browser/API client and returns the initial welcome payload.
func (h *Hub) RegisterClient(clientID string, send SendFunc) (uint64, protocol.ClientWelcomePayload) {
	h.mu.Lock()
	h.nextGen++
	gen := h.nextGen
	h.clients[clientID] = &clientEntry{
		gen:           gen,
		id:            clientID,
		send:          send,
		subscriptions: make(map[string]struct{}),
	}
	sessions := h.listSessionsLocked()
	launchers := h.listLaunchersLocked()
	h.mu.Unlock()

	return gen, protocol.ClientWelcomePayload{
		ClientID:  clientID,
		Sessions:  sessions,
		Launchers: launchers,
	}
}

// UnregisterClient removes a client if its generation matches.
func (h *Hub) UnregisterClient(clientID string, gen uint64) {
	h.mu.Lock()
	defer h.mu.Unlock()
	c, ok := h.clients[clientID]
	if !ok || c.gen != gen {
		return
	}
	delete(h.clients, clientID)
	// The spawn window outlives the connection so reconnecting does not reset it.
}

// ClientCount returns the number of currently connected clients.
func (h *Hub) ClientCount() int {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return len(h.clients)
}

// ListSessions returns a sorted snapshot of active sessions.
func (h *Hub) ListSessions() []protocol.SessionSummary {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return h.listSessionsLocked()
}

func (h *Hub) listSessionsLocked() []protocol.SessionSummary {
	out := make([]protocol.SessionSummary, 0, len(h.agents))
	for _, a := range h.agents {
		out = append(out, publicSessionSummary(a.summary))
	}
	sortSessionSummaries(out)
	return out
}

// sessionsForClientLocked keeps RunningTool only for sessions the client is subscribed to and may receive.
func (h *Hub) sessionsForClientLocked(clientID string) []protocol.SessionSummary {
	client := h.clients[clientID]
	out := make([]protocol.SessionSummary, 0, len(h.agents))
	for _, a := range h.agents {
		summary := publicSessionSummary(a.summary)
		if client != nil {
			if _, subscribed := client.subscriptions[a.summary.SessionID]; subscribed && h.clientMayReceiveLocked(a, clientID) {
				summary.RunningTool = a.summary.RunningTool
			}
		}
		out = append(out, summary)
	}
	sortSessionSummaries(out)
	return out
}

func publicSessionSummary(summary protocol.SessionSummary) protocol.SessionSummary {
	summary.RunningTool = ""
	return summary
}

func sortSessionSummaries(out []protocol.SessionSummary) {
	sort.Slice(out, func(i, j int) bool {
		if out[i].ConnectedAt != out[j].ConnectedAt {
			return out[i].ConnectedAt < out[j].ConnectedAt
		}
		return out[i].SessionID < out[j].SessionID
	})
}

func (h *Hub) snapshotClientsLocked() []*clientEntry {
	out := make([]*clientEntry, 0, len(h.clients))
	for _, c := range h.clients {
		out = append(out, c)
	}
	return out
}

func (h *Hub) subscribedClientsLocked(sessionID string) []*clientEntry {
	out := make([]*clientEntry, 0)
	for _, c := range h.clients {
		if _, ok := c.subscriptions[sessionID]; ok {
			out = append(out, c)
		}
	}
	return out
}

func (h *Hub) broadcastSessionsUpdate(clients []*clientEntry) {
	if len(clients) == 0 {
		return
	}
	for _, c := range clients {
		env, err := protocol.NewEnvelope(protocol.TypeSessionsUpdate, "", protocol.SessionsUpdatePayload{
			Sessions: h.sessionsForClientLocked(c.id),
		})
		if err != nil {
			return
		}
		c.send(env)
	}
}

// broadcastSessionReplaced tells every client that a session continues under a new id.
// Nobody is subscribed on their behalf; the web decides whether to follow.
func (h *Hub) broadcastSessionReplaced(clients []*clientEntry, hello protocol.AgentHelloPayload) {
	if hello.PreviousSessionID == "" || hello.PreviousSessionID == hello.SessionID || len(clients) == 0 {
		return
	}
	env, err := protocol.NewEnvelope(protocol.TypeSessionReplaced, hello.SessionID, protocol.SessionReplacedPayload{
		From:   hello.PreviousSessionID,
		To:     hello.SessionID,
		Reason: hello.ReplaceReason,
	})
	if err != nil {
		return
	}
	for _, c := range clients {
		c.send(env)
	}
}
