/**
 * Bridges pi's shared `ctx.ui` dialog methods (confirm/select/input/editor) to
 * the web relay. pi hands every extension the same wrapped UI context object,
 * so replacing its dialog methods here lets other extensions (guards, etc.)
 * ask the browser without changing their code.
 */

import type { UiPromptKind } from "../core/protocol.js";
import type { UiPromptAnswer, UiPromptOutcome } from "./remote-prompts.js";

export interface UiDialogOptions {
	readonly signal?: AbortSignal;
	readonly timeout?: number;
}

/** The subset of pi's ExtensionUIContext this bridge intercepts. */
export interface UiDialogTarget {
	confirm(title: string, message: string, opts?: UiDialogOptions): Promise<boolean>;
	select(title: string, options: string[], opts?: UiDialogOptions): Promise<string | undefined>;
	input(title: string, placeholder?: string, opts?: UiDialogOptions): Promise<string | undefined>;
	editor(title: string, prefill?: string): Promise<string | undefined>;
}

export interface UiPromptRequest {
	(
		kind: UiPromptKind,
		title: string,
		options: {
			details?: { message?: string; options?: readonly string[]; placeholder?: string; prefill?: string };
			timeoutMs?: number;
			signal?: AbortSignal;
			terminal?: (signal: AbortSignal) => Promise<UiPromptAnswer>;
		},
	): Promise<UiPromptOutcome>;
}

export interface UiBridgeOptions {
	readonly mode: string;
	readonly remoteUiPrompt: "off" | "web" | "both";
	readonly request: UiPromptRequest;
	readonly warn?: (message: string, detail: string) => void;
}

const RESTORE_KEY = Symbol.for("pi-remote-control.uiBridgeRestores");

type RestoreMap = WeakMap<object, () => void>;

function restoreMap(): RestoreMap {
	const holder = globalThis as unknown as Record<symbol, RestoreMap | undefined>;
	if (!holder[RESTORE_KEY]) holder[RESTORE_KEY] = new WeakMap();
	return holder[RESTORE_KEY] as RestoreMap;
}

/**
 * Replaces dialog methods on the shared ui object. Returns a restore function
 * that puts the originals back; installing twice restores the previous wrapper
 * first so a reloaded extension does not stack bridges.
 */
export function installUiPromptBridge(ui: UiDialogTarget, options: UiBridgeOptions): () => void {
	if (options.remoteUiPrompt === "off") return () => {};
	if (
		typeof ui?.confirm !== "function" ||
		typeof ui?.select !== "function" ||
		typeof ui?.input !== "function" ||
		typeof ui?.editor !== "function"
	) {
		return () => {};
	}
	const restores = restoreMap();
	restores.get(ui)?.();

	const originalConfirm = ui.confirm;
	const originalSelect = ui.select;
	const originalInput = ui.input;
	const originalEditor = ui.editor;
	const showTerminal = options.mode === "tui" && options.remoteUiPrompt === "both";
	const terminalOptions = (opts: UiDialogOptions | undefined, signal: AbortSignal): UiDialogOptions => ({
		...(opts ?? {}),
		signal,
	});

	const confirm = async (
		title: string,
		message: string,
		opts?: UiDialogOptions,
	): Promise<boolean> => {
		if (opts?.signal?.aborted) return false;
		const outcome = await options.request("confirm", title, {
			details: { message },
			...(opts?.timeout !== undefined ? { timeoutMs: opts.timeout } : {}),
			...(opts?.signal ? { signal: opts.signal } : {}),
			...(showTerminal
				? {
						terminal: async (signal: AbortSignal) => ({
							confirmed: await originalConfirm.call(ui, title, message, terminalOptions(opts, signal)),
						}),
					}
				: {}),
		});
		return outcome.answered && !outcome.cancelled && outcome.confirmed === true;
	};

	const select = async (
		title: string,
		optionsList: string[],
		opts?: UiDialogOptions,
	): Promise<string | undefined> => {
		if (opts?.signal?.aborted) return undefined;
		const outcome = await options.request("select", title, {
			details: { options: optionsList },
			...(opts?.timeout !== undefined ? { timeoutMs: opts.timeout } : {}),
			...(opts?.signal ? { signal: opts.signal } : {}),
			...(showTerminal
				? {
						terminal: async (signal: AbortSignal) => {
							const value = await originalSelect.call(ui, title, optionsList, terminalOptions(opts, signal));
							return value === undefined ? { cancelled: true } : { value };
						},
					}
				: {}),
		});
		return outcome.answered && !outcome.cancelled ? outcome.value : undefined;
	};

	const input = async (
		title: string,
		placeholder?: string,
		opts?: UiDialogOptions,
	): Promise<string | undefined> => {
		if (opts?.signal?.aborted) return undefined;
		const outcome = await options.request("input", title, {
			details: { placeholder },
			...(opts?.timeout !== undefined ? { timeoutMs: opts.timeout } : {}),
			...(opts?.signal ? { signal: opts.signal } : {}),
			...(showTerminal
				? {
						terminal: async (signal: AbortSignal) => {
							const value = await originalInput.call(ui, title, placeholder, terminalOptions(opts, signal));
							return value === undefined ? { cancelled: true } : { value };
						},
					}
				: {}),
		});
		return outcome.answered && !outcome.cancelled ? outcome.value : undefined;
	};

	const editor = async (title: string, prefill?: string): Promise<string | undefined> => {
		// pi's editor() takes no options; the extra signal is ignored by the terminal implementation.
		const terminalEditor = originalEditor as unknown as (
			title: string,
			prefill?: string,
			opts?: UiDialogOptions,
		) => Promise<string | undefined>;
		const outcome = await options.request("editor", title, {
			details: { prefill },
			...(showTerminal
				? {
						terminal: async (signal: AbortSignal) => {
							const value = await terminalEditor.call(ui, title, prefill, { signal });
							return value === undefined ? { cancelled: true } : { value };
						},
					}
				: {}),
		});
		return outcome.answered && !outcome.cancelled ? outcome.value : undefined;
	};

	ui.confirm = confirm;
	ui.select = select;
	ui.input = input;
	ui.editor = (title: string, prefill?: string) => editor(title, prefill);

	const restore = () => {
		if (ui.confirm !== confirm) return;
		ui.confirm = originalConfirm;
		ui.select = originalSelect;
		ui.input = originalInput;
		ui.editor = originalEditor;
		restores.delete(ui);
	};
	restores.set(ui, restore);
	return restore;
}
