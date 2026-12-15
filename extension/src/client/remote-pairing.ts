/**
 * Pairing trust state: challenges, per-client lockout/backoff, the session-wide
 * failure budget, and the trusted client set. Codes stay local to the terminal.
 */

import type { RemoteControlConfig } from "../config.js";
import { createChallenge, formatChallengeCode, verifyChallenge, type PendingChallenge } from "../core/pairing.js";
import type { WireEnvelope } from "../core/protocol.js";

const PAIR_BASE_COOLDOWN_MS = 30_000;
const PAIR_MAX_COOLDOWN_MS = 5 * 60_000;
const PAIR_GLOBAL_MAX_FAILURES = 30;
const PAIR_GLOBAL_WINDOW_MS = 10 * 60_000;
const PAIR_MAX_PENDING_CHALLENGES = 30;
const PAIR_LOCK_RETENTION_MS = PAIR_GLOBAL_WINDOW_MS;

interface LockoutState {
	readonly count: number;
	readonly lastAt: number;
}

export interface PairingManagerOptions {
	readonly config: RemoteControlConfig;
	readonly sessionId: string;
	readonly now: () => number;
	readonly random: () => number;
	readonly notify: (text: string, level?: "info" | "warning" | "error") => void;
	readonly send: (envelope: WireEnvelope) => boolean;
	readonly onTrustedChanged?: (count: number) => void;
	readonly initialTrustedClients?: readonly string[];
}

export class PairingManager {
	private readonly options: PairingManagerOptions;
	private readonly trustedClients = new Set<string>();
	private readonly pendingChallenges = new Map<string, PendingChallenge>();
	private readonly blockedUntil = new Map<string, number>();
	private readonly lockouts = new Map<string, LockoutState>();
	private readonly failureTimes: number[] = [];

	constructor(options: PairingManagerOptions) {
		this.options = options;
		for (const id of options.initialTrustedClients ?? []) this.trustedClients.add(id);
	}

	get trustedCount(): number {
		return this.trustedClients.size;
	}

	get pendingCount(): number {
		return this.pendingChallenges.size;
	}

	trustedClientIds(): string[] {
		return [...this.trustedClients];
	}

	isPaired(clientId: string | undefined): boolean {
		if (!this.options.config.requirePairing) return true;
		return clientId !== undefined && this.trustedClients.has(clientId);
	}

	ensureTrusted(clientId: string): boolean {
		if (this.isPaired(clientId)) return true;
		this.issueChallenge(clientId, "pairing_required");
		return false;
	}

	/** Clears every trusted client and returns the revoked ids so the caller can reissue codes. */
	revokeAll(): string[] {
		const revoked = [...this.trustedClients];
		this.trustedClients.clear();
		this.pendingChallenges.clear();
		for (const clientId of revoked) {
			this.blockedUntil.delete(clientId);
			this.lockouts.delete(clientId);
		}
		return revoked;
	}

	issueChallenge(clientId: string, reason: string): void {
		const now = this.options.now();
		if (this.globalBlocked(now) || (this.blockedUntil.get(clientId) ?? 0) > now) {
			this.sendResult(clientId, { ok: false, clientId, error: "locked" });
			return;
		}
		let challenge = this.pendingChallenges.get(clientId);
		if (challenge && now > challenge.expiresAt) {
			this.pendingChallenges.delete(clientId);
			this.blockClient(clientId, now);
			this.pruneExpired(now, clientId);
			this.sendResult(clientId, { ok: false, clientId, error: "expired" });
			return;
		}
		this.pruneExpired(now, clientId);
		if (!challenge) {
			if (this.pendingChallenges.size >= PAIR_MAX_PENDING_CHALLENGES) {
				this.sendResult(clientId, { ok: false, clientId, error: "locked" });
				return;
			}
			challenge = createChallenge({
				digits: this.options.config.pairingDigits,
				ttlMs: this.options.config.pairingTtlMs,
				maxAttempts: this.options.config.pairingMaxAttempts,
				now,
				random: () => this.options.random(),
			});
			this.pendingChallenges.set(clientId, challenge);
			// Security invariant: code is shown ONLY in the local pi terminal.
			this.options.notify(
				`[remote] Pairing code for ${clientId}: ${formatChallengeCode(challenge.code)}`,
				"info",
			);
		}
		this.options.send({
			type: "pair.required",
			sessionId: this.options.sessionId,
			clientId,
			ts: now,
			payload: {
				challengeId: challenge.challengeId,
				digits: challenge.code.length,
				expiresAt: challenge.expiresAt,
				reason,
			},
		});
	}

	submit(clientId: string, code: string): void {
		if (!this.options.config.requirePairing || this.trustedClients.has(clientId)) {
			this.sendResult(clientId, { ok: true, clientId });
			return;
		}
		const now = this.options.now();
		if (this.globalBlocked(now) || (this.blockedUntil.get(clientId) ?? 0) > now) {
			this.sendResult(clientId, { ok: false, clientId, error: "locked" });
			return;
		}
		const challenge = this.pendingChallenges.get(clientId);
		if (!challenge) {
			this.issueChallenge(clientId, "no_active_challenge");
			return;
		}
		this.pruneExpired(now, clientId);
		const result = verifyChallenge(challenge, code, now);
		if (result.ok) {
			this.pendingChallenges.delete(clientId);
			this.blockedUntil.delete(clientId);
			this.lockouts.delete(clientId);
			this.trustedClients.add(clientId);
			this.options.notify(`[remote] Paired client ${clientId}.`, "info");
			this.options.onTrustedChanged?.(this.trustedClients.size);
			this.sendResult(clientId, { ok: true, clientId });
			return;
		}
		this.recordFailure(now);
		if (result.reason === "mismatch" && result.next) {
			this.pendingChallenges.set(clientId, result.next);
		} else {
			this.pendingChallenges.delete(clientId);
			if (result.reason === "locked") {
				this.blockClient(clientId, now, challenge.expiresAt);
			} else {
				this.blockClient(clientId, now);
			}
		}
		this.sendResult(clientId, { ok: false, clientId, error: result.reason });
	}

	private globalBlocked(now: number): boolean {
		const cutoff = now - PAIR_GLOBAL_WINDOW_MS;
		while (this.failureTimes.length > 0 && (this.failureTimes[0] ?? 0) < cutoff) {
			this.failureTimes.shift();
		}
		return this.failureTimes.length >= PAIR_GLOBAL_MAX_FAILURES;
	}

	private recordFailure(now: number): void {
		this.failureTimes.push(now);
	}

	// Drops expired challenges and lock state so random client ids cannot grow the maps forever.
	private pruneExpired(now: number, keepClientId = ""): void {
		for (const [id, challenge] of this.pendingChallenges) {
			if (id !== keepClientId && challenge.expiresAt < now) {
				this.pendingChallenges.delete(id);
			}
		}
		for (const [id, until] of this.blockedUntil) {
			if (until <= now) this.blockedUntil.delete(id);
		}
		const cutoff = now - PAIR_LOCK_RETENTION_MS;
		for (const [id, lockout] of this.lockouts) {
			if (id !== keepClientId && !this.blockedUntil.has(id) && lockout.lastAt < cutoff) {
				this.lockouts.delete(id);
			}
		}
	}

	private blockClient(clientId: string, now: number, notBefore = 0): void {
		const count = (this.lockouts.get(clientId)?.count ?? 0) + 1;
		this.lockouts.set(clientId, { count, lastAt: now });
		const cooldown = Math.min(PAIR_MAX_COOLDOWN_MS, PAIR_BASE_COOLDOWN_MS * 2 ** Math.max(0, count - 1));
		this.blockedUntil.set(clientId, Math.max(notBefore, now + cooldown));
	}

	private sendResult(clientId: string, payload: { ok: boolean; clientId: string; error?: string }): void {
		this.options.send({
			type: "pair.result",
			sessionId: this.options.sessionId,
			clientId,
			ts: this.options.now(),
			payload,
		});
	}
}
