package hub

import (
	"encoding/json"
	"time"

	"github.com/wkqco33/pi-remote-control/server/internal/protocol"
)

// Subscribe attaches a client to a session and restores history and pairing state.
func (h *Hub) Subscribe(clientID string, sessionID string, lastSeq uint64) {
	h.mu.Lock()
	defer h.mu.Unlock()

	client, ok := h.clients[clientID]
	if !ok {
		return
	}
	client.subscriptions[sessionID] = struct{}{}
	agent := h.agents[sessionID]

	if agent == nil {
		if env, err := protocol.NewEnvelope(protocol.TypeSessionOffline, sessionID, protocol.SessionOfflinePayload{
			SessionID: sessionID,
			Reason:    "session not connected",
		}); err == nil {
			client.send(env)
		}
		return
	}

	request := protocol.HistoryRequestPayload{ClientID: clientID}
	// Unpaired clients never read replayed events from the session ring.
	if lastSeq > 0 && lastSeq <= agent.summary.LastSeq && h.clientMayReceiveLocked(agent, clientID) {
		replay, truncated := agent.ring.Since(lastSeq)
		if !truncated {
			request.PairStatusOnly = true
			for _, item := range replay {
				if !client.send(item) {
					request.PairStatusOnly = false
					break
				}
			}
		}
	}
	if req, err := protocol.NewEnvelope(protocol.TypeHistoryRequest, sessionID, request); err == nil {
		req.ClientID = clientID
		agent.send(req)
	}
}

// Unsubscribe detaches a client from a session.
func (h *Hub) Unsubscribe(clientID string, sessionID string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if client, ok := h.clients[clientID]; ok {
		delete(client.subscriptions, sessionID)
	}
}

// HandleAgentEvent processes an inbound envelope from the active agent connection.
func (h *Hub) HandleAgentEvent(sessionID string, gen uint64, env protocol.Envelope) {
	env.SessionID = sessionID
	if env.TS == 0 {
		env.TS = time.Now().UnixMilli()
	}

	h.mu.Lock()
	agent, ok := h.agents[sessionID]
	if !ok || agent.gen != gen {
		h.mu.Unlock()
		return
	}

	var allClients []*clientEntry
	if env.Type == protocol.TypeSessionState {
		st, err := protocol.DecodePayload[protocol.SessionStatePayload](env.Payload)
		if err != nil || st.Validate() != nil {
			h.mu.Unlock()
			return
		}
		{
			if st.State != "" {
				agent.summary.State = st.State
			}
			if st.SessionName != "" {
				agent.summary.SessionName = st.SessionName
			}
			if st.Branch != "" {
				agent.summary.Branch = st.Branch
			}
			if st.Model != "" {
				agent.summary.Model = st.Model
			}
			if st.ModelRef != "" {
				agent.summary.ModelRef = st.ModelRef
			}
			if st.ThinkingLevel != "" {
				agent.summary.ThinkingLevel = st.ThinkingLevel
			}
			if st.ContextUsage != nil {
				agent.summary.ContextUsage = st.ContextUsage
			}
			agent.summary.RunningTool = st.RunningTool
			if st.AutoApprove != nil {
				agent.summary.AutoApprove = st.AutoApprove
			}
			allClients = h.snapshotClientsLocked()
		}
	}

	// Pairing events and command catalogs are private to a subscribed client and have no replay sequence.
	switch env.Type {
	case protocol.TypePairRequired:
		// A fresh challenge or a revocation means the client is no longer paired.
		h.setPairedLocked(agent, env.ClientID, false)
		h.sendTargetedLocked(sessionID, 0, env)
		h.mu.Unlock()
		return
	case protocol.TypePairStatus:
		if p, err := protocol.DecodePayload[struct {
			Paired bool `json:"paired"`
		}](env.Payload); err == nil {
			h.setPairedLocked(agent, env.ClientID, p.Paired)
		}
		h.sendTargetedLocked(sessionID, 0, env)
		h.mu.Unlock()
		return
	case protocol.TypePairResult:
		if p, err := protocol.DecodePayload[struct {
			OK bool `json:"ok"`
		}](env.Payload); err == nil {
			h.setPairedLocked(agent, env.ClientID, p.OK)
		}
		h.sendTargetedLocked(sessionID, 0, env)
		h.mu.Unlock()
		return
	case protocol.TypeCommandsSnapshot:
		h.sendTargetedLocked(sessionID, 0, env)
		h.mu.Unlock()
		return
	case protocol.TypeHistorySnapshot:
		if env.ClientID == "" {
			break
		}
		if p, err := protocol.DecodePayload[struct {
			Paired *bool `json:"paired"`
		}](env.Payload); err == nil && p.Paired != nil {
			h.setPairedLocked(agent, env.ClientID, *p.Paired)
		}
		// A fresh snapshot replaces any older timeline or replay cursor.
		h.sendTargetedLocked(sessionID, agent.summary.LastSeq, env)
		h.mu.Unlock()
		return
	}

	sequenced := agent.ring.Push(env)
	agent.summary.LastSeq = sequenced.Seq
	// Enqueue under the replay lock so a subscriber sees each event as
	// either replay or live delivery. Unpaired clients never receive live
	// conversation events while the session requires pairing.
	for _, c := range h.subscribedClientsLocked(sessionID) {
		if !h.clientMayReceiveLocked(agent, c.id) {
			continue
		}
		c.send(sequenced)
	}
	if allClients != nil {
		h.broadcastSessionsUpdate(allClients)
	}
	h.mu.Unlock()
}

// HandleClientCommand routes an inbound command from a client to the target agent.
func (h *Hub) HandleClientCommand(clientID string, env protocol.Envelope) {
	sessionID := env.SessionID
	if sessionID == "" {
		sessionID = extractSessionID(env.Payload)
	}
	if sessionID == "" {
		h.sendErrorToClient(clientID, "", "missing_session", "sessionId is required")
		return
	}

	h.mu.Lock()
	agent := h.agents[sessionID]
	if agent == nil {
		h.mu.Unlock()
		h.sendErrorToClient(clientID, sessionID, "session_offline", "target pi session is not connected")
		return
	}
	if env.Type == protocol.TypePairSubmit && !h.allowPairLocked(clientID) {
		h.mu.Unlock()
		h.sendErrorToClient(clientID, sessionID, "rate_limited", "too many pairing attempts; try again later")
		return
	}

	env.SessionID = sessionID
	env.ClientID = clientID
	if env.TS == 0 {
		env.TS = time.Now().UnixMilli()
	}
	// Send while holding the hub lock: a concurrent replace must not leave the
	// command delivered to a connection generation that is no longer current.
	sent := agent.send(env)
	h.mu.Unlock()
	if !sent {
		h.sendErrorToClient(clientID, sessionID, "agent_busy", "target pi session is temporarily busy")
	}
}

func (h *Hub) sendErrorToClient(clientID string, sessionID string, code string, message string) {
	env, err := protocol.NewEnvelope(protocol.TypeError, sessionID, protocol.ErrorPayload{
		Code:    code,
		Message: message,
	})
	if err != nil {
		return
	}
	h.mu.RLock()
	defer h.mu.RUnlock()
	if c := h.clients[clientID]; c != nil {
		c.send(env)
	}
}

func (h *Hub) sendTargetedLocked(sessionID string, seq uint64, env protocol.Envelope) {
	target := h.clients[env.ClientID]
	if target == nil {
		return
	}
	if _, subscribed := target.subscriptions[sessionID]; !subscribed {
		return
	}
	env.Seq = seq
	target.send(env)
}

func (h *Hub) clientMayReceiveLocked(agent *agentEntry, clientID string) bool {
	if !agent.summary.RequirePairing {
		return true
	}
	_, ok := agent.paired[clientID]
	return ok
}

func (h *Hub) setPairedLocked(agent *agentEntry, clientID string, paired bool) {
	if clientID == "" {
		return
	}
	if paired {
		agent.paired[clientID] = struct{}{}
		return
	}
	delete(agent.paired, clientID)
}

const (
	pairLimit       = 10
	pairGlobalLimit = 30
	pairWindow      = time.Minute
	pairGlobalKey   = "*"
	pairPruneAt     = 1024
)

// allowPairLocked throttles pair.submit per client and globally so a guessing
// client cannot flood the agent's pairing verifier.
func (h *Hub) allowPairLocked(clientID string) bool {
	now := h.now()
	cutoff := now.Add(-pairWindow)
	if len(h.pairTimes) > pairPruneAt {
		for id, ts := range h.pairTimes {
			if len(ts) == 0 || !ts[len(ts)-1].After(cutoff) {
				delete(h.pairTimes, id)
			}
		}
	}
	clientTimes := pruneTimes(h.pairTimes[clientID], cutoff)
	globalTimes := pruneTimes(h.pairTimes[pairGlobalKey], cutoff)
	if len(clientTimes) >= pairLimit || len(globalTimes) >= pairGlobalLimit {
		h.pairTimes[clientID] = clientTimes
		h.pairTimes[pairGlobalKey] = globalTimes
		return false
	}
	h.pairTimes[clientID] = append(clientTimes, now)
	h.pairTimes[pairGlobalKey] = append(globalTimes, now)
	return true
}

func extractSessionID(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var obj struct {
		SessionID string `json:"sessionId"`
	}
	if err := json.Unmarshal(raw, &obj); err != nil {
		return ""
	}
	return obj.SessionID
}
