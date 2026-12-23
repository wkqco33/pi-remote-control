import { describe, expect, it, vi } from "vitest";
import { DEFAULT_MAX_IMAGE_BYTES, DEFAULT_REMOTE_CONFIG } from "../config.js";
import type { PromptImage, WireEnvelope } from "../core/protocol.js";
import { RemoteBridge, type RemoteHost, type TransportSink } from "./remote-bridge.js";

function makeHarness(
	requirePairing = true,
	remoteUpdate: "off" | "self" | "all" = "off",
	extra: { idle?: boolean; trusted?: string[]; usage?: { tokens: number | null; contextWindow: number; percent: number | null } } = {},
) {
	const sent: WireEnvelope[] = [];
	const notices: string[] = [];
	const prompts: Array<{ text: string; deliverAs?: string; expand?: boolean; images?: readonly PromptImage[] }> = [];
	const calls: string[] = [];
	let idx = 0;
	let now = 1000;
	const randSeq = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.9, 0.8, 0.7, 0.0, 0.9, 0.8];

	const sink: TransportSink = {
		currentStatus: "connected",
		send(env) {
			sent.push(env);
			return true;
		},
	};
	const host: RemoteHost = {
		sessionId: "sess-1",
		host: "box",
		cwd: "/repo",
		model: "small",
		modelRef: "acme/small",
		...(extra.usage ? { contextUsage: extra.usage } : {}),
		isIdle: () => extra.idle ?? true,
		sendPrompt: (text, opts) =>
			prompts.push({
				text,
				deliverAs: opts?.deliverAs,
				...(opts?.expandPromptTemplates ? { expand: true } : {}),
				...(opts?.images ? { images: opts.images } : {}),
			}),
		listCommands: () => [
			{ name: "review", source: "prompt", description: "Review sk-ant-api03-1234567890abcdef" },
			{ name: "remote", source: "extension" },
		],
		listModels: () => ["acme/small"],
		setModel: async (reference) => {
			calls.push(`model ${reference}`);
			return reference === "acme/small" ? "ok" : "not_found";
		},
		getThinkingLevel: () => "low",
		setThinkingLevel: (level) => void calls.push(`thinking ${level}`),
		compact: async (instructions) => void calls.push(`compact ${instructions ?? ""}`),
		runPiUpdate: async (args) => {
			calls.push(`pi ${args.join(" ")}`);
			return { code: 0, output: "updated sk-ant-api03-1234567890abcdef" };
		},
		reload: () => void calls.push("reload"),
		newSession: () => void calls.push("new"),
		abort: vi.fn(),
		notify: (text) => notices.push(text),
		getHistory: () => [{ role: "user", text: "hi" }],
		getDigest: async () => "digest md",
		now: () => now,
		random: () => randSeq[idx++ % randSeq.length] ?? 0,
	};
	const bridge = new RemoteBridge({
		config: { ...DEFAULT_REMOTE_CONFIG, requirePairing, remoteUpdate, approvalTimeoutMs: 5000 },
		host,
		sink,
		...(extra.trusted ? { initialTrustedClients: extra.trusted } : {}),
	});
	return { bridge, sent, notices, prompts, calls, host, advance: (ms: number) => { now += ms; } };
}

describe("RemoteBridge", () => {
	it("blocks unauthenticated prompt, shows pairing code only locally, and pairs", async () => {
		const { bridge, sent, notices, prompts } = makeHarness(true);
		await bridge.handleServerMessage({ type: "prompt.send", clientId: "web-1", text: "hack" });
		expect(prompts).toHaveLength(0);
		expect(notices[0]).toContain("123-456");
		expect(sent[0]).toMatchObject({ type: "pair.required", clientId: "web-1" });
		expect(JSON.stringify(sent)).not.toContain("123456");

		await bridge.handleServerMessage({ type: "pair.submit", clientId: "web-1", code: "123456" });
		expect(sent.at(-1)?.type).toBe("pair.result");
		expect((sent.at(-1)?.payload as { ok: boolean }).ok).toBe(true);

		await bridge.handleServerMessage({ type: "prompt.send", clientId: "web-1", text: "hello" });
		expect(prompts).toEqual([{ text: "hello", deliverAs: undefined }]);
	});

	it("refreshes pairing state separately for each subscribed browser", async () => {
		const { bridge, sent } = makeHarness();
		await bridge.handleServerMessage({ type: "history.request", clientId: "web-1" });
		expect(sent[0]).toMatchObject({
			type: "history.snapshot", clientId: "web-1", payload: { paired: false },
		});
		await bridge.handleServerMessage({ type: "pair.submit", clientId: "web-1", code: "123456" });

		const beforeRefresh = sent.length;
		await bridge.handleServerMessage({ type: "history.request", clientId: "web-2" });
		await bridge.handleServerMessage({ type: "history.request", clientId: "web-1", pairStatusOnly: true });
		expect(sent.slice(beforeRefresh)).toMatchObject([
			{ type: "history.snapshot", clientId: "web-2", payload: { paired: false } },
			{ type: "pair.required", clientId: "web-2" },
			{ type: "pair.status", clientId: "web-1", payload: { paired: true } },
		]);

		expect(bridge.disconnectAll()).toBe(1);
		expect(sent.at(-1)).toMatchObject({ type: "pair.required", clientId: "web-1", payload: { reason: "pairing_revoked" } });
	});

	it("accepts prompts directly when the session disables pairing", async () => {
		const { bridge, sent, notices, prompts } = makeHarness(false);
		await bridge.handleServerMessage({ type: "history.request", clientId: "web-1" });
		await bridge.handleServerMessage({ type: "prompt.send", clientId: "web-1", text: "hello" });
		expect(sent).toMatchObject([
			{ type: "history.snapshot", clientId: "web-1", payload: { paired: true } },
		]);
		expect(notices).toHaveLength(0);
		expect(prompts).toEqual([{ text: "hello", deliverAs: undefined }]);
	});

	it("expands templates but never dispatches extension or unknown commands", async () => {
		const { bridge, sent, prompts, calls } = makeHarness(false);
		const type = (text: string) => bridge.handleServerMessage({ type: "prompt.send", clientId: "web-1", text });
		await type("/review a.ts");
		await type("//remote auto on");
		await type("/remote auto on");
		await type("/nope");
		expect(prompts).toEqual([
			{ text: "/review a.ts", deliverAs: undefined, expand: true },
			{ text: "/remote auto on", deliverAs: undefined },
		]);
		expect(sent.filter((e) => e.type === "command.result").map((e) => e.payload)).toMatchObject([
			{ command: "remote", ok: false },
			{ command: "nope", ok: false },
		]);
		expect(calls).toEqual([]);
	});

	it("runs built-in commands and reports their results", async () => {
		const { bridge, sent, prompts, calls } = makeHarness(false);
		const type = (text: string) => bridge.handleServerMessage({ type: "prompt.send", clientId: "web-1", text });
		for (const text of ["/model acme/small", "/model missing", "/thinking high", "/thinking huge", "/compact keep plan"]) {
			await type(text);
		}
		expect(calls).toEqual(["model acme/small", "model missing", "thinking high", "compact keep plan"]);
		const results = sent.filter((e) => e.type === "command.result").map((e) => e.payload as { ok: boolean; message: string });
		expect(results.map((result) => result.ok)).toEqual([true, false, true, false, true]);
		expect(results[2]?.message).toContain("does not support high");
		expect(prompts).toEqual([]);
		expect(sent.at(-1)?.type).toBe("session.state");
	});

	it("reports the provider-qualified model in session.state", () => {
		const { bridge, sent } = makeHarness(false);
		bridge.refreshState();
		expect(sent.at(-1)).toMatchObject({ type: "session.state", payload: { model: "small", modelRef: "acme/small" } });
	});

	it("reports the thinking level and context usage in session.state", () => {
		const usage = { tokens: 60_000, contextWindow: 200_000, percent: 30 };
		const { bridge, sent } = makeHarness(false, "off", { usage });
		bridge.refreshState();
		expect(sent.at(-1)).toMatchObject({ payload: { thinkingLevel: "low", contextUsage: usage } });

		const none = makeHarness(false);
		none.bridge.refreshState();
		expect(none.sent.at(-1)?.payload).not.toHaveProperty("contextUsage");
	});

	it("refuses to compact while the agent is working", async () => {
		const { bridge, sent, calls, host } = makeHarness(false);
		host.isIdle = () => false;
		await bridge.handleServerMessage({ type: "prompt.send", clientId: "web-1", text: "/compact" });
		expect(calls).toEqual([]);
		expect(sent.find((e) => e.type === "command.result")?.payload).toMatchObject({ ok: false });
	});

	it("sends the command catalog only to paired browsers", async () => {
		const unpaired = makeHarness(true);
		await unpaired.bridge.handleServerMessage({ type: "commands.request", clientId: "web-1" });
		expect(unpaired.sent.map((e) => e.type)).toEqual(["pair.required"]);

		const { bridge, sent } = makeHarness(false);
		await bridge.handleServerMessage({ type: "commands.request", clientId: "web-1" });
		expect(sent[0]).toMatchObject({ type: "commands.snapshot", clientId: "web-1", payload: { models: ["acme/small"] } });
		expect(JSON.stringify(sent[0])).toContain("[redacted:anthropic-key]");
		expect(JSON.stringify(sent[0])).not.toContain('"remote"');
	});

	it("runs update and reload from the web only when enabled", async () => {
		for (const remoteUpdate of ["off", "all"] as const) {
			const { bridge, sent, calls, prompts } = makeHarness(false, remoteUpdate);
			for (const text of ["/update", "/update confirm", "/reload"]) {
				await bridge.handleServerMessage({ type: "prompt.send", clientId: "web-1", text });
			}
			expect(calls).toEqual(remoteUpdate === "off" ? [] : ["pi update --extensions --no-approve", "reload"]);
			expect(prompts).toEqual([]);
			expect(JSON.stringify(sent)).not.toContain("1234567890abcdef");
		}
	});

	it("starts a new session from the web, answering before the connection drops", async () => {
		const idle = makeHarness(false);
		await idle.bridge.handleServerMessage({ type: "prompt.send", clientId: "web-1", text: "/new" });
		expect(idle.sent.at(-1)).toMatchObject({ type: "command.result", payload: { command: "new", ok: true } });
		expect(idle.calls).toEqual(["new"]);

		const busy = makeHarness(false, "off", { idle: false });
		await busy.bridge.handleServerMessage({ type: "prompt.send", clientId: "web-1", text: "/new" });
		await busy.bridge.handleServerMessage({ type: "prompt.send", clientId: "web-1", text: "/new now" });
		await busy.bridge.handleServerMessage({
			type: "prompt.send",
			clientId: "web-1",
			text: "/new",
			images: [{ mediaType: "image/png", data: "AAAA" }],
		});
		expect(busy.calls).toEqual([]);
		expect(busy.sent.map((e) => (e.payload as { ok: boolean }).ok)).toEqual([false, false, false]);
		expect(JSON.stringify(busy.sent[0])).toContain("before /new");
		expect(JSON.stringify(busy.sent[1])).toContain("Usage: /new");
	});

	it("keeps clients paired in the replaced session trusted", async () => {
		const { bridge, sent } = makeHarness(true, "off", { trusted: ["web-1"] });
		expect(bridge.trustedClientIds()).toEqual(["web-1"]);
		await bridge.handleServerMessage({ type: "history.request", clientId: "web-1" });
		expect(sent.at(-1)).toMatchObject({ type: "history.snapshot", payload: { paired: true } });
		await bridge.handleServerMessage({ type: "history.request", clientId: "web-2" });
		expect(sent.at(-1)).toMatchObject({ type: "pair.required", clientId: "web-2" });
	});

	it("coalesces stream deltas, redacts split secrets, and keeps order", () => {
		vi.useFakeTimers();
		try {
			const { bridge, sent } = makeHarness(false);
			bridge.emitStreamDelta("thinking", "hm");
			bridge.emitStreamDelta("text", "sk-ant-api03-12345678");
			bridge.emitStreamDelta("text", "90abcdef done");
			// Thinking flushes on the kind switch; text keeps its tail withheld.
			expect(sent.map((e) => e.payload)).toEqual([{ kind: "thinking", delta: "hm" }]);
			bridge.emitToolStart("tc-1", "bash");
			expect(sent.map((e) => e.type)).toEqual(["stream.delta", "tool.start"]);

			bridge.emitStreamDelta("text", " and some more text ".repeat(6));
			vi.advanceTimersByTime(50);
			const deltas = sent
				.filter((e) => e.type === "stream.delta")
				.map((e) => (e.payload as { delta: string }).delta)
				.join("");
			expect(deltas).not.toContain("1234567890abcdef");
			expect(deltas).toContain("[redacted:anthropic-key]");

			bridge.emitStreamDelta("text", "tail");
			vi.advanceTimersByTime(50);
			expect(sent.at(-1)).toMatchObject({ type: "stream.delta", payload: { kind: "text" } });
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not send history items to unpaired browsers", async () => {
		const { bridge, sent } = makeHarness(true);
		await bridge.handleServerMessage({ type: "history.request", clientId: "web-1" });
		const snapshot = sent.find((e) => e.type === "history.snapshot");
		expect(snapshot?.payload).toMatchObject({ paired: false, items: [] });
		expect(JSON.stringify(snapshot)).not.toContain('"text":"hi"');

		await bridge.handleServerMessage({ type: "pair.submit", clientId: "web-1", code: "123456" });
		sent.length = 0;
		await bridge.handleServerMessage({ type: "history.request", clientId: "web-1" });
		expect(sent.find((e) => e.type === "history.snapshot")?.payload).toMatchObject({
			paired: true,
			items: [{ role: "user", text: "hi" }],
		});
	});

	it("locks out a client after bad attempts without issuing another code until TTL", async () => {
		const { bridge, sent, notices, advance } = makeHarness(true);
		await bridge.handleServerMessage({ type: "history.request", clientId: "web-1" });
		for (let i = 0; i < 3; i++) {
			await bridge.handleServerMessage({ type: "pair.submit", clientId: "web-1", code: "000000" });
		}
		expect(sent.at(-1)).toMatchObject({ type: "pair.result", payload: { ok: false, error: "locked" } });
		const noticeCount = notices.length;

		await bridge.handleServerMessage({ type: "pair.submit", clientId: "web-1", code: "123456" });
		expect(notices).toHaveLength(noticeCount);
		expect(sent.at(-1)).toMatchObject({ type: "pair.result", payload: { ok: false, error: "locked" } });

		advance(301_000);
		await bridge.handleServerMessage({ type: "pair.submit", clientId: "web-1", code: "000000" });
		expect(notices).toHaveLength(noticeCount + 1);
		expect(sent.at(-1)?.type).toBe("pair.required");
		await bridge.handleServerMessage({ type: "pair.submit", clientId: "web-1", code: "123456" });
		expect(sent.at(-1)).toMatchObject({ type: "pair.result", payload: { ok: true } });
	});

	it("cools down expired pairing challenges before issuing a new code", async () => {
		const { bridge, sent, notices, advance } = makeHarness(true);
		await bridge.handleServerMessage({ type: "history.request", clientId: "web-1" });
		advance(300_001);
		await bridge.handleServerMessage({ type: "pair.submit", clientId: "web-1", code: "000000" });
		expect(sent.at(-1)).toMatchObject({ type: "pair.result", payload: { ok: false, error: "expired" } });
		const noticeCount = notices.length;
		await bridge.handleServerMessage({ type: "pair.submit", clientId: "web-1", code: "000000" });
		expect(notices).toHaveLength(noticeCount);
		expect(sent.at(-1)).toMatchObject({ type: "pair.result", payload: { ok: false, error: "locked" } });
		advance(30_001);
		await bridge.handleServerMessage({ type: "history.request", clientId: "web-1" });
		expect(notices).toHaveLength(noticeCount + 1);
	});

	it("caps pairing attempts across clients", async () => {
		const { bridge, notices, sent } = makeHarness(true);
		for (let i = 0; i < 30; i++) {
			const clientId = `web-${i}`;
			await bridge.handleServerMessage({ type: "history.request", clientId });
			await bridge.handleServerMessage({ type: "pair.submit", clientId, code: "000000" });
		}
		expect(notices).toHaveLength(30);
		await bridge.handleServerMessage({ type: "history.request", clientId: "web-late" });
		expect(notices).toHaveLength(30);
		expect(sent.at(-1)).toMatchObject({ type: "pair.result", payload: { ok: false, error: "locked" } });
	});

	it("accepts images within the per-image limit and drops oversized ones", async () => {
		const { bridge, prompts } = makeHarness(false);
		const encodedLimit = Math.ceil(DEFAULT_MAX_IMAGE_BYTES / 3) * 4;
		const okData = "A".repeat(encodedLimit);
		const tooBig = "A".repeat(encodedLimit + 4);
		await bridge.handleServerMessage({
			type: "prompt.send",
			clientId: "web-1",
			text: "look",
			images: [
				{ mediaType: "image/png", data: okData },
				{ mediaType: "image/png", data: tooBig },
			],
		});
		expect(prompts[0]?.images).toHaveLength(1);
	});

	it("sends only a redacted, bounded Bash command with tool.start", () => {
		const { bridge, sent } = makeHarness(false);
		const args = { command: "API_TOKEN=dummy-value printf 'hello'\n" + "x".repeat(4000), timeout: 30 };
		bridge.emitToolStart("bash-1", "bash", args);
		bridge.emitToolStart("read-1", "read", args);
		bridge.emitToolStart("bash-2", "bash", { command: 42 });
		const prefix = "API_TOKEN=[redacted] printf 'hello'\n";
		expect(sent.map((event) => event.payload)).toEqual([
			{ toolCallId: "bash-1", toolName: "bash", command: prefix + "x".repeat(3999 - prefix.length) + "…" },
			{ toolCallId: "read-1", toolName: "read" },
			{ toolCallId: "bash-2", toolName: "bash" },
		]);
	});

	it("handles web tool approval and resolves false on disconnect", async () => {
		const { bridge, sent } = makeHarness(false);
		const promise = bridge.requestWebApproval("tc-1", "bash");
		const req = sent.find((e) => e.type === "approval.request");
		expect(req).toBeDefined();
		const requestId = (req?.payload as { requestId: string }).requestId;

		await bridge.handleServerMessage({
			type: "approval.response",
			clientId: "web-1",
			requestId,
			approved: true,
		});
		await expect(promise).resolves.toEqual({ approved: true, reason: "user" });

		const promise2 = bridge.requestWebApproval("tc-2", "bash");
		bridge.onConnectionStatus("disconnected");
		await expect(promise2).resolves.toEqual({ approved: false, reason: "cancelled" });
	});

	it("lets a paired browser decide a shared request once and dismisses the terminal prompt", async () => {
		const { bridge, sent } = makeHarness(true, "off", { trusted: ["paired"] });
		let answerInTerminal: (approved: boolean) => void = () => {};
		const terminalAnswer = new Promise<boolean>((resolve) => { answerInTerminal = resolve; });
		const confirmInTerminal = vi.fn((_signal: AbortSignal) => terminalAnswer);
		const pending = bridge.requestWebApproval("tc-1", "bash", {
			args: { command: "API_TOKEN=dummy-value task check" },
			confirmInTerminal,
		});
		await Promise.resolve();
		const request = sent[0]?.payload as { requestId: string };
		expect(request).toMatchObject({ shared: true, command: "API_TOKEN=[redacted] task check" });
		const signal = confirmInTerminal.mock.calls[0]?.[0];
		expect(signal?.aborted).toBe(false);

		const respond = (clientId: string, approved: boolean) =>
			bridge.handleServerMessage({ type: "approval.response", clientId, requestId: request.requestId, approved });
		await respond("unpaired", false);
		expect(signal?.aborted).toBe(false);
		await bridge.handleServerMessage({ type: "history.request", clientId: "paired" });
		expect(sent.filter((event) => event.type === "approval.request").map((event) => event.payload))
			.toEqual([request, request]);
		await respond("paired", true);
		await expect(pending).resolves.toEqual({ approved: true, reason: "user" });
		expect(signal?.aborted).toBe(true);
		answerInTerminal(false);
		await respond("paired", false);
		expect(sent.filter((event) => event.type === "approval.resolved")).toMatchObject([
			{ payload: { requestId: request.requestId, approved: true, reason: "user" } },
		]);
	});

	it.each([true, false])("settles the web banner when the terminal answers %s", async (approved) => {
		const { bridge, sent } = makeHarness(false);
		const pending = bridge.requestWebApproval("tc-1", "edit", {
			confirmInTerminal: async () => approved,
		});
		const { requestId } = sent[0]?.payload as { requestId: string };
		await expect(pending).resolves.toEqual({ approved, reason: "user" });
		expect(sent.at(-1)).toMatchObject({ type: "approval.resolved", payload: { requestId, approved, reason: "user" } });
	});

	it("dismisses a shared terminal prompt on abort", async () => {
		const { bridge, host } = makeHarness(false);
		const confirmInTerminal = vi.fn((signal: AbortSignal) => new Promise<boolean>((resolve) => {
			signal.addEventListener("abort", () => resolve(false), { once: true });
		}));
		const pending = bridge.requestWebApproval("tc-1", "bash", { confirmInTerminal });
		await Promise.resolve();
		await bridge.handleServerMessage({ type: "turn.abort", clientId: "web-1" });
		await expect(pending).resolves.toEqual({ approved: false, reason: "cancelled" });
		expect(confirmInTerminal.mock.calls[0]?.[0].aborted).toBe(true);
		expect(host.abort).toHaveBeenCalledOnce();
	});

	it("approves without a browser while auto-approve is on", async () => {
		const { bridge, sent } = makeHarness(false);
		const pending = bridge.requestWebApproval("tc-1", "bash");
		await bridge.handleServerMessage({ type: "approval.mode", clientId: "web-1", autoApprove: true });
		await expect(pending).resolves.toEqual({ approved: true, reason: "auto" });
		expect(sent.at(-1)).toMatchObject({ type: "session.state", payload: { autoApprove: true } });

		bridge.onConnectionStatus("disconnected");
		const before = sent.length;
		await expect(bridge.requestWebApproval("tc-2", "bash")).resolves.toEqual({ approved: true, reason: "auto" });
		expect(sent.slice(before).map((e) => e.type)).toEqual(["approval.resolved"]);

		bridge.disconnectAll();
		expect(bridge.autoApprove).toBe(false);
	});

	it("ignores auto-approve requests from unpaired browsers", async () => {
		const { bridge } = makeHarness(true);
		await bridge.handleServerMessage({ type: "approval.mode", clientId: "web-1", autoApprove: true });
		expect(bridge.autoApprove).toBe(false);
	});

	it("reports a timeout and repeats pending approvals to a returning browser", async () => {
		vi.useFakeTimers();
		try {
			const { bridge, sent } = makeHarness(false);
			const confirmInTerminal = vi.fn((signal: AbortSignal) => new Promise<boolean>((resolve) => {
				signal.addEventListener("abort", () => resolve(false), { once: true });
			}));
			const pending = bridge.requestWebApproval("tc-1", "bash", { confirmInTerminal });
			await Promise.resolve();
			await bridge.handleServerMessage({ type: "history.request", clientId: "web-2" });
			expect(sent.filter((e) => e.type === "approval.request")).toHaveLength(2);
			vi.advanceTimersByTime(5000);
			await expect(pending).resolves.toEqual({ approved: false, reason: "timeout" });
			expect(confirmInTerminal.mock.calls[0]?.[0].aborted).toBe(true);
			expect(sent.at(-1)).toMatchObject({ type: "approval.resolved", payload: { reason: "timeout" } });
		} finally {
			vi.useRealTimers();
		}
	});

	it("bridges UI prompts to paired browsers and cancels them on disconnect", async () => {
		const { bridge, sent } = makeHarness(true, "off", { trusted: ["paired"] });
		const pending = bridge.requestUiPrompt("confirm", "Run rm -rf?", {
			details: { message: "destructive command" },
		});
		const request = sent.find((e) => e.type === "ui.request")?.payload as { requestId: string };
		expect(request).toMatchObject({ kind: "confirm", title: "Run rm -rf?", message: "destructive command", timeoutMs: 300000 });

		await bridge.handleServerMessage({
			type: "ui.response",
			clientId: "unpaired",
			requestId: request.requestId,
			confirmed: true,
		});
		expect(sent.filter((e) => e.type === "ui.resolved")).toHaveLength(0);

		await bridge.handleServerMessage({
			type: "ui.response",
			clientId: "paired",
			requestId: request.requestId,
			confirmed: true,
		});
		await expect(pending).resolves.toMatchObject({ answered: true, cancelled: false, confirmed: true });
		expect(sent.at(-1)).toMatchObject({ type: "ui.resolved", payload: { requestId: request.requestId, reason: "user" } });

		const pending2 = bridge.requestUiPrompt("select", "Pick", { details: { options: ["a", "b"] } });
		bridge.onConnectionStatus("disconnected");
		await expect(pending2).resolves.toMatchObject({ answered: false, cancelled: true, reason: "cancelled" });
	});

	it("repeats pending UI prompts on history.request and times them out safely", async () => {
		vi.useFakeTimers();
		try {
			const { bridge, sent } = makeHarness(false);
			const pending = bridge.requestUiPrompt("input", "Name?", {
				details: { placeholder: "value" },
				timeoutMs: 5000,
			});
			await bridge.handleServerMessage({ type: "history.request", clientId: "web-2" });
			expect(sent.filter((e) => e.type === "ui.request")).toHaveLength(2);
			vi.advanceTimersByTime(5000);
			await expect(pending).resolves.toMatchObject({ answered: false, cancelled: true, reason: "timeout" });
			expect(sent.at(-1)).toMatchObject({ type: "ui.resolved", payload: { reason: "timeout" } });
		} finally {
			vi.useRealTimers();
		}
	});
});
