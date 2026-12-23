/**
 * Configuration loader and validator for pi-remote-control extension.
 * Secrets are never stored in config files — only env var names (`tokenEnv`).
 */

import type { RemoteToolApproval, RemoteToolPolicy } from "./core/tool-policy.js";

export type RemoteUiPrompt = "off" | "web" | "both";

export interface RemoteControlConfig {
	readonly serverUrl: string;
	readonly tokenEnv: string;
	readonly tokenFile?: string;
	readonly requirePairing: boolean;
	readonly pairingTtlMs: number;
	readonly pairingDigits: number;
	readonly pairingMaxAttempts: number;
	readonly remoteToolPolicy: RemoteToolPolicy;
	readonly remoteToolApproval: RemoteToolApproval;
	readonly approvalTimeoutMs: number;
	/** Which extension UI dialogs (confirm/select/input/editor) are bridged to the web. */
	readonly remoteUiPrompt: RemoteUiPrompt;
	readonly uiPromptTimeoutMs: number;
	/** Which extensions `/update` may update. Any value but "off" also allows `/reload`. */
	readonly remoteUpdate: "off" | "self" | "all";
	readonly maxImageBytes: number;
	readonly maxImages: number;
	readonly reconnectBaseMs: number;
	readonly reconnectMaxMs: number;
}

/** Per-image decoded bytes. 4 images at 1.5 MiB stay under the relay's 10 MiB default. */
export const DEFAULT_MAX_IMAGE_BYTES = 1.5 * 1024 * 1024;
export const DEFAULT_MAX_IMAGES = 4;

export const DEFAULT_REMOTE_CONFIG: RemoteControlConfig = {
	serverUrl: "ws://127.0.0.1:8787/ws/agent",
	tokenEnv: "PI_REMOTE_SERVER_TOKEN",
	requirePairing: false,
	pairingTtlMs: 5 * 60 * 1000,
	pairingDigits: 6,
	pairingMaxAttempts: 3,
	remoteToolPolicy: "unrestricted",
	remoteToolApproval: "off",
	approvalTimeoutMs: 60_000,
	remoteUiPrompt: "both",
	uiPromptTimeoutMs: 300_000,
	remoteUpdate: "off",
	maxImageBytes: DEFAULT_MAX_IMAGE_BYTES,
	maxImages: DEFAULT_MAX_IMAGES,
	reconnectBaseMs: 1_000,
	reconnectMaxMs: 30_000,
};

export interface ParsedConfigResult {
	readonly config: Partial<RemoteControlConfig>;
	readonly warnings: readonly string[];
}

export function parseRemoteConfig(raw: unknown): ParsedConfigResult {
	const warnings: string[] = [];
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		return { config: {}, warnings: ["config must be a JSON object"] };
	}
	const obj = raw as Record<string, unknown>;
	const out: Record<string, unknown> = {};

	if ("token" in obj || "serverToken" in obj) {
		warnings.push("raw token keys are ignored; use tokenEnv to name an environment variable");
	}
	if (typeof obj.serverUrl === "string" && obj.serverUrl.trim()) {
		out.serverUrl = obj.serverUrl.trim();
	}
	if (typeof obj.tokenEnv === "string" && /^[A-Z0-9_]+$/i.test(obj.tokenEnv.trim())) {
		out.tokenEnv = obj.tokenEnv.trim();
	}
	if (typeof obj.tokenFile === "string" && obj.tokenFile.trim()) {
		out.tokenFile = obj.tokenFile.trim();
	}
	if (typeof obj.requirePairing === "boolean") {
		out.requirePairing = obj.requirePairing;
	}
	if (obj.remoteToolPolicy === "unrestricted" || obj.remoteToolPolicy === "read-only" || obj.remoteToolPolicy === "no-tools") {
		out.remoteToolPolicy = obj.remoteToolPolicy;
	}
	if (
		obj.remoteToolApproval === "off" || obj.remoteToolApproval === "local" ||
		obj.remoteToolApproval === "web" || obj.remoteToolApproval === "both"
	) {
		out.remoteToolApproval = obj.remoteToolApproval;
	}
	if (obj.remoteUpdate === "off" || obj.remoteUpdate === "self" || obj.remoteUpdate === "all") {
		out.remoteUpdate = obj.remoteUpdate;
	}
	if (obj.remoteUiPrompt === "off" || obj.remoteUiPrompt === "web" || obj.remoteUiPrompt === "both") {
		out.remoteUiPrompt = obj.remoteUiPrompt;
	}
	if (typeof obj.uiPromptTimeoutMs === "number" && obj.uiPromptTimeoutMs >= 5_000 && obj.uiPromptTimeoutMs <= 3_600_000) {
		out.uiPromptTimeoutMs = obj.uiPromptTimeoutMs;
	}
	if (typeof obj.approvalTimeoutMs === "number" && obj.approvalTimeoutMs >= 5_000 && obj.approvalTimeoutMs <= 300_000) {
		out.approvalTimeoutMs = obj.approvalTimeoutMs;
	}
	if (typeof obj.pairingTtlMs === "number" && obj.pairingTtlMs >= 10_000 && obj.pairingTtlMs <= 3_600_000) {
		out.pairingTtlMs = obj.pairingTtlMs;
	}

	return { config: out as Partial<RemoteControlConfig>, warnings };
}

export function resolveRemoteConfig(
	overrides: Partial<RemoteControlConfig>,
	env: Record<string, string | undefined> = process.env,
): RemoteControlConfig {
	const envUrl = env.PI_REMOTE_SERVER_URL?.trim();
	const envTokenFile = env.PI_REMOTE_SERVER_TOKEN_FILE?.trim();
	return {
		...DEFAULT_REMOTE_CONFIG,
		...overrides,
		...(envUrl ? { serverUrl: envUrl } : {}),
		...(envTokenFile ? { tokenFile: envTokenFile } : {}),
		// Sessions started by pi-remote-launcher were already authorized by whoever configured it.
		...(env.PI_REMOTE_LAUNCHED === "1" ? { requirePairing: false } : {}),
	};
}

const POLICY_STRICTNESS: Record<RemoteToolPolicy, number> = { unrestricted: 0, "read-only": 1, "no-tools": 2 };
const APPROVAL_STRICTNESS: Record<RemoteToolApproval, number> = { off: 0, both: 1, web: 2, local: 3 };
// Higher means less exposure to remote answers: a project may tighten but never force web-only prompts.
const UI_PROMPT_STRICTNESS: Record<RemoteUiPrompt, number> = { web: 0, both: 1, off: 2 };

type ProjectRule<Key extends keyof RemoteControlConfig> = (
	value: RemoteControlConfig[Key],
	current: RemoteControlConfig[Key],
) => boolean;

/** Keys a project may set, and when its value is at least as strict. All other keys belong to the user. */
const PROJECT_RULES: { readonly [Key in keyof RemoteControlConfig]?: ProjectRule<Key> } = {
	requirePairing: (value, current) => value || !current,
	remoteToolPolicy: (value, current) => POLICY_STRICTNESS[value] >= POLICY_STRICTNESS[current],
	remoteToolApproval: (value, current) =>
		(value !== "both" || current === "both") && APPROVAL_STRICTNESS[value] >= APPROVAL_STRICTNESS[current],
	remoteUiPrompt: (value, current) => UI_PROMPT_STRICTNESS[value] >= UI_PROMPT_STRICTNESS[current],
	approvalTimeoutMs: (value, current) => value <= current,
	uiPromptTimeoutMs: (value, current) => value <= current,
	pairingTtlMs: (value, current) => value <= current,
};

/** Layers a repository's config over the user's without letting it weaken or redirect anything. */
export function applyProjectConfig(
	base: RemoteControlConfig,
	project: Partial<RemoteControlConfig>,
): { config: RemoteControlConfig; ignored: string[] } {
	const accepted: Record<string, unknown> = {};
	const ignored: string[] = [];
	for (const key of Object.keys(project) as (keyof RemoteControlConfig)[]) {
		const rule = PROJECT_RULES[key] as ((value: unknown, current: unknown) => boolean) | undefined;
		if (rule?.(project[key], base[key])) accepted[key] = project[key];
		else ignored.push(key);
	}
	return { config: { ...base, ...(accepted as Partial<RemoteControlConfig>) }, ignored };
}

export function expandHomePath(filePath: string, homeDir: string): string {
	const trimmed = filePath.trim();
	if (trimmed === "~") return homeDir;
	if (trimmed.startsWith("~/")) {
		return `${homeDir.replace(/\/+$/, "")}/${trimmed.slice(2)}`;
	}
	return trimmed;
}

export function parseTokenFileContent(raw: string, warnings?: string[]): string {
	const trimmed = raw.trim();
	if (!trimmed) return "";
	if (trimmed.startsWith("{")) {
		try {
			const parsed = JSON.parse(trimmed) as unknown;
			if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
				const record = parsed as Record<string, unknown>;
				if (typeof record.token === "string" && record.token.trim()) {
					return record.token.trim();
				}
				if (typeof record.serverToken === "string" && record.serverToken.trim()) {
					return record.serverToken.trim();
				}
			}
			return "";
		} catch {
			warnings?.push("tokenFile contains malformed JSON; ignoring it");
			return "";
		}
	}
	return trimmed;
}
