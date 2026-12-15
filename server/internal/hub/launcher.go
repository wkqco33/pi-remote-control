package hub

import (
	"encoding/json"
	"sort"
	"time"

	"github.com/wkqco33/pi-remote-control/server/internal/protocol"
)

const (
	// spawnLimit is the number of session.spawn requests one client may make per spawnWindow.
	spawnLimit  = 10
	spawnWindow = time.Minute
	// spawnGlobalLimit caps all clients together, since a client chooses its own id.
	spawnGlobalLimit = 30
	spawnGlobalKey   = "*"
	// spawnPruneAt bounds the rate-limit table; stale windows are dropped past it.
	spawnPruneAt = 1024
)

type launcherEntry struct {
	gen     uint64
	summary protocol.LauncherSummary
	send    SendFunc
	// close terminates the launcher connection; it must not block.
	close func()
}

// RegisterLauncher registers or replaces a launcher. A replaced launcher's close
// func is called outside the hub lock. Returns the generation token for UnregisterLauncher.
func (h *Hub) RegisterLauncher(hello protocol.LauncherHelloPayload, send SendFunc, closeFn func()) uint64 {
	h.mu.Lock()
	h.nextGen++
	gen := h.nextGen
	old := h.launchers[hello.LauncherID]
	roots := append([]string{}, hello.Roots...)
	h.launchers[hello.LauncherID] = &launcherEntry{
		gen:   gen,
		send:  send,
		close: closeFn,
		summary: protocol.LauncherSummary{
			LauncherID:  hello.LauncherID,
			Host:        hello.Host,
			Roots:       roots,
			Version:     hello.Version,
			ConnectedAt: h.now().UnixMilli(),
		},
	}
	h.broadcastLaunchersUpdateLocked()
	h.mu.Unlock()
	if old != nil && old.close != nil {
		old.close()
	}
	return gen
}

// UnregisterLauncher removes a launcher if its generation matches the active one.
func (h *Hub) UnregisterLauncher(launcherID string, gen uint64) {
	h.mu.Lock()
	defer h.mu.Unlock()
	l, ok := h.launchers[launcherID]
	if !ok || l.gen != gen {
		return
	}
	delete(h.launchers, launcherID)
	h.broadcastLaunchersUpdateLocked()
}

// LauncherCount returns the number of connected launchers.
func (h *Hub) LauncherCount() int {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return len(h.launchers)
}

// ListLaunchers returns a sorted snapshot of connected launchers.
func (h *Hub) ListLaunchers() []protocol.LauncherSummary {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return h.listLaunchersLocked()
}

func (h *Hub) listLaunchersLocked() []protocol.LauncherSummary {
	out := make([]protocol.LauncherSummary, 0, len(h.launchers))
	for _, l := range h.launchers {
		out = append(out, l.summary)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].ConnectedAt != out[j].ConnectedAt {
			return out[i].ConnectedAt < out[j].ConnectedAt
		}
		return out[i].LauncherID < out[j].LauncherID
	})
	return out
}

func (h *Hub) broadcastLaunchersUpdateLocked() {
	if len(h.clients) == 0 {
		return
	}
	env, err := protocol.NewEnvelope(protocol.TypeLaunchersUpdate, "", protocol.LaunchersUpdatePayload{
		Launchers: h.listLaunchersLocked(),
	})
	if err != nil {
		return
	}
	for _, c := range h.clients {
		c.send(env)
	}
}

// HandleSpawn forwards a client's session.spawn to the named launcher. Every
// refusal is answered to that client as spawn.result, never as error.
func (h *Hub) HandleSpawn(clientID string, env protocol.Envelope) {
	req, err := protocol.DecodePayload[protocol.SessionSpawnPayload](env.Payload)
	if err == nil {
		err = req.Validate()
	}
	if err != nil {
		// requestId may be unusable; echo it only when valid.
		id := req.RequestID
		if !protocol.ValidRequestID(id) {
			id = ""
		}
		h.sendSpawnResult(clientID, protocol.SpawnResultPayload{RequestID: id, OK: boolPtr(false), Code: "invalid_request", Message: "invalid session.spawn request"})
		return
	}
	fail := func(code, msg string) {
		h.sendSpawnResult(clientID, protocol.SpawnResultPayload{RequestID: req.RequestID, LauncherID: req.LauncherID, OK: boolPtr(false), Code: code, Message: msg})
	}

	// Forward what was validated, not the client's bytes: Go and JS disagree on
	// duplicate and differently-cased keys, so the launcher must see the same values.
	payload, err := json.Marshal(req)
	if err != nil {
		fail("invalid_request", "invalid session.spawn request")
		return
	}
	env.ClientID = clientID
	env.SessionID = ""
	env.Payload = payload

	h.mu.Lock()
	if !h.allowSpawnLocked(clientID, spawnLimit) || !h.allowSpawnLocked(spawnGlobalKey, spawnGlobalLimit) {
		h.mu.Unlock()
		fail("rate_limited", "too many spawn requests; try again later")
		return
	}
	l := h.launchers[req.LauncherID]
	if l == nil {
		h.mu.Unlock()
		fail("launcher_offline", "launcher is not connected")
		return
	}
	if env.TS == 0 {
		env.TS = h.now().UnixMilli()
	}
	// Send while holding the hub lock so a concurrent launcher replacement
	// cannot leave the spawn queued on a stale connection.
	sent := l.send(env)
	h.mu.Unlock()
	if !sent {
		fail("launcher_busy", "launcher is temporarily busy")
	}
}

// allowSpawnLocked records a spawn attempt in the client's rolling window.
func (h *Hub) allowSpawnLocked(clientID string, limit int) bool {
	now := h.now()
	cutoff := now.Add(-spawnWindow)
	if len(h.spawnTimes) > spawnPruneAt {
		for id, ts := range h.spawnTimes {
			if len(ts) == 0 || !ts[len(ts)-1].After(cutoff) {
				delete(h.spawnTimes, id)
			}
		}
	}
	keep := pruneTimes(h.spawnTimes[clientID], cutoff)
	if len(keep) >= limit {
		h.spawnTimes[clientID] = keep
		return false
	}
	h.spawnTimes[clientID] = append(keep, now)
	return true
}

func pruneTimes(times []time.Time, cutoff time.Time) []time.Time {
	keep := times[:0]
	for _, t := range times {
		if t.After(cutoff) {
			keep = append(keep, t)
		}
	}
	return keep
}

// HandleLauncherEvent processes an inbound envelope from an authenticated launcher.
// It returns false when the message type is not supported, so the caller can log it.
func (h *Hub) HandleLauncherEvent(launcherID string, env protocol.Envelope) bool {
	if env.Type != protocol.TypeSpawnResult {
		return false
	}
	res, err := protocol.DecodePayload[protocol.SpawnResultPayload](env.Payload)
	if err == nil {
		err = res.Validate()
	}
	if err != nil || env.ClientID == "" {
		return true
	}
	// The relay knows which launcher answered; never trust the self-reported id.
	res.LauncherID = launcherID
	h.sendSpawnResult(env.ClientID, res)
	return true
}

func (h *Hub) sendSpawnResult(clientID string, res protocol.SpawnResultPayload) {
	env, err := protocol.NewEnvelope(protocol.TypeSpawnResult, "", res)
	if err != nil {
		return
	}
	env.ClientID = clientID
	h.mu.RLock()
	defer h.mu.RUnlock()
	if c := h.clients[clientID]; c != nil {
		c.send(env)
	}
}

func boolPtr(b bool) *bool { return &b }
