import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readdir, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSpawner, type ChildLike, type SpawnFn, type SpawnOptionsFixed, type SpawnerOptions } from "./spawner.js";

class FakeChild extends EventEmitter implements ChildLike {
	pid: number | undefined;
	stdinOn = vi.fn();
	stdinEnd = vi.fn();
	stdin = { on: this.stdinOn, end: this.stdinEnd };
	signals: string[] = [];
	constructor(pid: number | undefined) {
		super();
		this.pid = pid;
	}
	kill(signal?: NodeJS.Signals): boolean {
		this.signals.push(signal ?? "SIGTERM");
		return true;
	}
}

interface Call {
	command: string;
	args: readonly string[];
	options: SpawnOptionsFixed;
	child: FakeChild;
}

let base = "";
let root = "";
let calls: Call[] = [];
let nextPid = 100;

/** Emits "spawn" on the next tick, like node does. */
const okSpawn: SpawnFn = (command, args, options) => {
	const child = new FakeChild(nextPid++);
	calls.push({ command, args, options, child });
	queueMicrotask(() => child.emit("spawn"));
	return child;
};

function make(overrides: Partial<SpawnerOptions> = {}, config: Partial<SpawnerOptions["config"]> = {}) {
	return createSpawner({
		config: { roots: [root], piCommand: "pi", autoPair: false, maxSessions: 8, ...config },
		spawn: okSpawn,
		env: { PATH: "/bin", SECRET_TOKEN: "keep-out-of-logs" },
		homeDir: base,
		logDir: join(base, "logs"),
		earlyExitMs: 20,
		shutdownGraceMs: 30,
		...overrides,
	});
}

beforeEach(async () => {
	base = await realpath(await mkdtemp(join(tmpdir(), "launcher-spawn-")));
	root = join(base, "root");
	await mkdir(join(root, "proj"), { recursive: true });
	calls = [];
	nextPid = 100;
});

afterEach(async () => {
	await rm(base, { recursive: true, force: true });
});

describe("spawner success path", () => {
	it("runs a fixed argv with shell disabled, an open stdin pipe and a 0600 log", async () => {
		const spawner = make();
		const result = await spawner.start(join(root, "proj"));
		expect(result).toEqual({ ok: true, pid: 100 });
		expect(spawner.liveCount).toBe(1);

		const call = calls[0]!;
		expect(call.command).toBe("pi");
		expect(call.args).toEqual(["--mode", "rpc"]);
		expect(call.options.shell).toBe(false);
		expect(call.options.cwd).toBe(join(root, "proj"));
		expect(call.options.stdio[0]).toBe("pipe");
		expect(call.options.stdio[1]).toBe("ignore");
		expect(typeof call.options.stdio[2]).toBe("number");
		// pi RPC mode exits when stdin closes, so the launcher must never end or write it.
		expect(call.child.stdinEnd).not.toHaveBeenCalled();

		const logs = await readdir(join(base, "logs"));
		expect(logs).toHaveLength(1);
		expect((await stat(join(base, "logs", logs[0]!))).mode & 0o777).toBe(0o600);
		expect((await stat(join(base, "logs"))).mode & 0o777).toBe(0o700);
		await spawner.shutdown();
	});

	it("passes the launcher env, adding PI_REMOTE_LAUNCHED only with autoPair", async () => {
		const plain = make();
		await plain.start(root);
		expect(calls[0]!.options.env).toMatchObject({ SECRET_TOKEN: "keep-out-of-logs" });
		expect(calls[0]!.options.env.PI_REMOTE_LAUNCHED).toBeUndefined();

		const paired = make({}, { autoPair: true });
		await paired.start(root);
		expect(calls[1]!.options.env.PI_REMOTE_LAUNCHED).toBe("1");

		// A stray value in the launcher's own env must not leak into unpaired children.
		const stray = make({ env: { PI_REMOTE_LAUNCHED: "1" } });
		await stray.start(root);
		expect(calls[2]!.options.env.PI_REMOTE_LAUNCHED).toBeUndefined();
		await Promise.all([plain.shutdown(), paired.shutdown(), stray.shutdown()]);
	});

	it("uses the configured piCommand", async () => {
		const spawner = make({}, { piCommand: "/opt/pi/bin/pi" });
		await spawner.start(root);
		expect(calls[0]!.command).toBe("/opt/pi/bin/pi");
		await spawner.shutdown();
	});

	it("frees the slot when a started child later exits", async () => {
		const spawner = make();
		await spawner.start(root);
		calls[0]!.child.emit("exit", 0, null);
		expect(spawner.liveCount).toBe(0);
	});
});

describe("spawner rejections", () => {
	it("invalid_cwd and outside_roots never spawn", async () => {
		const spawner = make();
		expect(await spawner.start("relative")).toMatchObject({ ok: false, code: "invalid_cwd" });
		expect(await spawner.start(join(root, "missing"))).toMatchObject({ ok: false, code: "invalid_cwd" });
		expect(await spawner.start(base)).toMatchObject({ ok: false, code: "outside_roots" });
		expect(calls).toHaveLength(0);
	});

	it("limit_reached at maxSessions", async () => {
		const spawner = make({}, { maxSessions: 2 });
		expect(await spawner.start(root)).toMatchObject({ ok: true });
		expect(await spawner.start(root)).toMatchObject({ ok: true });
		expect(await spawner.start(root)).toMatchObject({ ok: false, code: "limit_reached" });
		expect(calls).toHaveLength(2);
		calls[0]!.child.emit("exit", 0, null);
		expect(await spawner.start(root)).toMatchObject({ ok: true });
		await spawner.shutdown();
	});

	it("limit_reached while another spawn is in flight", async () => {
		const spawner = make({ earlyExitMs: 50 });
		const first = spawner.start(root);
		expect(await spawner.start(root)).toMatchObject({ ok: false, code: "limit_reached" });
		expect(await first).toMatchObject({ ok: true });
		await spawner.shutdown();
	});

	it("spawn_failed on an error event such as ENOENT", async () => {
		const spawner = make({
			spawn: () => {
				const child = new FakeChild(undefined);
				queueMicrotask(() => child.emit("error", Object.assign(new Error("spawn pi ENOENT /secret/path"), { code: "ENOENT" })));
				calls.push({ command: "", args: [], options: {} as SpawnOptionsFixed, child });
				return child;
			},
		});
		const result = await spawner.start(root);
		expect(result).toMatchObject({ ok: false, code: "spawn_failed" });
		expect(JSON.stringify(result)).toContain("ENOENT");
		expect(JSON.stringify(result)).not.toContain("/secret/path");
		expect(spawner.liveCount).toBe(0);
	});

	it("spawn_failed when spawn throws synchronously", async () => {
		const spawner = make({
			spawn: () => {
				throw new Error("boom");
			},
		});
		expect(await spawner.start(root)).toMatchObject({ ok: false, code: "spawn_failed" });
		expect(spawner.liveCount).toBe(0);
	});

	it("exited_early when the child dies inside the window, reporting the exit code", async () => {
		const spawner = make({
			spawn: (c, a, o) => {
				const child = okSpawn(c, a, o) as FakeChild;
				queueMicrotask(() => child.emit("exit", 3, null));
				return child;
			},
		});
		const result = await spawner.start(root);
		expect(result).toMatchObject({ ok: false, code: "exited_early" });
		expect(result.ok ? "" : result.message).toContain("code 3");
		expect(spawner.liveCount).toBe(0);
	});

	it("a child that dies after the window still reported success once", async () => {
		const spawner = make();
		expect(await spawner.start(root)).toMatchObject({ ok: true });
		calls[0]!.child.emit("exit", 1, null);
		expect(spawner.liveCount).toBe(0);
	});
});

describe("spawner shutdown", () => {
	it("SIGTERMs children and stops without SIGKILL when they exit in time", async () => {
		const spawner = make();
		await spawner.start(root);
		const child = calls[0]!.child;
		child.kill = (signal) => {
			child.signals.push(signal ?? "SIGTERM");
			queueMicrotask(() => child.emit("exit", null, "SIGTERM"));
			return true;
		};
		await spawner.shutdown();
		expect(child.signals).toEqual(["SIGTERM"]);
		expect(await spawner.start(root)).toMatchObject({ ok: false, code: "spawn_failed" });
	});

	it("SIGKILLs children that ignore SIGTERM after the grace period", async () => {
		const spawner = make();
		await spawner.start(root);
		await spawner.shutdown();
		expect(calls[0]!.child.signals).toEqual(["SIGTERM", "SIGKILL"]);
	});
});
