/**
 * Launcher configuration: parsing, validation and token resolution.
 * Secrets are never stored in the config file; only the env var name (`tokenEnv`) or a token file path.
 */

import { readFile } from "node:fs/promises";
import { homedir, hostname as osHostname } from "node:os";
import { isAbsolute, join, parse, resolve } from "node:path";
import { expandHomePath } from "../config.js";
import { loadTokenFile } from "../token-file.js";

export interface LauncherConfig {
	readonly serverUrl: string;
	readonly tokenEnv: string;
	readonly tokenFile?: string;
	readonly launcherId: string;
	readonly roots: readonly string[];
	readonly piCommand: string;
	readonly autoPair: boolean;
	readonly maxSessions: number;
	readonly reconnectBaseMs: number;
	readonly reconnectMaxMs: number;
}

export type LauncherConfigResult =
	| { readonly ok: true; readonly config: LauncherConfig; readonly warnings: readonly string[] }
	| { readonly ok: false; readonly error: string };

export interface ConfigContext {
	readonly homeDir: string;
	readonly hostname: string;
}

export const DEFAULT_SERVER_URL = "ws://127.0.0.1:8787/ws/launcher";
export const DEFAULT_TOKEN_ENV = "PI_REMOTE_SERVER_TOKEN";
export const MAX_ROOTS = 16;
export const MAX_ROOT_CHARS = 512;
const MAX_ID_CHARS = 128;

/** Maps any string onto the launcher/session id charset (alnum `._:-`, 1-128 chars). */
export function sanitizeLauncherId(raw: string): string {
	const cleaned = raw.trim().replace(/[^A-Za-z0-9._:-]/g, "-").slice(0, MAX_ID_CHARS);
	return cleaned || "launcher";
}

function intInRange(value: unknown, min: number, max: number): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : undefined;
}

export function parseLauncherConfig(raw: unknown, ctx: ConfigContext): LauncherConfigResult {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		return { ok: false, error: "config must be a JSON object" };
	}
	const obj = raw as Record<string, unknown>;
	const warnings: string[] = [];

	if ("token" in obj || "serverToken" in obj) {
		warnings.push("raw token keys are ignored; use tokenEnv to name an environment variable");
	}

	let serverUrl = DEFAULT_SERVER_URL;
	if (typeof obj.serverUrl === "string" && obj.serverUrl.trim()) {
		serverUrl = obj.serverUrl.trim();
		let protocol = "";
		try {
			protocol = new URL(serverUrl).protocol;
		} catch {
			// Reported below.
		}
		if (protocol !== "ws:" && protocol !== "wss:") {
			return { ok: false, error: "serverUrl must be a ws:// or wss:// URL" };
		}
	}

	let tokenEnv = DEFAULT_TOKEN_ENV;
	if (obj.tokenEnv !== undefined) {
		if (typeof obj.tokenEnv === "string" && /^[A-Z0-9_]+$/i.test(obj.tokenEnv.trim())) tokenEnv = obj.tokenEnv.trim();
		else warnings.push(`invalid tokenEnv ignored; using ${DEFAULT_TOKEN_ENV}`);
	}
	const tokenFile =
		typeof obj.tokenFile === "string" && obj.tokenFile.trim() ? expandHomePath(obj.tokenFile, ctx.homeDir) : undefined;

	const launcherId = sanitizeLauncherId(typeof obj.launcherId === "string" && obj.launcherId.trim() ? obj.launcherId : ctx.hostname);

	if (!Array.isArray(obj.roots) || obj.roots.length === 0) {
		return { ok: false, error: "roots must be a non-empty array of absolute directory paths" };
	}
	if (obj.roots.length > MAX_ROOTS) return { ok: false, error: `roots may have at most ${MAX_ROOTS} entries` };
	const roots: string[] = [];
	for (const entry of obj.roots) {
		if (typeof entry !== "string" || !entry.trim() || entry.includes("\0")) {
			return { ok: false, error: "roots entries must be non-empty strings" };
		}
		const expanded = expandHomePath(entry, ctx.homeDir);
		if (!isAbsolute(expanded)) return { ok: false, error: `root must be an absolute path: ${entry.trim()}` };
		const normalized = resolve(expanded);
		if (normalized.length > MAX_ROOT_CHARS) return { ok: false, error: "root path is too long" };
		if (parse(normalized).root === normalized) warnings.push("root is the filesystem root; every directory is allowed");
		if (!roots.includes(normalized)) roots.push(normalized);
	}

	const piCommand = typeof obj.piCommand === "string" && obj.piCommand.trim() ? obj.piCommand.trim() : "pi";
	if (piCommand.includes("\0")) return { ok: false, error: "piCommand must not contain NUL" };
	// The child starts inside the folder the web user chose, so a relative path
	// would resolve there and let that folder pick the binary.
	if ((piCommand.includes("/") || piCommand.includes("\\")) && !isAbsolute(piCommand)) {
		return { ok: false, error: "piCommand must be a bare command name or an absolute path" };
	}

	if (obj.autoPair !== undefined && typeof obj.autoPair !== "boolean") warnings.push("autoPair must be a boolean; using false");
	const autoPair = obj.autoPair === true;

	let maxSessions = 8;
	if (obj.maxSessions !== undefined) {
		const value = intInRange(obj.maxSessions, 1, 64);
		if (value === undefined) warnings.push("maxSessions must be an integer 1-64; using 8");
		else maxSessions = value;
	}

	let reconnectBaseMs = 1_000;
	if (obj.reconnectBaseMs !== undefined) {
		const value = intInRange(obj.reconnectBaseMs, 100, 60_000);
		if (value === undefined) warnings.push("reconnectBaseMs must be an integer 100-60000; using 1000");
		else reconnectBaseMs = value;
	}
	let reconnectMaxMs = Math.max(30_000, reconnectBaseMs);
	if (obj.reconnectMaxMs !== undefined) {
		const value = intInRange(obj.reconnectMaxMs, reconnectBaseMs, 600_000);
		if (value === undefined) warnings.push(`reconnectMaxMs must be an integer ${reconnectBaseMs}-600000; using ${reconnectMaxMs}`);
		else reconnectMaxMs = value;
	}

	return {
		ok: true,
		warnings,
		config: {
			serverUrl,
			tokenEnv,
			...(tokenFile ? { tokenFile } : {}),
			launcherId,
			roots,
			piCommand,
			autoPair,
			maxSessions,
			reconnectBaseMs,
			reconnectMaxMs,
		},
	};
}

export function launcherConfigPath(env: Record<string, string | undefined>, homeDir: string): string {
	return env.PI_REMOTE_LAUNCHER_CONFIG?.trim() || join(homeDir, ".pi", "agent", "remote-launcher.json");
}

export async function loadLauncherConfig(
	env: Record<string, string | undefined> = process.env,
	homeDir: string = homedir(),
): Promise<LauncherConfigResult & { readonly path: string }> {
	const path = launcherConfigPath(env, homeDir);
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		return { ok: false, path, error: code === "ENOENT" ? "config file not found" : `cannot read config file (${code ?? "error"})` };
	}
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch {
		return { ok: false, path, error: "config file is not valid JSON" };
	}
	return { ...parseLauncherConfig(json, { homeDir, hostname: osHostname() }), path };
}

/** The token comes from the named env var first, then from `tokenFile`. Returns "" when neither has one. */
export async function resolveLauncherToken(
	config: Pick<LauncherConfig, "tokenEnv" | "tokenFile">,
	env: Record<string, string | undefined> = process.env,
	warnings?: string[],
): Promise<string> {
	const fromEnv = env[config.tokenEnv]?.trim();
	if (fromEnv) return fromEnv;
	if (!config.tokenFile) return "";
	return loadTokenFile(config.tokenFile, { ...(warnings ? { warnings } : {}) });
}
