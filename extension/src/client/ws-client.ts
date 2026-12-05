/**
 * Outbound WebSocket client for pi-remote-control.
 * Uses Node 22+ built-in WebSocket (zero runtime npm dependencies).
 */

import { formatError, type DiagnosticLogger } from "../core/logger.js";
import { PROTOCOL_VERSION, parseServerEnvelope, type AgentState, type ServerInboundMessage, type WireEnvelope } from "../core/protocol.js";
import type { ConnectionStatus } from "../core/status.js";

export interface WebSocketLike {
	readonly readyState: number;
	send(data: string): void;
	close(code?: number, reason?: string): void;
	addEventListener(type: "open", listener: () => void): void;
	addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
	addEventListener(type: "close", listener: (event?: { code?: number; reason?: string }) => void): void;
	addEventListener(type: "error", listener: (event: unknown) => void): void;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

export interface AgentHelloInfo {
	readonly serverToken: string;
	readonly sessionId: string;
	readonly sessionName?: string;
	readonly host: string;
	readonly cwd: string;
	readonly branch?: string;
	readonly model?: string;
	readonly modelRef?: string;
	readonly thinkingLevel?: string;
	readonly state: AgentState;
	readonly requirePairing: boolean;
	readonly autoApprove?: boolean;
	readonly extensionVersion?: string;
	/** Set after /new, /resume or /fork so the relay can tell browsers to follow the replacement. */
	readonly previousSessionId?: string;
	readonly replaceReason?: "new" | "resume" | "fork";
}

export interface WsClientOptions {
	readonly serverUrl: string;
	readonly reconnectBaseMs: number;
	readonly reconnectMaxMs: number;
	readonly getHello: () => AgentHelloInfo;
	readonly onMessage: (msg: ServerInboundMessage) => void;
	readonly onStatusChange?: (status: ConnectionStatus, detail?: string) => void;
	readonly createWebSocket?: WebSocketFactory;
	readonly logger?: DiagnosticLogger;
}

const WS_OPEN = 1;

export class WsClient {
	private readonly opts: WsClientOptions;
	private readonly createWS: WebSocketFactory;
	private ws: WebSocketLike | null = null;
	private stopped = true;
	private attempt = 0;
	private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	private status: ConnectionStatus = "disconnected";

	constructor(opts: WsClientOptions) {
		this.opts = opts;
		this.createWS =
			opts.createWebSocket ??
			((url: string) => {
				const GlobalWS = (globalThis as unknown as { WebSocket?: new (u: string) => WebSocketLike }).WebSocket;
				if (!GlobalWS) {
					throw new Error("Global WebSocket is unavailable; Node >= 22 is required.");
				}
				return new GlobalWS(url);
			});
	}

	get currentStatus(): ConnectionStatus {
		return this.status;
	}

	start(): void {
		if (!this.stopped) return;
		this.stopped = false;
		this.attempt = 0;
		this.connect();
	}

	stop(): void {
		this.stopped = true;
		if (this.reconnectTimer !== null) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
		if (this.ws !== null) {
			const sock = this.ws;
			this.ws = null;
			try {
				sock.close(1000, "session shutdown");
			} catch {
				// Ignore close errors during shutdown.
			}
		}
		this.setStatus("disconnected");
	}

	send(envelope: WireEnvelope): boolean {
		if (this.ws === null || this.ws.readyState !== WS_OPEN) {
			this.opts.logger?.debug("websocket send skipped: socket not open", envelope.type);
			return false;
		}
		try {
			this.ws.send(JSON.stringify(envelope));
			return true;
		} catch (error) {
			this.opts.logger?.warn("websocket send failed", `${envelope.type}: ${formatError(error)}`);
			return false;
		}
	}

	private setStatus(status: ConnectionStatus, detail?: string): void {
		this.status = status;
		this.opts.onStatusChange?.(status, detail);
	}

	private connect(): void {
		if (this.stopped) return;
		this.setStatus("connecting");

		let sock: WebSocketLike;
		try {
			sock = this.createWS(this.opts.serverUrl);
		} catch (error) {
			const msg = formatError(error);
			this.opts.logger?.error("failed to create websocket", msg);
			this.setStatus("error", msg);
			this.scheduleReconnect();
			return;
		}
		this.ws = sock;

		sock.addEventListener("open", () => {
			if (this.ws !== sock || this.stopped) return;
			this.attempt = 0;
			this.opts.logger?.info("websocket connected", this.opts.serverUrl);
			const hello = this.opts.getHello();
			this.send({
				type: "agent.hello",
				sessionId: hello.sessionId,
				ts: Date.now(),
				payload: {
					...hello,
					protocolVersion: PROTOCOL_VERSION,
				},
			});
			this.setStatus("connected");
		});

		sock.addEventListener("message", (event) => {
			if (this.ws !== sock || this.stopped) return;
			const raw = typeof event.data === "string" ? event.data : String(event.data ?? "");
			const parsed = parseServerEnvelope(raw);
			if (!parsed) {
				this.opts.logger?.warn("ignored malformed server message", raw.slice(0, 120));
				return;
			}
			if (parsed.type === "ping") {
				this.send({ type: "pong", sessionId: this.opts.getHello().sessionId, ts: Date.now() });
				return;
			}
			if (parsed.type === "error") {
				this.opts.logger?.warn("relay error frame", `${parsed.code}: ${parsed.message}`);
				this.setStatus("error", parsed.message);
			}
			this.opts.onMessage(parsed);
		});

		sock.addEventListener("close", (event) => {
			if (this.ws !== sock) return;
			this.ws = null;
			const code = typeof event?.code === "number" ? event.code : undefined;
			const reason = typeof event?.reason === "string" && event.reason ? event.reason : undefined;
			const detail = code !== undefined ? `code=${code}${reason ? ` reason=${reason}` : ""}` : undefined;
			if (this.stopped) {
				this.opts.logger?.info("websocket closed", detail);
				this.setStatus("disconnected");
				return;
			}
			this.opts.logger?.warn("websocket disconnected unexpectedly", detail);
			this.setStatus("disconnected", detail);
			this.scheduleReconnect();
		});

		sock.addEventListener("error", (event) => {
			if (this.ws !== sock || this.stopped) return;
			const detail = extractWSErrorDetail(event);
			this.opts.logger?.error("websocket error", detail);
			this.setStatus("error", detail);
		});
	}

	private scheduleReconnect(): void {
		if (this.stopped || this.reconnectTimer !== null) return;
		const exp = Math.min(this.opts.reconnectMaxMs, this.opts.reconnectBaseMs * 2 ** this.attempt);
		this.attempt += 1;
		this.opts.logger?.debug("scheduling websocket reconnect", `attempt=${this.attempt} delayMs=${exp}`);
		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = null;
			this.connect();
		}, exp);
		if (typeof this.reconnectTimer === "object" && "unref" in this.reconnectTimer) {
			this.reconnectTimer.unref();
		}
	}
}

function extractWSErrorDetail(event: unknown): string {
	if (event && typeof event === "object") {
		const rec = event as { message?: unknown; error?: unknown };
		if (rec.error instanceof Error && rec.error.message) return rec.error.message;
		if (typeof rec.message === "string" && rec.message) return rec.message;
	}
	return "websocket connection error";
}
