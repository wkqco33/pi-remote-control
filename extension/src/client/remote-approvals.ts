/**
 * Pending web/terminal tool approvals and their timeouts. Owns the approval
 * request ids, redaction of command previews, and settling outcomes.
 */

import type { ApprovalReason } from "../core/tool-policy.js";
import type { WireEnvelope } from "../core/protocol.js";
import { redactBashCommand } from "../core/redact.js";

export interface ApprovalOutcome {
	readonly approved: boolean;
	readonly reason: ApprovalReason;
}

interface ApprovalDetails {
	readonly toolCallId: string;
	readonly toolName: string;
	readonly command?: string;
	readonly shared?: true;
}

interface PendingApproval {
	readonly details: ApprovalDetails;
	readonly terminal?: AbortController;
	readonly expiresAt: number;
	readonly resolve: (outcome: ApprovalOutcome) => void;
	readonly timer: ReturnType<typeof setTimeout>;
}

export interface ApprovalManagerOptions {
	readonly sessionId: string;
	readonly timeoutMs: number;
	readonly now: () => number;
	readonly send: (envelope: WireEnvelope) => boolean;
	readonly warn?: (message: string, detail: string) => void;
}

export class ApprovalManager {
	private readonly options: ApprovalManagerOptions;
	private readonly pending = new Map<string, PendingApproval>();
	private counter = 0;

	constructor(options: ApprovalManagerOptions) {
		this.options = options;
	}

	pendingRequestIds(): string[] {
		return [...this.pending.keys()];
	}

	request(
		toolCallId: string,
		toolName: string,
		options: { args?: unknown; confirmInTerminal?: (signal: AbortSignal) => Promise<boolean>; autoApprove?: boolean } = {},
	): Promise<ApprovalOutcome> {
		const requestId = `apr_${this.options.now()}_${++this.counter}`;
		if (options.autoApprove) {
			const outcome: ApprovalOutcome = { approved: true, reason: "auto" };
			this.emitResolved(requestId, outcome);
			return Promise.resolve(outcome);
		}
		const timeoutMs = this.options.timeoutMs;
		const command = redactBashCommand(toolName, options.args);
		const terminal = options.confirmInTerminal && new AbortController();
		const details: ApprovalDetails = {
			toolCallId,
			toolName,
			...(command === undefined ? {} : { command }),
			...(terminal ? { shared: true } : {}),
		};
		return new Promise<ApprovalOutcome>((resolve) => {
			const timer = setTimeout(() => {
				this.settle(requestId, { approved: false, reason: "timeout" });
			}, timeoutMs);
			if (typeof timer === "object" && "unref" in timer) timer.unref();
			this.pending.set(requestId, {
				details,
				terminal,
				expiresAt: this.options.now() + timeoutMs,
				resolve,
				timer,
			});
			if (!this.sendRequest(requestId, details, timeoutMs)) {
				this.settle(requestId, { approved: false, reason: "cancelled" });
				return;
			}
			const confirm = options.confirmInTerminal;
			if (terminal && confirm) {
				void Promise.resolve().then(async () => {
					if (terminal.signal.aborted) return;
					const approved = await confirm(terminal.signal);
					this.settle(requestId, { approved, reason: "user" });
				}).catch((error: unknown) => {
					this.options.warn?.("terminal approval dialog failed", error instanceof Error ? error.message : String(error));
				});
			}
		});
	}

	settle(requestId: string, outcome: ApprovalOutcome): void {
		const entry = this.pending.get(requestId);
		if (!entry) return;
		clearTimeout(entry.timer);
		this.pending.delete(requestId);
		entry.terminal?.abort();
		this.emitResolved(requestId, outcome);
		entry.resolve(outcome);
	}

	rejectAll(): void {
		for (const requestId of [...this.pending.keys()]) {
			this.settle(requestId, { approved: false, reason: "cancelled" });
		}
	}

	/** A browser that reloaded has no replay cursor, so repeat what is still waiting. */
	resendPending(): void {
		for (const [requestId, entry] of this.pending) {
			const remainingMs = entry.expiresAt - this.options.now();
			if (remainingMs > 0) this.sendRequest(requestId, entry.details, remainingMs);
		}
	}

	private sendRequest(requestId: string, details: ApprovalDetails, timeoutMs: number): boolean {
		return this.options.send({
			type: "approval.request",
			sessionId: this.options.sessionId,
			ts: this.options.now(),
			payload: { requestId, ...details, timeoutMs },
		});
	}

	private emitResolved(requestId: string, outcome: ApprovalOutcome): void {
		this.options.send({
			type: "approval.resolved",
			sessionId: this.options.sessionId,
			ts: this.options.now(),
			payload: { requestId, ...outcome },
		});
	}
}
