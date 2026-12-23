import { describe, expect, it, vi } from "vitest";
import type { WireEnvelope } from "../core/protocol.js";
import { UiPromptManager } from "./remote-prompts.js";

function makeManager(sendResult = true, timeoutMs = 5000) {
	const sent: WireEnvelope[] = [];
	let now = 1000;
	const warn = vi.fn();
	const manager = new UiPromptManager({
		sessionId: "sess-1",
		timeoutMs,
		now: () => now,
		send: (envelope) => {
			if (!sendResult) return false;
			sent.push(envelope);
			return true;
		},
		warn,
	});
	return { manager, sent, warn, advance: (ms: number) => { now += ms; } };
}

describe("UiPromptManager", () => {
	it("bridges a confirm request and resolves the browser answer", async () => {
		const { manager, sent } = makeManager();
		const pending = manager.request("confirm", "Run rm -rf?", {
			details: { message: "API_TOKEN=supersecret1234567890 is visible" },
		});
		expect(sent[0]).toMatchObject({
			type: "ui.request",
			sessionId: "sess-1",
			payload: {
				kind: "confirm",
				title: "Run rm -rf?",
				message: "API_TOKEN=[redacted] is visible",
				timeoutMs: 5000,
			},
		});
		const requestId = (sent[0]?.payload as { requestId: string }).requestId;
		manager.respond(requestId, { confirmed: true });
		await expect(pending).resolves.toMatchObject({ answered: true, cancelled: false, confirmed: true });
		expect(sent.at(-1)).toMatchObject({ type: "ui.resolved", payload: { requestId, reason: "user" } });
		manager.respond(requestId, { confirmed: false });
		expect(sent.filter((e) => e.type === "ui.resolved")).toHaveLength(1);
	});

	it("clips oversized fields and keeps select options bounded", async () => {
		const { manager, sent } = makeManager();
		void manager.request("select", "T".repeat(400), {
			details: { options: Array.from({ length: 60 }, (_, i) => `option-${i}`.repeat(40)) },
		});
		const payload = sent[0]?.payload as { title: string; options: string[] };
		expect(payload.title.length).toBeLessThanOrEqual(257);
		expect(payload.options).toHaveLength(50);
		for (const option of payload.options) expect(option.length).toBeLessThanOrEqual(257);
		manager.cancelAll();
	});

	it("resolves the safe default on timeout and repeats pending requests", async () => {
		vi.useFakeTimers();
		try {
			const { manager, sent } = makeManager();
			const pending = manager.request("input", "Name?", { details: { placeholder: "type here" } });
			await Promise.resolve();
			manager.resendPending();
			expect(sent.filter((e) => e.type === "ui.request")).toHaveLength(2);
			vi.advanceTimersByTime(5000);
			await expect(pending).resolves.toMatchObject({ answered: false, cancelled: true, reason: "timeout" });
			expect(sent.at(-1)).toMatchObject({ type: "ui.resolved", payload: { reason: "timeout" } });
		} finally {
			vi.useRealTimers();
		}
	});

	it("races a terminal dialog with the web and aborts the terminal on first answer", async () => {
		const { manager, sent } = makeManager();
		let abortSignal: AbortSignal | undefined;
		let answerTerminal: (value: { confirmed: boolean } | { cancelled: true }) => void = () => {};
		const terminal = vi.fn((signal: AbortSignal) => {
			abortSignal = signal;
			return new Promise<{ confirmed?: boolean; cancelled?: boolean }>((resolve) => {
				answerTerminal = resolve;
			});
		});
		const pending = manager.request("confirm", "Continue?", { terminal });
		await Promise.resolve();
		expect(sent[0]?.payload).toMatchObject({ shared: true });
		const requestId = (sent[0]?.payload as { requestId: string }).requestId;
		manager.respond(requestId, { confirmed: true });
		await expect(pending).resolves.toMatchObject({ answered: true, confirmed: true });
		expect(abortSignal?.aborted).toBe(true);
		answerTerminal({ confirmed: false });
		expect(sent.filter((e) => e.type === "ui.resolved")).toHaveLength(1);

		const pending2 = manager.request("select", "Pick", {
			details: { options: ["a", "b"] },
			terminal: async () => ({ value: "b" }),
		});
		await expect(pending2).resolves.toMatchObject({ answered: true, cancelled: false, value: "b" });
	});

	it("cancels a pending prompt when its AbortSignal fires", async () => {
		const { manager, sent } = makeManager();
		const controller = new AbortController();
		const pending = manager.request("input", "Value?", { signal: controller.signal });
		controller.abort();
		await expect(pending).resolves.toMatchObject({ answered: false, cancelled: true, reason: "cancelled" });
		expect(sent.at(-1)).toMatchObject({ type: "ui.resolved", payload: { reason: "cancelled" } });
	});

	it("cancels immediately without a terminal dialog when the relay is down", async () => {
		const { manager, sent, warn } = makeManager(false);
		const pending = manager.request("confirm", "Sure?");
		await expect(pending).resolves.toMatchObject({ answered: false, cancelled: true, reason: "cancelled" });
		expect(sent).toHaveLength(0);
		expect(warn).not.toHaveBeenCalled();
	});
});
