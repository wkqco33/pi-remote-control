/**
 * Extension UI dialogs (confirm/select/input/editor) bridged to web clients.
 * Owns pending request ids, bounded/redacted payloads, timeout defaults, and
 * the race between a terminal dialog and the browser.
 */

import {
	MAX_UI_MESSAGE_CHARS,
	MAX_UI_OPTIONS,
	MAX_UI_OPTION_CHARS,
	MAX_UI_PLACEHOLDER_CHARS,
	MAX_UI_PREFILL_CHARS,
	MAX_UI_TITLE_CHARS,
	type UiPromptKind,
	type UiPromptRequestPayload,
	type UiPromptResolvedReason,
	type WireEnvelope,
} from "../core/protocol.js";
import { redactSecrets } from "../core/redact.js";

export interface UiPromptAnswer {
	readonly confirmed?: boolean;
	readonly value?: string;
	readonly cancelled?: boolean;
}

export interface UiPromptOutcome {
	readonly answered: boolean;
	readonly cancelled: boolean;
	readonly confirmed?: boolean;
	readonly value?: string;
	readonly reason: UiPromptResolvedReason;
}

export interface UiPromptDetails {
	readonly message?: string;
	readonly options?: readonly string[];
	readonly placeholder?: string;
	readonly prefill?: string;
}

export interface UiPromptRequestOptions {
	readonly details?: UiPromptDetails;
	/** Caller-supplied pi dialog timeout; capped by the configured UI prompt timeout. */
	readonly timeoutMs?: number;
	/** pi dialog AbortSignal; aborting settles the prompt with the safe default. */
	readonly signal?: AbortSignal;
	/** The same dialog shown in a local terminal; first answer wins. */
	readonly terminal?: (signal: AbortSignal) => Promise<UiPromptAnswer>;
}

export interface UiPromptManagerOptions {
	readonly sessionId: string;
	readonly timeoutMs: number;
	readonly now: () => number;
	readonly send: (envelope: WireEnvelope) => boolean;
	readonly warn?: (message: string, detail: string) => void;
}

interface PendingPrompt {
	readonly details: UiPromptRequestPayload;
	readonly terminal?: AbortController;
	readonly signal?: AbortSignal;
	readonly onAbort?: () => void;
	readonly expiresAt: number;
	readonly resolve: (outcome: UiPromptOutcome) => void;
	readonly timer: ReturnType<typeof setTimeout>;
}

function clip(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, max)}…`;
}

function safeText(value: unknown, max: number): string | undefined {
	if (typeof value !== "string" || !value) return undefined;
	return clip(redactSecrets(value), max);
}

function buildDetails(
	requestId: string,
	kind: UiPromptKind,
	title: string,
	details: UiPromptDetails | undefined,
	timeoutMs: number,
	shared: boolean,
): UiPromptRequestPayload {
	const options = details?.options
		?.filter((option): option is string => typeof option === "string")
		.slice(0, MAX_UI_OPTIONS)
		.map((option) => safeText(option, MAX_UI_OPTION_CHARS) ?? "");
	const message = safeText(details?.message, MAX_UI_MESSAGE_CHARS);
	const placeholder = safeText(details?.placeholder, MAX_UI_PLACEHOLDER_CHARS);
	const prefill = safeText(details?.prefill, MAX_UI_PREFILL_CHARS);
	return {
		requestId,
		kind,
		title: safeText(title, MAX_UI_TITLE_CHARS) ?? "",
		...(message === undefined ? {} : { message }),
		...(options === undefined ? {} : { options }),
		...(placeholder === undefined ? {} : { placeholder }),
		...(prefill === undefined ? {} : { prefill }),
		timeoutMs,
		...(shared ? { shared: true as const } : {}),
	};
}

export class UiPromptManager {
	private readonly options: UiPromptManagerOptions;
	private readonly pending = new Map<string, PendingPrompt>();
	private counter = 0;

	constructor(options: UiPromptManagerOptions) {
		this.options = options;
	}

	pendingRequestIds(): string[] {
		return [...this.pending.keys()];
	}

	request(kind: UiPromptKind, title: string, request: UiPromptRequestOptions = {}): Promise<UiPromptOutcome> {
		if (request.signal?.aborted) {
			return Promise.resolve({ answered: false, cancelled: true, reason: "cancelled" });
		}
		const requestId = `uip_${this.options.now()}_${++this.counter}`;
		const requested = request.timeoutMs && request.timeoutMs > 0 ? request.timeoutMs : this.options.timeoutMs;
		const timeoutMs = Math.max(1_000, Math.min(requested, this.options.timeoutMs));
		const terminal = request.terminal ? new AbortController() : undefined;
		const details = buildDetails(requestId, kind, title, request.details, timeoutMs, terminal !== undefined);

		return new Promise<UiPromptOutcome>((resolve) => {
			const timer = setTimeout(() => {
				this.settle(requestId, { answered: false, cancelled: true, reason: "timeout" });
			}, timeoutMs);
			if (typeof timer === "object" && "unref" in timer) timer.unref();
			const onAbort = () =>
				this.settle(requestId, { answered: false, cancelled: true, reason: "cancelled" });
			this.pending.set(requestId, {
				details,
				...(terminal ? { terminal } : {}),
				...(request.signal ? { signal: request.signal, onAbort } : {}),
				expiresAt: this.options.now() + timeoutMs,
				resolve,
				timer,
			});
			if (request.signal) request.signal.addEventListener("abort", onAbort, { once: true });
			if (!this.sendRequest(details, timeoutMs)) {
				// A local terminal dialog can still complete the request while the relay is down.
				if (!terminal) {
					this.settle(requestId, { answered: false, cancelled: true, reason: "cancelled" });
					return;
				}
			}
			if (terminal && request.terminal) {
				const confirm = request.terminal;
				void Promise.resolve()
					.then(async () => {
						if (terminal.signal.aborted) return;
						const answer = await confirm(terminal.signal);
						if (answer.cancelled) {
							this.settle(requestId, { answered: false, cancelled: true, reason: "user" });
							return;
						}
						this.settle(requestId, {
							answered: true,
							cancelled: false,
							...(answer.confirmed === undefined ? {} : { confirmed: answer.confirmed }),
							...(answer.value === undefined ? {} : { value: answer.value }),
							reason: "user",
						});
					})
					.catch((error: unknown) => {
						this.options.warn?.(
							"terminal UI dialog failed",
							error instanceof Error ? error.message : String(error),
						);
						this.settle(requestId, { answered: false, cancelled: true, reason: "cancelled" });
					});
			}
		});
	}

	respond(requestId: string, response: Omit<UiPromptAnswer, "cancelled"> & { cancelled?: boolean }): void {
		if (!this.pending.has(requestId)) return;
		if (response.cancelled) {
			this.settle(requestId, { answered: false, cancelled: true, reason: "user" });
			return;
		}
		this.settle(requestId, {
			answered: true,
			cancelled: false,
			...(response.confirmed === undefined ? {} : { confirmed: response.confirmed }),
			...(response.value === undefined ? {} : { value: response.value }),
			reason: "user",
		});
	}

	/** Settles every pending dialog with the safe default (false / undefined). */
	cancelAll(): void {
		for (const requestId of [...this.pending.keys()]) {
			this.settle(requestId, { answered: false, cancelled: true, reason: "cancelled" });
		}
	}

	/** A browser that reloaded has no replay cursor, so repeat what is still waiting. */
	resendPending(): void {
		for (const entry of this.pending.values()) {
			const remainingMs = entry.expiresAt - this.options.now();
			if (remainingMs > 0) this.sendRequest({ ...entry.details, timeoutMs: remainingMs }, remainingMs);
		}
	}

	private settle(requestId: string, outcome: UiPromptOutcome): void {
		const entry = this.pending.get(requestId);
		if (!entry) return;
		clearTimeout(entry.timer);
		this.pending.delete(requestId);
		entry.signal?.removeEventListener("abort", entry.onAbort ?? (() => {}));
		entry.terminal?.abort();
		this.options.send({
			type: "ui.resolved",
			sessionId: this.options.sessionId,
			ts: this.options.now(),
			payload: { requestId, reason: outcome.reason },
		});
		entry.resolve(outcome);
	}

	private sendRequest(details: UiPromptRequestPayload, timeoutMs: number): boolean {
		return this.options.send({
			type: "ui.request",
			sessionId: this.options.sessionId,
			ts: this.options.now(),
			payload: { ...details, timeoutMs },
		});
	}
}
