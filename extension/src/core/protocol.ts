/**
 * Pure wire protocol types and envelope parser for pi-remote-control.
 * Mirrors `server/internal/protocol/types.go`.
 */

import { Buffer } from "node:buffer";

export const PROTOCOL_VERSION = 1;

// Bounds for bridged extension UI dialogs; outbound fields are clipped to these.
export const MAX_UI_TITLE_CHARS = 256;
export const MAX_UI_MESSAGE_CHARS = 2000;
export const MAX_UI_OPTIONS = 50;
export const MAX_UI_OPTION_CHARS = 256;
export const MAX_UI_PLACEHOLDER_CHARS = 256;
export const MAX_UI_PREFILL_CHARS = 8000;
export const MAX_UI_VALUE_CHARS = 64000;

export type AgentState = "idle" | "busy";
export type DeliverMode = "steer" | "followUp";

export interface PromptImage {
	readonly mediaType: string;
	readonly data: string;
}

export type HistoryToolStatus = "running" | "done" | "failed" | "interrupted";

export type HistoryItem =
	| { readonly role: "user" | "assistant" | "system"; readonly text: string; readonly ts?: number }
	| {
			readonly role: "tool";
			/** Tool name. */
			readonly text: string;
			readonly toolCallId: string;
			readonly status: HistoryToolStatus;
			readonly command?: string;
			readonly durationMs?: number;
			readonly ts?: number;
	  };

export interface WireEnvelope<T = unknown> {
	readonly type: string;
	readonly sessionId?: string;
	readonly seq?: number;
	readonly ts?: number;
	readonly clientId?: string;
	readonly payload?: T;
}

export interface PromptSendPayload {
	readonly sessionId?: string;
	readonly text: string;
	readonly deliverAs?: DeliverMode;
	readonly images?: readonly PromptImage[];
}

export interface PairSubmitPayload {
	readonly sessionId?: string;
	readonly code: string;
}

export interface ApprovalResponsePayload {
	readonly sessionId?: string;
	readonly requestId: string;
	readonly approved: boolean;
}

/** Extension UI dialogs bridged to the web by pi-remote-control. */
export type UiPromptKind = "confirm" | "select" | "input" | "editor";

export interface UiPromptRequestPayload {
	readonly requestId: string;
	readonly kind: UiPromptKind;
	readonly title: string;
	readonly message?: string;
	readonly options?: readonly string[];
	readonly placeholder?: string;
	readonly prefill?: string;
	readonly timeoutMs: number;
	readonly shared?: true;
}

export interface UiResponsePayload {
	readonly requestId: string;
	readonly cancelled?: boolean;
	readonly confirmed?: boolean;
	readonly value?: string;
}

export type UiPromptResolvedReason = "user" | "timeout" | "cancelled";

export interface UiPromptResolvedPayload {
	readonly requestId: string;
	readonly reason: UiPromptResolvedReason;
}

export interface HistoryRequestPayload {
	readonly clientId?: string;
	readonly pairStatusOnly?: boolean;
}

export type ServerInboundMessage =
	| ({ readonly type: "history.request" } & HistoryRequestPayload)
	| { readonly type: "pair.submit"; readonly clientId: string; readonly code: string }
	| {
			readonly type: "prompt.send";
			readonly clientId: string;
			readonly text: string;
			readonly deliverAs?: DeliverMode;
			readonly images?: readonly PromptImage[];
	  }
	| { readonly type: "turn.abort"; readonly clientId: string }
	| { readonly type: "approval.response"; readonly clientId: string; readonly requestId: string; readonly approved: boolean }
	| { readonly type: "approval.mode"; readonly clientId: string; readonly autoApprove: boolean }
	| {
			readonly type: "ui.response";
			readonly clientId: string;
			readonly requestId: string;
			readonly cancelled?: boolean;
			readonly confirmed?: boolean;
			readonly value?: string;
	  }
	| { readonly type: "digest.request"; readonly clientId: string }
	| { readonly type: "commands.request"; readonly clientId: string }
	| { readonly type: "ping" }
	| { readonly type: "pong" }
	| { readonly type: "error"; readonly code: string; readonly message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseServerEnvelope(raw: string): ServerInboundMessage | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!isRecord(parsed) || typeof parsed.type !== "string") return null;

	const clientId = typeof parsed.clientId === "string" ? parsed.clientId : "";
	const payload = isRecord(parsed.payload) ? parsed.payload : {};

	switch (parsed.type) {
		case "ping":
			return { type: "ping" };
		case "pong":
			return { type: "pong" };
		case "history.request": {
			const reqClient = typeof payload.clientId === "string" ? payload.clientId : clientId || undefined;
			return {
				type: "history.request",
				...(reqClient ? { clientId: reqClient } : {}),
				...(payload.pairStatusOnly === true ? { pairStatusOnly: true } : {}),
			};
		}
		case "pair.submit":
			if (!clientId || typeof payload.code !== "string") return null;
			return { type: "pair.submit", clientId, code: payload.code };
		case "prompt.send": {
			if (!clientId || typeof payload.text !== "string") return null;
			const deliverAs =
				payload.deliverAs === "steer" || payload.deliverAs === "followUp" ? payload.deliverAs : undefined;
			const images = parseImages(payload.images);
			return {
				type: "prompt.send",
				clientId,
				text: payload.text,
				...(deliverAs === undefined ? {} : { deliverAs }),
				...(images === undefined ? {} : { images }),
			};
		}
		case "turn.abort":
			return clientId ? { type: "turn.abort", clientId } : null;
		case "approval.response":
			if (!clientId || typeof payload.requestId !== "string" || typeof payload.approved !== "boolean") return null;
			return { type: "approval.response", clientId, requestId: payload.requestId, approved: payload.approved };
		case "approval.mode":
			if (!clientId || typeof payload.autoApprove !== "boolean") return null;
			return { type: "approval.mode", clientId, autoApprove: payload.autoApprove };
		case "ui.response": {
			if (!clientId || typeof payload.requestId !== "string" || !payload.requestId) return null;
			const cancelled = payload.cancelled === true;
			const confirmed = typeof payload.confirmed === "boolean" ? payload.confirmed : undefined;
			const value =
				typeof payload.value === "string" ? payload.value.slice(0, MAX_UI_VALUE_CHARS) : undefined;
			return {
				type: "ui.response",
				clientId,
				requestId: payload.requestId,
				...(cancelled ? { cancelled: true } : {}),
				...(confirmed === undefined ? {} : { confirmed }),
				...(value === undefined ? {} : { value }),
			};
		}
		case "commands.request":
			return clientId ? { type: "commands.request", clientId } : null;
		case "digest.request":
			return clientId ? { type: "digest.request", clientId } : null;
		case "error":
			return {
				type: "error",
				code: typeof payload.code === "string" ? payload.code : "unknown",
				message: typeof payload.message === "string" ? payload.message : "unknown error",
			};
		default:
			return null;
	}
}

function parseImages(raw: unknown): PromptImage[] | undefined {
	if (!Array.isArray(raw) || raw.length === 0) return undefined;
	const out: PromptImage[] = [];
	for (const item of raw) {
		if (!isRecord(item)) continue;
		if (typeof item.mediaType === "string" && typeof item.data === "string" && item.data.length > 0) {
			out.push({ mediaType: item.mediaType, data: item.data });
		}
	}
	return out.length > 0 ? out : undefined;
}

// --- Launcher protocol (`/ws/launcher`) ---

export const LAUNCHER_HELLO = "launcher.hello";
export const SESSION_SPAWN = "session.spawn";
export const SPAWN_RESULT = "spawn.result";

export type SpawnErrorCode = "invalid_request" | "invalid_cwd" | "outside_roots" | "limit_reached" | "spawn_failed" | "exited_early";

export interface LauncherHelloPayload {
	readonly launcherId: string;
	readonly host: string;
	readonly roots: readonly string[];
	readonly version: string;
	readonly protocolVersion: number;
	readonly serverToken: string;
}

export interface SpawnResultPayload {
	readonly requestId: string;
	readonly launcherId: string;
	readonly ok: boolean;
	readonly code?: SpawnErrorCode;
	readonly message?: string;
	readonly pid?: number;
}

export type LauncherInboundMessage =
	| { readonly type: "ping" }
	| { readonly type: "error"; readonly code: string; readonly message: string }
	| {
			readonly type: "session.spawn";
			readonly clientId: string;
			readonly requestId: string;
			readonly launcherId: string;
			readonly cwd: string;
	  }
	/** A spawn request that is malformed but can still be answered. */
	| { readonly type: "spawn.invalid"; readonly clientId: string; readonly requestId: string };

export const MAX_REQUEST_ID_CHARS = 64;
export const MAX_SPAWN_CWD_BYTES = 1024;
const REQUEST_ID_RE = new RegExp(`^[A-Za-z0-9._:-]{1,${MAX_REQUEST_ID_CHARS}}$`);

export function isValidSpawnCwd(cwd: string): boolean {
	return cwd.length > 0 && Buffer.byteLength(cwd, "utf8") <= MAX_SPAWN_CWD_BYTES && !cwd.includes("\0");
}

export function parseLauncherEnvelope(raw: string): LauncherInboundMessage | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!isRecord(parsed) || typeof parsed.type !== "string") return null;
	const payload = isRecord(parsed.payload) ? parsed.payload : {};

	switch (parsed.type) {
		case "ping":
			return { type: "ping" };
		case "error":
			return {
				type: "error",
				code: typeof payload.code === "string" ? payload.code : "unknown",
				message: typeof payload.message === "string" ? payload.message : "unknown error",
			};
		case SESSION_SPAWN: {
			const clientId = typeof parsed.clientId === "string" ? parsed.clientId : "";
			const requestId = typeof payload.requestId === "string" ? payload.requestId : "";
			// Without a client and a usable request id there is nobody to answer.
			if (!clientId || !REQUEST_ID_RE.test(requestId)) return null;
			const { launcherId, cwd } = payload;
			if (
				typeof launcherId !== "string" ||
				!launcherId ||
				typeof cwd !== "string" ||
				!isValidSpawnCwd(cwd)
			) {
				return { type: "spawn.invalid", clientId, requestId };
			}
			return { type: "session.spawn", clientId, requestId, launcherId, cwd };
		}
		default:
			return null;
	}
}
