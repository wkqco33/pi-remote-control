import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadLauncherConfig, parseLauncherConfig, resolveLauncherToken, sanitizeLauncherId } from "./config.js";

const ctx = { homeDir: "/home/tester", hostname: "my host/01" };

function parse(raw: unknown) {
	return parseLauncherConfig(raw, ctx);
}

describe("parseLauncherConfig", () => {
	it("applies defaults", () => {
		const r = parse({ roots: ["/srv/work"] });
		expect(r).toMatchObject({ ok: true });
		if (!r.ok) return;
		expect(r.config).toMatchObject({
			serverUrl: "ws://127.0.0.1:8787/ws/launcher",
			tokenEnv: "PI_REMOTE_SERVER_TOKEN",
			piCommand: "pi",
			autoPair: false,
			maxSessions: 8,
			reconnectBaseMs: 1000,
			reconnectMaxMs: 30000,
			roots: ["/srv/work"],
		});
		expect(r.config.launcherId).toBe("my-host-01");
	});

	it.each([[undefined], [[]], [[""]], [[3]], [["relative/dir"]], ["/abs"]])("rejects bad roots %j", (roots) => {
		expect(parse({ roots }).ok).toBe(false);
	});

	it.each([["./pi"], ["node_modules/.bin/pi"], ["..\\pi.exe"]])("rejects a relative piCommand path %j", (piCommand) => {
		expect(parse({ roots: ["/srv/work"], piCommand }).ok).toBe(false);
	});

	it.each([["pi"], ["/usr/local/bin/pi"]])("accepts piCommand %j", (piCommand) => {
		expect(parse({ roots: ["/srv/work"], piCommand }).ok).toBe(true);
	});

	it("rejects a non-object config and a missing roots key", () => {
		expect(parse([]).ok).toBe(false);
		expect(parse({}).ok).toBe(false);
	});

	it("rejects too many roots", () => {
		expect(parse({ roots: Array.from({ length: 17 }, (_, i) => `/r${i}`) }).ok).toBe(false);
	});

	it("expands ~, normalizes and de-duplicates roots", () => {
		const r = parse({ roots: ["~/code", "~", "/a/b/../c/", "/a/c"] });
		expect(r.ok && r.config.roots).toEqual(["/home/tester/code", "/home/tester", "/a/c"]);
	});

	it("warns about the filesystem root", () => {
		const r = parse({ roots: ["/"] });
		expect(r.ok && r.warnings.join()).toContain("filesystem root");
	});

	it("sanitizes launcher ids", () => {
		expect(sanitizeLauncherId("a b/cé")).toBe("a-b-c-");
		expect(sanitizeLauncherId("   ")).toBe("launcher");
		expect(sanitizeLauncherId("x".repeat(300))).toHaveLength(128);
		const r = parse({ roots: ["/a"], launcherId: "dev box!" });
		expect(r.ok && r.config.launcherId).toBe("dev-box-");
	});

	it("ignores raw token keys with a warning", () => {
		const r = parse({ roots: ["/a"], token: "s3cret", serverToken: "s3cret" });
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.warnings.some((w) => w.includes("raw token keys"))).toBe(true);
		expect(JSON.stringify(r.config)).not.toContain("s3cret");
	});

	it("validates serverUrl, limits and flags", () => {
		expect(parse({ roots: ["/a"], serverUrl: "http://x/ws" }).ok).toBe(false);
		expect(parse({ roots: ["/a"], serverUrl: "not a url" }).ok).toBe(false);
		const r = parse({ roots: ["/a"], serverUrl: "wss://relay.example/ws/launcher", autoPair: true, maxSessions: 64 });
		expect(r.ok && r.config).toMatchObject({ serverUrl: "wss://relay.example/ws/launcher", autoPair: true, maxSessions: 64 });
		for (const maxSessions of [0, 65, 1.5, "3"]) {
			const bad = parse({ roots: ["/a"], maxSessions });
			expect(bad.ok && bad.config.maxSessions).toBe(8);
			expect(bad.ok && bad.warnings.length).toBe(1);
		}
		const ap = parse({ roots: ["/a"], autoPair: "yes" });
		expect(ap.ok && ap.config.autoPair).toBe(false);
		const rc = parse({ roots: ["/a"], reconnectBaseMs: 500, reconnectMaxMs: 100 });
		expect(rc.ok && rc.config.reconnectMaxMs).toBe(30000);
	});

	it("rejects an invalid tokenEnv with a warning", () => {
		const r = parse({ roots: ["/a"], tokenEnv: "BAD NAME" });
		expect(r.ok && r.config.tokenEnv).toBe("PI_REMOTE_SERVER_TOKEN");
	});
});

describe("token and file loading", () => {
	let dir = "";
	afterEach(async () => {
		if (dir) await rm(dir, { recursive: true, force: true });
		dir = "";
	});

	it("prefers the env var, then reads tokenFile (plain and JSON)", async () => {
		dir = await mkdtemp(join(tmpdir(), "launcher-token-"));
		const plain = join(dir, "plain");
		const json = join(dir, "json");
		await writeFile(plain, "  file-token\n");
		await writeFile(json, JSON.stringify({ token: "json-token" }));
		expect(await resolveLauncherToken({ tokenEnv: "T", tokenFile: plain }, { T: " env-token " })).toBe("env-token");
		expect(await resolveLauncherToken({ tokenEnv: "T", tokenFile: plain }, {})).toBe("file-token");
		expect(await resolveLauncherToken({ tokenEnv: "T", tokenFile: json }, {})).toBe("json-token");
		expect(await resolveLauncherToken({ tokenEnv: "T", tokenFile: join(dir, "missing") }, {})).toBe("");
		expect(await resolveLauncherToken({ tokenEnv: "T" }, {})).toBe("");

		const broken = join(dir, "broken.json");
		await writeFile(broken, '{"token":');
		const warnings: string[] = [];
		expect(await resolveLauncherToken({ tokenEnv: "T", tokenFile: broken }, {}, warnings)).toBe("");
		expect(warnings.join(" ")).toContain("malformed JSON");
		if (process.platform !== "win32") {
			const loose = join(dir, "loose");
			await writeFile(loose, "file-token", { mode: 0o644 });
			const modeWarnings: string[] = [];
			expect(await resolveLauncherToken({ tokenEnv: "T", tokenFile: loose }, {}, modeWarnings)).toBe("file-token");
			expect(modeWarnings.join(" ")).toContain("0600");
		}
	});

	it("loads the config file named by PI_REMOTE_LAUNCHER_CONFIG and reports problems", async () => {
		dir = await mkdtemp(join(tmpdir(), "launcher-cfg-"));
		const good = join(dir, "good.json");
		await writeFile(good, JSON.stringify({ roots: ["/a"], launcherId: "box" }));
		const ok = await loadLauncherConfig({ PI_REMOTE_LAUNCHER_CONFIG: good }, dir);
		expect(ok.ok && ok.config.launcherId).toBe("box");

		const bad = join(dir, "bad.json");
		await writeFile(bad, "{nope");
		expect(await loadLauncherConfig({ PI_REMOTE_LAUNCHER_CONFIG: bad }, dir)).toMatchObject({ ok: false });
		expect(await loadLauncherConfig({}, dir)).toMatchObject({ ok: false, error: "config file not found" });
	});
});
