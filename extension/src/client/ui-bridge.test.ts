import { describe, expect, it, vi } from "vitest";
import type { UiPromptAnswer, UiPromptOutcome } from "./remote-prompts.js";
import { installUiPromptBridge, type UiDialogTarget } from "./ui-bridge.js";

function fakeUi() {
	const calls: string[] = [];
	const ui: UiDialogTarget = {
		confirm: async (title: string) => {
			calls.push(`confirm:${title}`);
			return true;
		},
		select: async (title: string) => {
			calls.push(`select:${title}`);
			return "local";
		},
		input: async (title: string) => {
			calls.push(`input:${title}`);
			return "typed";
		},
		editor: async (title: string) => {
			calls.push(`editor:${title}`);
			return "edited";
		},
	};
	return { ui, calls };
}

function makeRequester(respond: (kind: string, title: string, options: any) => Promise<UiPromptOutcome>) {
	return vi.fn((kind: string, title: string, options: any) => respond(kind, title, options));
}

describe("installUiPromptBridge", () => {
	it("routes dialogs to the web when no terminal UI exists", async () => {
		const { ui, calls } = fakeUi();
		const request = makeRequester(async (kind) => {
			if (kind === "confirm") return { answered: true, cancelled: false, confirmed: false, reason: "user" };
			if (kind === "select") return { answered: true, cancelled: false, value: "web", reason: "user" };
			return { answered: true, cancelled: false, value: "from-web", reason: "user" };
		});
		const restore = installUiPromptBridge(ui, { mode: "rpc", remoteUiPrompt: "both", request });
		await expect(ui.confirm("Run?", "details")).resolves.toBe(false);
		await expect(ui.select("Pick", ["a", "b"])).resolves.toBe("web");
		await expect(ui.input("Name?", "hint")).resolves.toBe("from-web");
		await expect(ui.editor("Edit", "prefill")).resolves.toBe("from-web");
		expect(calls).toEqual([]);
		expect(request).toHaveBeenCalledWith("confirm", "Run?", expect.objectContaining({ details: { message: "details" } }));
		expect(request).toHaveBeenCalledWith(
			"input",
			"Name?",
			expect.objectContaining({ details: { placeholder: "hint" } }),
		);
		restore();
		await expect(ui.confirm("Run?", "details")).resolves.toBe(true);
		expect(calls).toEqual(["confirm:Run?"]);
	});

	it("shows a local terminal dialog alongside the web in TUI both mode", async () => {
		const { ui, calls } = fakeUi();
		const request = makeRequester((_kind, _title, options) => {
			const terminal = options.terminal as (signal: AbortSignal) => Promise<UiPromptAnswer>;
			return terminal(new AbortController().signal).then((answer) => ({
				answered: !answer.cancelled,
				cancelled: answer.cancelled === true,
				...(answer.confirmed === undefined ? {} : { confirmed: answer.confirmed }),
				reason: "user" as const,
			}));
		});
		const restore = installUiPromptBridge(ui, { mode: "tui", remoteUiPrompt: "both", request });
		await expect(ui.confirm("Delete?", "sure?")).resolves.toBe(true);
		expect(calls).toEqual(["confirm:Delete?"]);
		expect(request.mock.calls[0]?.[2]).toMatchObject({ details: { message: "sure?" } });
		restore();
	});

	it("stays out of the way when bridging is off", async () => {
		const { ui, calls } = fakeUi();
		const request = makeRequester(async () => ({ answered: false, cancelled: true, reason: "cancelled" }));
		const restore = installUiPromptBridge(ui, { mode: "tui", remoteUiPrompt: "off", request });
		await expect(ui.confirm("Local?", "x")).resolves.toBe(true);
		expect(calls).toEqual(["confirm:Local?"]);
		expect(request).not.toHaveBeenCalled();
		restore();
	});

	it("does not stack wrappers when installed twice", async () => {
		const { ui } = fakeUi();
		const first = makeRequester(async () => ({ answered: true, cancelled: false, confirmed: true, reason: "user" }));
		const second = makeRequester(async () => ({ answered: true, cancelled: false, confirmed: false, reason: "user" }));
		const restoreFirst = installUiPromptBridge(ui, { mode: "rpc", remoteUiPrompt: "web", request: first });
		installUiPromptBridge(ui, { mode: "rpc", remoteUiPrompt: "web", request: second });
		await expect(ui.confirm("Twice?", "x")).resolves.toBe(false);
		expect(first).not.toHaveBeenCalled();
		expect(second).toHaveBeenCalledTimes(1);
		restoreFirst();
		await expect(ui.confirm("Twice?", "x")).resolves.toBe(false);
	});
});
