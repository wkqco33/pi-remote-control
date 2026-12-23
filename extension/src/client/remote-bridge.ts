/**
 * Orchestrates pairing, prompt forwarding, streaming deltas, tool approval,
 * history snapshots, and work digests between pi and the Go relay server.
 */

import type { RemoteControlConfig } from "../config.js";
import type { CommandInfo } from "../core/commands.js";
import { formatError, type DiagnosticLogger } from "../core/logger.js";
import type {
	DeliverMode,
	HistoryItem,
	PromptImage,
	ServerInboundMessage,
	UiPromptKind,
	WireEnvelope,
} from "../core/protocol.js";
import { redactBashCommand, redactSecrets } from "../core/redact.js";
import type { ConnectionStatus, StatusSnapshot } from "../core/status.js";
import type { BuiltinHost } from "./command-handler.js";
import type { MaintenanceHost } from "./maintenance.js";
import { PromptRouter } from "./prompt-router.js";
import { ApprovalManager, type ApprovalOutcome } from "./remote-approvals.js";
import {
	UiPromptManager,
	type UiPromptOutcome,
	type UiPromptRequestOptions,
} from "./remote-prompts.js";
import { PairingManager } from "./remote-pairing.js";
import { StreamRedactor, type StreamDelta } from "./stream-redactor.js";

export type { ApprovalOutcome } from "./remote-approvals.js";
export type { UiPromptOutcome, UiPromptRequestOptions } from "./remote-prompts.js";

/** Mirrors pi's ctx.getContextUsage(); tokens and percent are null right after a compaction. */
export interface ContextUsageInfo {
	readonly tokens: number | null;
	readonly contextWindow: number;
	readonly percent: number | null;
}

export interface RemoteHost extends BuiltinHost, MaintenanceHost {
	readonly sessionId: string;
	readonly sessionName?: string;
	readonly host: string;
	readonly cwd: string;
	readonly branch?: string;
	/** Current model as "provider/id", matching the entries of listModels(). */
	readonly modelRef?: string;
	/** Context window usage of the live session; undefined when pi has no estimate yet. */
	readonly contextUsage?: ContextUsageInfo;
	listCommands(): CommandInfo[];
	sendPrompt(
		text: string,
		options?: { deliverAs?: DeliverMode; images?: readonly PromptImage[]; expandPromptTemplates?: boolean },
	): void;
	abort(): void;
	notify(text: string, level?: "info" | "warning" | "error"): void;
	onStateChanged?(status: ConnectionStatus, trustedClients: number): void;
	getHistory(): HistoryItem[];
	getDigest(): Promise<string>;
	/** Replaces the pi session, like the local /new. The connection drops afterwards. */
	newSession(): void;
	now(): number;
	random(): number;
}

export interface TransportSink {
	readonly currentStatus: ConnectionStatus;
	send(envelope: WireEnvelope): boolean;
}

/** Tokens arriving within this window share one frame, which keeps replays short. */
export const DELTA_FLUSH_MS = 50;

export class RemoteBridge {
	readonly config: RemoteControlConfig;
	private readonly host: RemoteHost;
	private readonly sink: TransportSink;
	private readonly pairing: PairingManager;
	private readonly approvals: ApprovalManager;
	private readonly uiPrompts: UiPromptManager;
	private autoApproveEnabled = false;
	private runningTool?: string;
	private readonly redactor = new StreamRedactor();
	private deltaTimer?: ReturnType<typeof setTimeout>;
	private readonly prompts: PromptRouter;
	private readonly logger?: DiagnosticLogger;
	private lastError?: string;

	constructor(options: {
		config: RemoteControlConfig;
		host: RemoteHost;
		sink: TransportSink;
		logger?: DiagnosticLogger;
		/** Browsers already paired in the session this one replaces. */
		initialTrustedClients?: readonly string[];
	}) {
		this.config = options.config;
		this.host = options.host;
		this.sink = options.sink;
		this.logger = options.logger;
		this.pairing = new PairingManager({
			config: this.config,
			sessionId: this.host.sessionId,
			now: () => this.host.now(),
			random: () => this.host.random(),
			notify: (text, level) => this.host.notify(text, level),
			send: (envelope) => this.send(envelope),
			onTrustedChanged: (count) => this.host.onStateChanged?.(this.sink.currentStatus, count),
			...(options.initialTrustedClients ? { initialTrustedClients: options.initialTrustedClients } : {}),
		});
		this.approvals = new ApprovalManager({
			sessionId: this.host.sessionId,
			timeoutMs: this.config.approvalTimeoutMs,
			now: () => this.host.now(),
			send: (envelope) => this.send(envelope),
			...(this.logger
				? { warn: (message: string, detail: string) => this.logger?.warn(message, detail) }
				: {}),
		});
		this.uiPrompts = new UiPromptManager({
			sessionId: this.host.sessionId,
			timeoutMs: this.config.uiPromptTimeoutMs,
			now: () => this.host.now(),
			send: (envelope) => this.send(envelope),
			...(this.logger
				? { warn: (message: string, detail: string) => this.logger?.warn(message, detail) }
				: {}),
		});
		this.prompts = new PromptRouter({
			config: this.config,
			host: this.host,
			send: (envelope) => this.send(envelope),
			onCommandSettled: () => this.emitSessionState(this.runningTool),
		});
	}

	get autoApprove(): boolean {
		return this.autoApproveEnabled;
	}

	/** Agent-side mode: stays effective while no browser is connected. */
	setAutoApprove(enabled: boolean, source: string): void {
		if (this.autoApproveEnabled === enabled) return;
		this.autoApproveEnabled = enabled;
		this.host.notify(`[remote] Auto-approve ${enabled ? "on" : "off"} (by ${source}).`, enabled ? "warning" : "info");
		if (enabled) {
			for (const requestId of this.approvals.pendingRequestIds()) {
				this.approvals.settle(requestId, { approved: true, reason: "auto" });
			}
		}
		this.emitSessionState(this.runningTool);
	}

	onConnectionStatus(status: ConnectionStatus, detail?: string): void {
		if ((status === "error" || status === "disconnected") && detail) {
			this.lastError = detail;
		} else if (status === "connected") {
			this.lastError = undefined;
		}
		if (status === "disconnected" || status === "error") {
			this.approvals.rejectAll();
			this.uiPrompts.cancelAll();
		}
		this.host.onStateChanged?.(status, this.pairing.trustedCount);
	}

	trustedClientIds(): string[] {
		return this.pairing.trustedClientIds();
	}

	stop(): void {
		this.flushDeltas(true);
		this.approvals.rejectAll();
		this.uiPrompts.cancelAll();
	}

	disconnectAll(): number {
		const revokedClients = this.pairing.revokeAll();
		this.approvals.rejectAll();
		this.uiPrompts.cancelAll();
		this.setAutoApprove(false, "local disconnect");
		this.host.onStateChanged?.(this.sink.currentStatus, 0);
		if (this.sink.currentStatus === "connected") {
			for (const clientId of revokedClients) {
				this.pairing.issueChallenge(clientId, "pairing_revoked");
			}
		}
		return revokedClients.length;
	}

	statusSnapshot(): StatusSnapshot {
		return {
			status: this.sink.currentStatus,
			serverUrl: this.config.serverUrl,
			sessionId: this.host.sessionId,
			trustedClients: this.pairing.trustedCount,
			pendingPairings: this.pairing.pendingCount,
			remoteToolPolicy: this.config.remoteToolPolicy,
			remoteToolApproval: this.config.remoteToolApproval,
			autoApprove: this.autoApproveEnabled,
			...(this.lastError ? { lastError: this.lastError } : {}),
		};
	}

	async handleServerMessage(msg: ServerInboundMessage): Promise<void> {
		try {
			await this.dispatchServerMessage(msg);
		} catch (error) {
			const detail = formatError(error);
			this.logger?.error(`failed to handle ${msg.type}`, detail);
			this.host.notify(`[remote] failed to handle ${msg.type}: ${detail}`, "error");
		}
	}

	private async dispatchServerMessage(msg: ServerInboundMessage): Promise<void> {
		switch (msg.type) {
			case "history.request": {
				const { clientId } = msg;
				const paired = this.pairing.isPaired(clientId);
				if (msg.pairStatusOnly && clientId) {
					this.send({
						type: "pair.status",
						sessionId: this.host.sessionId,
						clientId,
						ts: this.host.now(),
						payload: { paired },
					});
				} else {
					this.send({
						type: "history.snapshot",
						sessionId: this.host.sessionId,
						...(clientId ? { clientId } : {}),
						ts: this.host.now(),
						// Unpaired browsers only learn that pairing is required; no history leaves.
						payload: { items: paired ? this.host.getHistory() : [], ...(clientId ? { paired } : {}) },
					});
				}
				if (clientId && !paired) {
					this.pairing.issueChallenge(clientId, "pairing_required");
				} else {
					this.approvals.resendPending();
					this.uiPrompts.resendPending();
				}
				return;
			}
			case "pair.submit":
				this.pairing.submit(msg.clientId, msg.code);
				return;
			case "prompt.send":
				if (!this.pairing.ensureTrusted(msg.clientId)) return;
				await this.prompts.submit(msg.clientId, msg.text, msg.deliverAs, msg.images);
				return;
			case "commands.request":
				if (!this.pairing.ensureTrusted(msg.clientId)) return;
				this.prompts.sendCatalog(msg.clientId);
				return;
			case "turn.abort":
				if (!this.pairing.ensureTrusted(msg.clientId)) return;
				this.approvals.rejectAll();
				this.uiPrompts.cancelAll();
				this.host.abort();
				return;
			case "digest.request":
				if (!this.pairing.ensureTrusted(msg.clientId)) return;
				await this.emitDigest();
				return;
			case "approval.response":
				if (!this.pairing.ensureTrusted(msg.clientId)) return;
				this.approvals.settle(msg.requestId, { approved: msg.approved, reason: "user" });
				return;
			case "approval.mode":
				if (!this.pairing.ensureTrusted(msg.clientId)) return;
				this.setAutoApprove(msg.autoApprove, msg.clientId);
				return;
			case "ui.response":
				if (!this.pairing.ensureTrusted(msg.clientId)) return;
				this.uiPrompts.respond(msg.requestId, {
					...(msg.cancelled ? { cancelled: true } : {}),
					...(msg.confirmed === undefined ? {} : { confirmed: msg.confirmed }),
					...(msg.value === undefined ? {} : { value: msg.value }),
				});
				return;
			default:
				return;
		}
	}

	/** Re-emits session state, keeping the running tool, after a change made outside the bridge. */
	refreshState(): void {
		this.emitSessionState(this.runningTool);
	}

	emitSessionState(runningTool?: string): void {
		this.runningTool = runningTool;
		this.send({
			type: "session.state",
			sessionId: this.host.sessionId,
			ts: this.host.now(),
			payload: {
				state: this.host.isIdle() ? "idle" : "busy",
				autoApprove: this.autoApproveEnabled,
				...(this.host.sessionName ? { sessionName: this.host.sessionName } : {}),
				...(this.host.branch ? { branch: this.host.branch } : {}),
				...(this.host.model ? { model: this.host.model } : {}),
				...(this.host.modelRef ? { modelRef: this.host.modelRef } : {}),
				thinkingLevel: this.host.getThinkingLevel(),
				...(this.host.contextUsage ? { contextUsage: this.host.contextUsage } : {}),
				...(runningTool ? { runningTool } : {}),
			},
		});
	}

	emitStreamStart(): void {
		this.flushDeltas(true);
		this.send({
			type: "stream.start",
			sessionId: this.host.sessionId,
			ts: this.host.now(),
			payload: {},
		});
	}

	emitStreamDelta(kind: "text" | "thinking", delta: string): void {
		if (!delta) return;
		this.sendStreamDeltas(this.redactor.push(kind, delta));
		if (this.deltaTimer) return;
		this.deltaTimer = setTimeout(() => {
			this.deltaTimer = undefined;
			this.flushDeltas(false);
		}, DELTA_FLUSH_MS);
		if (typeof this.deltaTimer === "object" && "unref" in this.deltaTimer) this.deltaTimer.unref();
	}

	private flushDeltas(final: boolean): void {
		if (this.deltaTimer) {
			clearTimeout(this.deltaTimer);
			this.deltaTimer = undefined;
		}
		this.sendStreamDeltas(this.redactor.flush(final));
	}

	private sendStreamDeltas(events: readonly StreamDelta[]): void {
		for (const event of events) {
			const ok = this.sink.send({
				type: "stream.delta",
				sessionId: this.host.sessionId,
				ts: this.host.now(),
				payload: { kind: event.kind, delta: event.delta },
			});
			if (!ok) this.logger?.warn("dropped outbound frame", "stream.delta");
		}
	}

	/** Every other frame goes out after the buffered text so the order is preserved. */
	private send(envelope: WireEnvelope): boolean {
		this.flushDeltas(false);
		const ok = this.sink.send(envelope);
		if (!ok) {
			this.logger?.warn("dropped outbound frame", envelope.type);
		}
		return ok;
	}

	emitStreamEnd(text: string): void {
		this.flushDeltas(true);
		this.send({
			type: "stream.end",
			sessionId: this.host.sessionId,
			ts: this.host.now(),
			payload: { text: redactSecrets(text) },
		});
	}

	emitToolStart(toolCallId: string, toolName: string, args?: unknown): void {
		const command = redactBashCommand(toolName, args);
		this.send({
			type: "tool.start",
			sessionId: this.host.sessionId,
			ts: this.host.now(),
			payload: { toolCallId, toolName, ...(command === undefined ? {} : { command }) },
		});
	}

	emitToolEnd(toolCallId: string, toolName: string, isError: boolean, durationMs: number): void {
		this.send({
			type: "tool.end",
			sessionId: this.host.sessionId,
			ts: this.host.now(),
			payload: { toolCallId, toolName, isError, durationMs },
		});
	}

	async emitDigest(): Promise<void> {
		try {
			const markdown = await this.host.getDigest();
			this.send({
				type: "digest.snapshot",
				sessionId: this.host.sessionId,
				ts: this.host.now(),
				payload: { markdown: redactSecrets(markdown) },
			});
		} catch (error) {
			const detail = formatError(error);
			this.logger?.error("failed to build work digest", detail);
			this.host.notify(`[remote] failed to build digest: ${detail}`, "error");
		}
	}

	requestWebApproval(
		toolCallId: string,
		toolName: string,
		options: { args?: unknown; confirmInTerminal?: (signal: AbortSignal) => Promise<boolean> } = {},
	): Promise<ApprovalOutcome> {
		return this.approvals.request(toolCallId, toolName, { ...options, autoApprove: this.autoApproveEnabled });
	}

	requestUiPrompt(
		kind: UiPromptKind,
		title: string,
		options: UiPromptRequestOptions = {},
	): Promise<UiPromptOutcome> {
		return this.uiPrompts.request(kind, title, options);
	}
}
