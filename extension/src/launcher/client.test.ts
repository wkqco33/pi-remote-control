import { describe, expect, it, vi } from "vitest";
import type { WebSocketLike } from "../client/ws-client.js";
import { parseLauncherEnvelope } from "../core/protocol.js";
import { LauncherClient, type LauncherClientOptions } from "./client.js";
import type { SpawnOutcome } from "./spawner.js";

class FakeSocket implements WebSocketLike {
	readyState = 1;
	sent: Record<string, unknown>[] = [];
	closed: [number | undefined, string | undefined][] = [];
	private handlers = new Map<string, ((event: never) => void)[]>();
	send(data: string): void {
		this.sent.push(JSON.parse(data) as Record<string, unknown>);
	}
	close(code?: number, reason?: string): void {
		this.closed.push([code, reason]);
	}
	addEventListener(type: string, listener: (event: never) => void): void {
		this.handlers.set(type, [...(this.handlers.get(type) ?? []), listener]);
	}
	fire(type: string, event?: unknown): void {
		for (const fn of this.handlers.get(type) ?? []) fn(event as never);
	}
	deliver(frame: unknown): void {
		this.fire("message", { data: JSON.stringify(frame) });
	}
}

function setup(onSpawn: (cwd: string) => Promise<SpawnOutcome>, extra: Partial<LauncherClientOptions> = {}) {
	const sockets: FakeSocket[] = [];
	const client = new LauncherClient({
		config: { serverUrl: "ws://relay/ws/launcher", launcherId: "box", roots: ["/srv"], reconnectBaseMs: 100, reconnectMaxMs: 400 },
		token: "tok-secret",
		host: "host1",
		version: "1.2.3",
		onSpawn,
		createWebSocket: () => {
			const s = new FakeSocket();
			sockets.push(s);
			return s;
		},
		...extra,
	});
	return { client, sockets };
}

const spawnFrame = (over: Record<string, unknown> = {}, payload: Record<string, unknown> = {}) => ({
	type: "session.spawn",
	clientId: "c1",
	payload: { launcherId: "box", cwd: "/srv/p", requestId: "r1", ...payload },
	...over,
});

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("LauncherClient", () => {
	it("sends launcher.hello first, including the token", () => {
		const { client, sockets } = setup(async () => ({ ok: true, pid: 1 }));
		client.start();
		sockets[0]!.fire("open");
		expect(sockets[0]!.sent[0]).toMatchObject({
			type: "launcher.hello",
			payload: { launcherId: "box", host: "host1", roots: ["/srv"], version: "1.2.3", protocolVersion: 1, serverToken: "tok-secret" },
		});
		client.stop();
	});

	it("answers ping with pong", () => {
		const { client, sockets } = setup(async () => ({ ok: true, pid: 1 }));
		client.start();
		sockets[0]!.fire("open");
		sockets[0]!.deliver({ type: "ping" });
		expect(sockets[0]!.sent[1]).toMatchObject({ type: "pong" });
		client.stop();
	});

	it("spawns and echoes clientId on a success result", async () => {
		const onSpawn = vi.fn(async () => ({ ok: true, pid: 4242 }) as SpawnOutcome);
		const { client, sockets } = setup(onSpawn);
		client.start();
		sockets[0]!.fire("open");
		sockets[0]!.deliver(spawnFrame());
		await flush();
		expect(onSpawn).toHaveBeenCalledWith("/srv/p");
		expect(sockets[0]!.sent[1]).toMatchObject({
			type: "spawn.result",
			clientId: "c1",
			payload: { requestId: "r1", launcherId: "box", ok: true, pid: 4242 },
		});
		client.stop();
	});

	it("reports failures with their code and message", async () => {
		const { client, sockets } = setup(async () => ({ ok: false, code: "outside_roots", message: "nope" }));
		client.start();
		sockets[0]!.fire("open");
		sockets[0]!.deliver(spawnFrame());
		await flush();
		expect(sockets[0]!.sent[1]).toMatchObject({
			clientId: "c1",
			payload: { requestId: "r1", ok: false, code: "outside_roots", message: "nope" },
		});
		client.stop();
	});

	it("rejects a request for another launcher id without spawning", async () => {
		const onSpawn = vi.fn(async () => ({ ok: true, pid: 1 }) as SpawnOutcome);
		const { client, sockets } = setup(onSpawn);
		client.start();
		sockets[0]!.fire("open");
		sockets[0]!.deliver(spawnFrame({}, { launcherId: "other" }));
		await flush();
		expect(onSpawn).not.toHaveBeenCalled();
		expect(sockets[0]!.sent[1]).toMatchObject({ clientId: "c1", payload: { ok: false, code: "invalid_request" } });
		client.stop();
	});

	it("answers malformed requests that carry a client and request id, ignores the rest", async () => {
		const onSpawn = vi.fn(async () => ({ ok: true, pid: 1 }) as SpawnOutcome);
		const { client, sockets } = setup(onSpawn);
		client.start();
		sockets[0]!.fire("open");
		sockets[0]!.deliver(spawnFrame({}, { cwd: 5 }));
		sockets[0]!.deliver(spawnFrame({ clientId: undefined }));
		sockets[0]!.deliver(spawnFrame({}, { requestId: "bad id!" }));
		await flush();
		expect(onSpawn).not.toHaveBeenCalled();
		expect(sockets[0]!.sent).toHaveLength(2);
		expect(sockets[0]!.sent[1]).toMatchObject({ clientId: "c1", payload: { requestId: "r1", code: "invalid_request" } });
		client.stop();
	});

	it("converts a throwing handler into spawn_failed", async () => {
		const { client, sockets } = setup(async () => {
			throw new Error("kaboom");
		});
		client.start();
		sockets[0]!.fire("open");
		sockets[0]!.deliver(spawnFrame());
		await flush();
		expect(sockets[0]!.sent[1]).toMatchObject({ payload: { ok: false, code: "spawn_failed" } });
		client.stop();
	});

	it("reconnects with capped exponential backoff and resets after open", () => {
		vi.useFakeTimers();
		try {
			const { client, sockets } = setup(async () => ({ ok: true, pid: 1 }));
			client.start();
			sockets[0]!.fire("close", { code: 1006 });
			vi.advanceTimersByTime(99);
			expect(sockets).toHaveLength(1);
			vi.advanceTimersByTime(1);
			expect(sockets).toHaveLength(2);
			sockets[1]!.fire("close", { code: 1006 });
			vi.advanceTimersByTime(200);
			expect(sockets).toHaveLength(3);
			sockets[2]!.fire("close", { code: 1006 });
			vi.advanceTimersByTime(400);
			expect(sockets).toHaveLength(4);
			sockets[3]!.fire("open");
			sockets[3]!.fire("close", { code: 1006 });
			vi.advanceTimersByTime(100);
			expect(sockets).toHaveLength(5);
			client.stop();
			sockets[4]!.fire("close", { code: 1006 });
			vi.advanceTimersByTime(10_000);
			expect(sockets).toHaveLength(5);
		} finally {
			vi.useRealTimers();
		}
	});

	it("stops and signals when replaced (1008 replaced)", () => {
		vi.useFakeTimers();
		try {
			const onReplaced = vi.fn();
			const { client, sockets } = setup(async () => ({ ok: true, pid: 1 }), { onReplaced });
			client.start();
			sockets[0]!.fire("close", { code: 1008, reason: "replaced" });
			vi.advanceTimersByTime(10_000);
			expect(onReplaced).toHaveBeenCalledOnce();
			expect(sockets).toHaveLength(1);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("parseLauncherEnvelope", () => {
	it("parses spawn requests and bounds fields", () => {
		const ok = JSON.stringify(spawnFrame());
		expect(parseLauncherEnvelope(ok)).toMatchObject({ type: "session.spawn", cwd: "/srv/p", requestId: "r1" });
		expect(parseLauncherEnvelope(JSON.stringify(spawnFrame({}, { cwd: "a\0b" })))).toMatchObject({ type: "spawn.invalid" });
		expect(parseLauncherEnvelope(JSON.stringify(spawnFrame({}, { cwd: "a".repeat(1025) })))).toMatchObject({ type: "spawn.invalid" });
		expect(parseLauncherEnvelope("not json")).toBeNull();
		expect(parseLauncherEnvelope(JSON.stringify({ type: "unknown.thing" }))).toBeNull();
	});

	it("counts the cwd limit in UTF-8 bytes", () => {
		const cwd = `/${"가".repeat(341)}`;
		const parse = (path: string) => parseLauncherEnvelope(JSON.stringify(spawnFrame({}, { cwd: path })));
		expect(parse(cwd)).toMatchObject({ type: "session.spawn", cwd });
		expect(parse(`${cwd}a`)).toMatchObject({ type: "spawn.invalid" });
	});
});
