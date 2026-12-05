/** WebSocket session with the relay's `/ws/launcher` endpoint: hello, spawn requests, reconnect. */

import type { WebSocketFactory, WebSocketLike } from "../client/ws-client.js";
import {
	LAUNCHER_HELLO,
	PROTOCOL_VERSION,
	SPAWN_RESULT,
	parseLauncherEnvelope,
	type LauncherHelloPayload,
	type SpawnResultPayload,
	type WireEnvelope,
} from "../core/protocol.js";
import type { LauncherConfig } from "./config.js";
import { silentLogger, type LauncherLogger } from "./log.js";
import type { SpawnOutcome } from "./spawner.js";

export interface LauncherClientOptions {
	readonly config: Pick<LauncherConfig, "serverUrl" | "launcherId" | "roots" | "reconnectBaseMs" | "reconnectMaxMs">;
	/** Sent only in the hello frame; never logged. */
	readonly token: string;
	readonly host: string;
	readonly version: string;
	readonly onSpawn: (cwd: string) => Promise<SpawnOutcome>;
	/** Another launcher with the same id took over; reconnecting would only fight it. */
	readonly onReplaced?: () => void;
	readonly createWebSocket?: WebSocketFactory;
	readonly logger?: LauncherLogger;
}

const WS_OPEN = 1;

function defaultFactory(url: string): WebSocketLike {
	const GlobalWS = (globalThis as unknown as { WebSocket?: new (u: string) => WebSocketLike }).WebSocket;
	if (!GlobalWS) throw new Error("Global WebSocket is unavailable; Node >= 22 is required.");
	return new GlobalWS(url);
}

export class LauncherClient {
	private readonly opts: LauncherClientOptions;
	private readonly logger: LauncherLogger;
	private ws: WebSocketLike | null = null;
	private stopped = true;
	private attempt = 0;
	private timer: ReturnType<typeof setTimeout> | null = null;

	constructor(opts: LauncherClientOptions) {
		this.opts = opts;
		this.logger = opts.logger ?? silentLogger;
	}

	start(): void {
		if (!this.stopped) return;
		this.stopped = false;
		this.attempt = 0;
		this.connect();
	}

	stop(): void {
		this.stopped = true;
		if (this.timer !== null) clearTimeout(this.timer);
		this.timer = null;
		const sock = this.ws;
		this.ws = null;
		try {
			sock?.close(1000, "launcher shutdown");
		} catch {
			// Closing during shutdown is best effort.
		}
	}

	private send(envelope: WireEnvelope): boolean {
		if (this.ws === null || this.ws.readyState !== WS_OPEN) return false;
		try {
			this.ws.send(JSON.stringify(envelope));
			return true;
		} catch {
			return false;
		}
	}

	private sendResult(clientId: string, result: SpawnResultPayload): void {
		if (!this.send({ type: SPAWN_RESULT, clientId, ts: Date.now(), payload: result })) {
			this.logger.warn("spawn result dropped: socket not open", { requestId: result.requestId });
		}
	}

	private async handleSpawn(clientId: string, requestId: string, launcherId: string, cwd: string): Promise<void> {
		const own = this.opts.config.launcherId;
		if (launcherId !== own) {
			this.sendResult(clientId, { requestId, launcherId: own, ok: false, code: "invalid_request", message: "wrong launcher" });
			return;
		}
		const outcome = await this.opts.onSpawn(cwd);
		this.logger.info("spawn handled", { requestId, ok: outcome.ok, code: outcome.ok ? undefined : outcome.code });
		this.sendResult(
			clientId,
			outcome.ok
				? { requestId, launcherId: own, ok: true, pid: outcome.pid }
				: { requestId, launcherId: own, ok: false, code: outcome.code, message: outcome.message },
		);
	}

	private connect(): void {
		if (this.stopped) return;
		let sock: WebSocketLike;
		try {
			sock = (this.opts.createWebSocket ?? defaultFactory)(this.opts.config.serverUrl);
		} catch (error) {
			this.logger.error("failed to create websocket", { error: error instanceof Error ? error.message : String(error) });
			this.scheduleReconnect();
			return;
		}
		this.ws = sock;

		sock.addEventListener("open", () => {
			if (this.ws !== sock || this.stopped) return;
			this.attempt = 0;
			const { config, host, version, token } = this.opts;
			const hello: LauncherHelloPayload = {
				launcherId: config.launcherId,
				host,
				roots: config.roots,
				version,
				protocolVersion: PROTOCOL_VERSION,
				serverToken: token,
			};
			this.send({ type: LAUNCHER_HELLO, ts: Date.now(), payload: hello });
			this.logger.info("connected", { url: config.serverUrl, launcherId: config.launcherId });
		});

		sock.addEventListener("message", (event) => {
			if (this.ws !== sock || this.stopped) return;
			const msg = parseLauncherEnvelope(typeof event.data === "string" ? event.data : String(event.data ?? ""));
			if (!msg) return;
			switch (msg.type) {
				case "ping":
					this.send({ type: "pong", ts: Date.now() });
					break;
				case "error":
					this.logger.warn("relay error frame", { code: msg.code, message: msg.message });
					break;
				case "spawn.invalid":
					this.sendResult(msg.clientId, {
						requestId: msg.requestId,
						launcherId: this.opts.config.launcherId,
						ok: false,
						code: "invalid_request",
						message: "malformed spawn request",
					});
					break;
				case "session.spawn":
					void this.handleSpawn(msg.clientId, msg.requestId, msg.launcherId, msg.cwd).catch((error: unknown) => {
						this.logger.error("spawn handler failed", { error: error instanceof Error ? error.message : String(error) });
						this.sendResult(msg.clientId, {
							requestId: msg.requestId,
							launcherId: this.opts.config.launcherId,
							ok: false,
							code: "spawn_failed",
							message: "internal error",
						});
					});
					break;
			}
		});

		sock.addEventListener("close", (event) => {
			if (this.ws !== sock) return;
			this.ws = null;
			const code = typeof event?.code === "number" ? event.code : undefined;
			const reason = typeof event?.reason === "string" ? event.reason : undefined;
			if (this.stopped) return;
			this.logger.warn("disconnected", { code, reason: reason || undefined });
			if (code === 1008 && reason === "replaced") {
				this.stop();
				this.opts.onReplaced?.();
				return;
			}
			this.scheduleReconnect();
		});

		sock.addEventListener("error", () => {
			if (this.ws === sock && !this.stopped) this.logger.warn("websocket error");
		});
	}

	private scheduleReconnect(): void {
		if (this.stopped || this.timer !== null) return;
		const { reconnectBaseMs, reconnectMaxMs } = this.opts.config;
		const delay = Math.min(reconnectMaxMs, reconnectBaseMs * 2 ** this.attempt);
		this.attempt += 1;
		this.logger.info("reconnect scheduled", { attempt: this.attempt, delayMs: delay });
		this.timer = setTimeout(() => {
			this.timer = null;
			this.connect();
		}, delay);
	}
}
