/**
 * Starts `pi --mode rpc` children on request. The command line is fixed; the only request-controlled
 * input is the working directory, which `validateCwd` pins inside the configured roots.
 */

import { spawn as nodeSpawn } from "node:child_process";
import type { EventEmitter } from "node:events";
import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, mkdirSync, openSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SpawnErrorCode } from "../core/protocol.js";
import type { LauncherConfig } from "./config.js";
import { silentLogger, type LauncherLogger } from "./log.js";
import { validateCwd } from "./paths.js";

export const PI_ARGS = ["--mode", "rpc"] as const;

export interface ChildLike extends EventEmitter {
	readonly pid?: number | undefined;
	readonly stdin: { on(event: "error", listener: (error: Error) => void): unknown } | null;
	kill(signal?: NodeJS.Signals): boolean;
}

export interface SpawnOptionsFixed {
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly stdio: readonly ["pipe", "ignore", number | "ignore"];
	readonly shell: false;
}

export type SpawnFn = (command: string, args: readonly string[], options: SpawnOptionsFixed) => ChildLike;

export type SpawnOutcome =
	| { readonly ok: true; readonly pid: number }
	| { readonly ok: false; readonly code: SpawnErrorCode; readonly message: string };

export interface SpawnerOptions {
	readonly config: Pick<LauncherConfig, "roots" | "piCommand" | "autoPair" | "maxSessions">;
	readonly spawn?: SpawnFn;
	readonly env?: NodeJS.ProcessEnv;
	readonly homeDir?: string;
	readonly logDir?: string;
	readonly logger?: LauncherLogger;
	readonly earlyExitMs?: number;
	readonly shutdownGraceMs?: number;
}

export interface Spawner {
	start(cwd: string): Promise<SpawnOutcome>;
	shutdown(): Promise<void>;
	readonly liveCount: number;
}

const defaultSpawn: SpawnFn = (command, args, options) =>
	nodeSpawn(command, [...args], { cwd: options.cwd, env: options.env, stdio: [...options.stdio], shell: false });

const fail = (code: SpawnErrorCode, message: string): SpawnOutcome => ({ ok: false, code, message });

/** Opens a fresh 0600 log file in a 0700 directory; returns null (stderr discarded) if that is impossible. */
function openChildLog(logDir: string, logger: LauncherLogger): { fd: number; name: string } | null {
	try {
		mkdirSync(logDir, { recursive: true, mode: 0o700 });
		chmodSync(logDir, 0o700);
		const stamp = new Date().toISOString().replace(/[:.]/g, "-");
		const name = `${stamp}-${randomBytes(3).toString("hex")}.log`;
		return { fd: openSync(join(logDir, name), "wx", 0o600), name };
	} catch (error) {
		logger.warn("child log unavailable", { code: (error as NodeJS.ErrnoException).code });
		return null;
	}
}

export function createSpawner(opts: SpawnerOptions): Spawner {
	const { config } = opts;
	const spawnFn = opts.spawn ?? defaultSpawn;
	const logger = opts.logger ?? silentLogger;
	const homeDir = opts.homeDir ?? homedir();
	const logDir = opts.logDir ?? join(homeDir, ".pi", "agent", "remote-launcher", "logs");
	const earlyExitMs = opts.earlyExitMs ?? 1_500;
	const graceMs = opts.shutdownGraceMs ?? 3_000;
	const children = new Set<ChildLike>();
	const emptyWaiters: (() => void)[] = [];
	let inFlight = false;
	let closing = false;

	function childEnv(): NodeJS.ProcessEnv {
		const env: NodeJS.ProcessEnv = { ...(opts.env ?? process.env) };
		if (config.autoPair) env.PI_REMOTE_LAUNCHED = "1";
		else delete env.PI_REMOTE_LAUNCHED;
		return env;
	}

	function forget(child: ChildLike): void {
		children.delete(child);
		if (children.size === 0) for (const wake of emptyWaiters.splice(0)) wake();
	}

	function launch(cwd: string): Promise<SpawnOutcome> {
		return new Promise((resolve) => {
			let settled = false;
			let spawned = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const settle = (outcome: SpawnOutcome) => {
				if (settled) return;
				settled = true;
				if (timer !== undefined) clearTimeout(timer);
				resolve(outcome);
			};

			const log = openChildLog(logDir, logger);
			let child: ChildLike;
			try {
				child = spawnFn(config.piCommand, PI_ARGS, {
					cwd,
					env: childEnv(),
					// stdin stays open and unused: pi's RPC mode exits when it closes.
					stdio: ["pipe", "ignore", log?.fd ?? "ignore"],
					shell: false,
				});
			} catch (error) {
				logger.error("spawn threw", { code: (error as NodeJS.ErrnoException).code });
				settle(fail("spawn_failed", "failed to start pi"));
				return;
			} finally {
				// The child holds its own copy of the descriptor.
				if (log) closeSync(log.fd);
			}

			children.add(child);
			child.stdin?.on("error", () => {});
			child.on("error", (error: NodeJS.ErrnoException) => {
				logger.warn("child error", { pid: child.pid, code: error.code });
				if (spawned) return;
				forget(child);
				settle(fail("spawn_failed", `failed to start "${config.piCommand}" (${error.code ?? "error"})`));
			});
			child.on("spawn", () => {
				spawned = true;
				logger.info("child started", { pid: child.pid, cwd, log: log?.name });
				timer = setTimeout(() => settle({ ok: true, pid: child.pid ?? 0 }), earlyExitMs);
			});
			child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
				forget(child);
				logger.info("child exited", { pid: child.pid, code: code ?? undefined, signal: signal ?? undefined });
				const how = code !== null ? `code ${code}` : `signal ${signal ?? "unknown"}`;
				settle(fail("exited_early", `pi exited immediately (${how})${log ? `; see log ${log.name}` : ""}`));
			});
		});
	}

	return {
		get liveCount() {
			return children.size;
		},

		async start(rawCwd) {
			if (closing) return fail("spawn_failed", "launcher is shutting down");
			if (inFlight) return fail("limit_reached", "another spawn is in progress");
			if (children.size >= config.maxSessions) return fail("limit_reached", `at most ${config.maxSessions} sessions at once`);
			inFlight = true;
			try {
				const checked = await validateCwd(rawCwd, config.roots, homeDir);
				if (!checked.ok) return fail(checked.code, checked.message);
				if (closing) return fail("spawn_failed", "launcher is shutting down");
				return await launch(checked.path);
			} finally {
				inFlight = false;
			}
		},

		async shutdown() {
			closing = true;
			if (children.size === 0) return;
			const drained = new Promise<void>((resolve) => emptyWaiters.push(resolve));
			for (const child of children) child.kill("SIGTERM");
			let timer: ReturnType<typeof setTimeout> | undefined;
			await Promise.race([drained, new Promise<void>((resolve) => (timer = setTimeout(resolve, graceMs)))]);
			if (timer !== undefined) clearTimeout(timer);
			for (const child of children) child.kill("SIGKILL");
		},
	};
}
