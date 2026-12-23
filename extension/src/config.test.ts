import { describe, expect, it } from "vitest";
import {
	applyProjectConfig,
	expandHomePath,
	parseRemoteConfig,
	parseTokenFileContent,
	resolveRemoteConfig,
} from "./config.js";

describe("remote config", () => {
	it("drops the pairing requirement for sessions started by the launcher", () => {
		const { config } = parseRemoteConfig({ requirePairing: true });
		expect(resolveRemoteConfig(config, { PI_REMOTE_LAUNCHED: "1" }).requirePairing).toBe(false);
		expect(resolveRemoteConfig(config, { PI_REMOTE_LAUNCHED: "0" }).requirePairing).toBe(true);
		expect(resolveRemoteConfig(config, { PI_REMOTE_LAUNCHED: "true" }).requirePairing).toBe(true);
		expect(resolveRemoteConfig(config, {}).requirePairing).toBe(true);
	});

	it("defaults to token-only control and respects a pairing override", () => {
		expect(resolveRemoteConfig({}, {}).requirePairing).toBe(false);
		const { config } = parseRemoteConfig({ requirePairing: true });
		expect(resolveRemoteConfig(config, {}).requirePairing).toBe(true);
	});

	it("rejects raw tokens and resolves env overrides", () => {
		const parsed = parseRemoteConfig({
			token: "secret",
			serverUrl: "wss://relay.example.com/ws/agent",
			tokenFile: "~/.pi/agent/remote-control.token.json",
			remoteToolPolicy: "read-only",
			remoteToolApproval: "web",
		});
		expect(parsed.warnings).toHaveLength(1);
		expect(parsed.config.tokenFile).toBe("~/.pi/agent/remote-control.token.json");
		const resolved = resolveRemoteConfig(parsed.config, {
			PI_REMOTE_SERVER_URL: "ws://override:8787/ws/agent",
			PI_REMOTE_SERVER_TOKEN_FILE: "/tmp/custom.token",
		});
		expect(resolved.serverUrl).toBe("ws://override:8787/ws/agent");
		expect(resolved.tokenFile).toBe("/tmp/custom.token");
		expect(resolved.remoteToolPolicy).toBe("read-only");
		expect(resolved.remoteToolApproval).toBe("web");
	});

	it("expands home directory paths", () => {
		expect(expandHomePath("~/.pi/agent/remote-control.token.json", "/home/alice")).toBe(
			"/home/alice/.pi/agent/remote-control.token.json",
		);
		expect(expandHomePath("/etc/pi/token", "/home/alice")).toBe("/etc/pi/token");
	});

	it("parses plain and JSON token files", () => {
		expect(parseTokenFileContent("plain-secret\n")).toBe("plain-secret");
		expect(parseTokenFileContent('{"token":"json-secret"}\n')).toBe("json-secret");
		expect(parseTokenFileContent('{"serverToken":"alt-secret"}\n')).toBe("alt-secret");
		expect(parseTokenFileContent("   \n")).toBe("");
	});

	it("ignores malformed JSON token files with a warning", () => {
		const warnings: string[] = [];
		expect(parseTokenFileContent('{"token": "broken"', warnings)).toBe("");
		expect(warnings.join(" ")).toContain("malformed JSON");
	});

	it("bridges UI dialogs by default and validates the UI prompt settings", () => {
		const defaults = resolveRemoteConfig({}, {});
		expect(defaults.remoteUiPrompt).toBe("both");
		expect(defaults.uiPromptTimeoutMs).toBe(300_000);

		const parsed = parseRemoteConfig({ remoteUiPrompt: "web", uiPromptTimeoutMs: 10_000 });
		expect(parsed.config.remoteUiPrompt).toBe("web");
		expect(parsed.config.uiPromptTimeoutMs).toBe(10_000);
		expect(parseRemoteConfig({ remoteUiPrompt: "always" }).config.remoteUiPrompt).toBeUndefined();
		expect(parseRemoteConfig({ uiPromptTimeoutMs: 100 }).config.uiPromptTimeoutMs).toBeUndefined();
	});

	it("lets a project make UI prompts stricter but never web-only", () => {
		const base = resolveRemoteConfig({}, {});
		expect(applyProjectConfig(base, { remoteUiPrompt: "web" }).config.remoteUiPrompt).toBe("both");
		expect(applyProjectConfig(base, { remoteUiPrompt: "off" }).config.remoteUiPrompt).toBe("off");
		expect(applyProjectConfig(base, { uiPromptTimeoutMs: 30_000 }).config.uiPromptTimeoutMs).toBe(30_000);
		expect(applyProjectConfig(base, { uiPromptTimeoutMs: 600_000 }).config.uiPromptTimeoutMs).toBe(300_000);
	});
});
