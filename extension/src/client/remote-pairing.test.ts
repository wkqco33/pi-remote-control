import { describe, expect, it } from "vitest";
import { DEFAULT_REMOTE_CONFIG } from "../config.js";
import type { WireEnvelope } from "../core/protocol.js";
import { PairingManager } from "./remote-pairing.js";

function makeManager() {
	const sent: WireEnvelope[] = [];
	const notices: string[] = [];
	let now = 1000;
	const manager = new PairingManager({
		config: { ...DEFAULT_REMOTE_CONFIG, requirePairing: true },
		sessionId: "sess-1",
		now: () => now,
		random: () => 0.1,
		notify: (text) => notices.push(text),
		send: (envelope) => {
			sent.push(envelope);
			return true;
		},
	});
	const internals = manager as unknown as {
		blockedUntil: Map<string, number>;
		lockouts: Map<string, unknown>;
	};
	return { manager, sent, notices, internals, advance: (ms: number) => { now += ms; } };
}

describe("PairingManager", () => {
	it("caps session-wide pending challenges for new client ids", () => {
		const { manager, sent, notices } = makeManager();
		for (let i = 0; i < 100; i++) {
			manager.issueChallenge(`web-${i}`, "pairing_required");
		}
		expect(manager.pendingCount).toBe(30);
		expect(notices).toHaveLength(30);
		expect(sent.filter((event) => event.type === "pair.required")).toHaveLength(30);
		expect(sent.at(-1)).toMatchObject({
			type: "pair.result",
			payload: { ok: false, clientId: "web-99", error: "locked" },
		});
	});

	it("prunes expired challenges and expired lock state", () => {
		const { manager, notices, internals, advance } = makeManager();
		const ttl = DEFAULT_REMOTE_CONFIG.pairingTtlMs;
		for (let i = 0; i < 30; i++) {
			manager.issueChallenge(`web-${i}`, "pairing_required");
		}
		expect(manager.pendingCount).toBe(30);

		advance(ttl + 1);
		manager.issueChallenge("web-new", "pairing_required");
		expect(manager.pendingCount).toBe(1);
		expect(notices).toHaveLength(31);

		manager.issueChallenge("web-lock", "pairing_required");
		advance(ttl + 1);
		manager.issueChallenge("web-lock", "pairing_required");
		expect(manager.pendingCount).toBe(0);
		expect(internals.blockedUntil.has("web-lock")).toBe(true);
		expect(internals.lockouts.has("web-lock")).toBe(true);

		// Past the cooldown and lock retention window both lock maps are cleaned.
		advance(11 * 60_000);
		manager.issueChallenge("web-fresh", "pairing_required");
		expect(internals.blockedUntil.has("web-lock")).toBe(false);
		expect(internals.lockouts.has("web-lock")).toBe(false);
		expect(manager.pendingCount).toBe(1);
	});
});
