/**
 * Hands state from the old extension instance to the new one when pi replaces
 * the session (/new, /resume, /fork). Closure state does not survive the extension reload, so
 * the data travels through a process-wide store.
 */

export const HANDOFF_KEY = Symbol.for("pi-remote-control.session-handoff");
export const HANDOFF_TTL_MS = 60_000;

/** Why pi replaced the session; the relay passes it on so browsers can word the notice. */
export type ReplaceReason = "new" | "resume" | "fork";
export const REPLACE_REASONS: readonly ReplaceReason[] = ["new", "resume", "fork"];

export function isReplaceReason(value: unknown): value is ReplaceReason {
	return REPLACE_REASONS.includes(value as ReplaceReason);
}

export interface SessionHandoff {
	readonly previousSessionId: string;
	readonly reason: ReplaceReason;
	readonly trustedClients: string[];
	readonly expiresAt: number;
}

export function storeHandoff(
	store: object,
	data: { previousSessionId: string; reason: ReplaceReason; trustedClients: readonly string[] },
	now: number,
	ttlMs = HANDOFF_TTL_MS,
): void {
	const handoff: SessionHandoff = {
		previousSessionId: data.previousSessionId,
		reason: data.reason,
		trustedClients: [...data.trustedClients],
		expiresAt: now + ttlMs,
	};
	(store as Record<symbol, unknown>)[HANDOFF_KEY] = handoff;
}

/** Removes and returns the pending handoff, or undefined when absent, expired, or malformed. */
export function takeHandoff(store: object, now: number): SessionHandoff | undefined {
	const record = store as Record<symbol, unknown>;
	const value = record[HANDOFF_KEY];
	if (value === undefined) return undefined;
	delete record[HANDOFF_KEY];
	if (typeof value !== "object" || value === null) return undefined;
	const { previousSessionId, reason, trustedClients, expiresAt } = value as Partial<SessionHandoff>;
	if (typeof previousSessionId !== "string" || !previousSessionId) return undefined;
	if (!isReplaceReason(reason)) return undefined;
	if (typeof expiresAt !== "number" || expiresAt <= now) return undefined;
	if (!Array.isArray(trustedClients) || !trustedClients.every((id) => typeof id === "string")) return undefined;
	return { previousSessionId, reason, trustedClients: [...trustedClients], expiresAt };
}
