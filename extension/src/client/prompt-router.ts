/** Turns web input into agent prompts or slash command runs. */

import type { RemoteControlConfig } from "../config.js";
import { buildCommandCatalog, routeSlashInput, THINKING_LEVELS, type BuiltinCommandName } from "../core/commands.js";
import type { DeliverMode, PromptImage, WireEnvelope } from "../core/protocol.js";
import { redactSecrets } from "../core/redact.js";
import { runBuiltinCommand, type CommandResult } from "./command-handler.js";
import { Maintenance } from "./maintenance.js";
import type { RemoteHost } from "./remote-bridge.js";

export interface PromptRouterOptions {
	readonly config: RemoteControlConfig;
	readonly host: RemoteHost;
	readonly send: (envelope: WireEnvelope) => boolean;
	/** Called after a built-in command, which may change the model or busy state. */
	readonly onCommandSettled: () => void;
}

export class PromptRouter {
	private readonly options: PromptRouterOptions;
	private builtinRunning = false;
	private readonly maintenance: Maintenance;

	constructor(options: PromptRouterOptions) {
		this.options = options;
		this.maintenance = new Maintenance(options.config, options.host);
	}

	async submit(clientId: string, text: string, deliverAs?: DeliverMode, images?: readonly PromptImage[]): Promise<void> {
		const { host } = this.options;
		const route = routeSlashInput(text, text.startsWith("/") ? host.listCommands() : []);
		if (route.kind === "reject") {
			this.emitResult(route.name, { ok: false, message: route.reason });
			return;
		}
		if (route.kind === "builtin") {
			await this.runBuiltin(clientId, route.name, route.args, Boolean(images?.length));
			return;
		}
		const { accepted, dropped } = this.acceptImages(images);
		if (dropped > 0) {
			const maxMb = this.options.config.maxImageBytes / (1024 * 1024);
			const limitLabel = Number.isInteger(maxMb) ? String(maxMb) : maxMb.toFixed(1);
			const msg = `Excluded ${dropped} image(s) exceeding limits (max ${this.options.config.maxImages} images, ${limitLabel}MB each).`;
			if (!route.text.trim() && accepted.length === 0) {
				this.emitResult("image", { ok: false, message: msg });
				return;
			}
			this.emitResult("image", { ok: true, message: msg });
		}
		host.sendPrompt(route.text, {
			...(route.kind === "expand" ? { expandPromptTemplates: true } : {}),
			...(deliverAs ? { deliverAs } : {}),
			...(accepted.length > 0 ? { images: accepted } : {}),
		});
	}

	sendCatalog(clientId: string): void {
		const { host } = this.options;
		const maintenance = this.options.config.remoteUpdate !== "off";
		const commands = buildCommandCatalog(host.listCommands(), { maintenance }).map((command) =>
			command.description ? { ...command, description: redactSecrets(command.description) } : command,
		);
		this.options.send({
			type: "commands.snapshot",
			sessionId: host.sessionId,
			clientId,
			ts: host.now(),
			payload: { commands, models: host.listModels(), thinkingLevels: THINKING_LEVELS },
		});
	}

	private async runBuiltin(clientId: string, name: BuiltinCommandName, args: string, hasImages: boolean): Promise<void> {
		if (hasImages) {
			this.emitResult(name, { ok: false, message: `/${name} does not accept images.` });
			return;
		}
		if (this.builtinRunning) {
			this.emitResult(name, { ok: false, message: "Another command is still running." });
			return;
		}
		if (name === "new") {
			if (args) {
				this.emitResult(name, { ok: false, message: "Usage: /new" });
			} else if (!this.options.host.isIdle()) {
				this.emitResult(name, { ok: false, message: "Wait for the current work to finish, or abort it, before /new." });
			} else {
				// Replacing the session drops the connection, so the result goes out first.
				this.emitResult(name, { ok: true, message: "Starting a new session." });
				this.options.host.newSession();
			}
			return;
		}
		if (name === "reload") {
			const result = this.maintenance.prepareReload(args);
			this.emitResult(name, result);
			if (result.ok) this.maintenance.reload();
			return;
		}
		this.builtinRunning = true;
		try {
			const result =
				name === "update"
					? await this.maintenance.update(clientId, args)
					: await runBuiltinCommand(this.options.host, name, args);
			this.emitResult(name, result);
		} catch (error) {
			this.emitResult(name, { ok: false, message: `/${name} failed: ${error instanceof Error ? error.message : String(error)}` });
		} finally {
			this.builtinRunning = false;
			this.options.onCommandSettled();
		}
	}

	private acceptImages(images: readonly PromptImage[] = []): { accepted: PromptImage[]; dropped: number } {
		const { maxImages, maxImageBytes } = this.options.config;
		const maxEncodedPerImage = Math.ceil(maxImageBytes / 3) * 4;
		const maxEncodedTotal = maxEncodedPerImage * maxImages;
		const accepted: PromptImage[] = [];
		let encodedTotal = 0;
		for (const image of images.slice(0, maxImages)) {
			if (image.data.length > maxEncodedPerImage || encodedTotal + image.data.length > maxEncodedTotal) continue;
			accepted.push(image);
			encodedTotal += image.data.length;
		}
		return { accepted, dropped: images.length - accepted.length };
	}

	private emitResult(command: string, result: CommandResult): void {
		const { host } = this.options;
		this.options.send({
			type: "command.result",
			sessionId: host.sessionId,
			ts: host.now(),
			payload: { command, ok: result.ok, message: redactSecrets(result.message) },
		});
	}
}
