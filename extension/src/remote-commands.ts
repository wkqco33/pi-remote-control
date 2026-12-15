/** Local pi `/remote` commands and the internal reload/new-session hooks. */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { RemoteBridge } from "./client/remote-bridge.js";
import { formatLogEntries, type RingLogger } from "./core/logger.js";
import { formatStatusReport } from "./core/status.js";

export const RELOAD_COMMAND = "remote-reload";
export const NEW_SESSION_COMMAND = "remote-new";

export function registerRemoteCommands(
	pi: ExtensionAPI,
	deps: { readonly bridge: () => RemoteBridge | null; readonly logger: RingLogger },
): void {
	const { bridge, logger } = deps;
	pi.registerCommand("remote", {
		description: "Control pi-remote-control relay connection (status, logs, disconnect, digest, auto, help)",
		handler: async (args, ctx) => {
			const [sub = "status", value] = args.trim().split(/\s+/).filter(Boolean);
			if (sub === "status" || sub === "doctor") {
				const current = bridge();
				if (!current) {
					ctx.ui.notify("remote-control: not initialized.", "warning");
					return;
				}
				ctx.ui.notify(formatStatusReport(current.statusSnapshot()), "info");
				return;
			}
			if (sub === "logs") {
				const count = value ? Number.parseInt(value, 10) : 25;
				const limit = Number.isFinite(count) && count > 0 ? count : 25;
				ctx.ui.notify(formatLogEntries(logger.recent(limit)), "info");
				return;
			}
			if (sub === "disconnect") {
				const count = bridge()?.disconnectAll() ?? 0;
				ctx.ui.notify(`remote-control: revoked ${count} paired client(s).`, "info");
				return;
			}
			if (sub === "digest") {
				await bridge()?.emitDigest();
				ctx.ui.notify("remote-control: digest pushed.", "info");
				return;
			}
			if (sub === "auto" && (value === "on" || value === "off")) {
				const current = bridge();
				if (!current) {
					ctx.ui.notify("remote-control: not initialized.", "warning");
					return;
				}
				current.setAutoApprove(value === "on", "local terminal");
				return;
			}
			ctx.ui.notify("Usage: /remote [status|doctor|logs [n]|digest|disconnect|auto on|auto off]", "info");
		},
	});

	// Only a command context can reload. The relay reaches it through /reload,
	// while other extension commands stay unavailable from the web.
	pi.registerCommand(RELOAD_COMMAND, {
		description: "Reload pi (used by the remote /reload command)",
		handler: async (_args, ctx) => {
			await ctx.reload();
		},
	});

	// Same reason: only a command context can replace the session.
	pi.registerCommand(NEW_SESSION_COMMAND, {
		description: "Start a new pi session (used by the remote /new command)",
		handler: async (_args, ctx) => {
			await ctx.newSession();
		},
	});
}
