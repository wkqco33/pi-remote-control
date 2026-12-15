/** `pi-remote-launcher` entry: wires config, spawner and relay client, and handles signals. */

import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { LauncherClient } from "./client.js";
import { loadLauncherConfig, resolveLauncherToken } from "./config.js";
import { createStderrLogger } from "./log.js";
import { createSpawner } from "./spawner.js";

const HELP = `pi-remote-launcher - start pi sessions on this machine on request from the web relay

Usage: pi-remote-launcher [--help] [--version]

Reads ~/.pi/agent/remote-launcher.json (override with PI_REMOTE_LAUNCHER_CONFIG).
Required: "roots", a non-empty list of absolute directories sessions may start in.
Optional: serverUrl, tokenEnv, tokenFile, launcherId, piCommand, autoPair, maxSessions,
          reconnectBaseMs, reconnectMaxMs.
The relay token is read from the env var named by tokenEnv (default PI_REMOTE_SERVER_TOKEN)
or from tokenFile. Logs go to stderr; child logs to ~/.pi/agent/remote-launcher/logs/.
`;

export function packageVersion(): string {
	try {
		const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version?: unknown };
		return typeof pkg.version === "string" ? pkg.version.slice(0, 64) : "unknown";
	} catch {
		return "unknown";
	}
}

/** Runs until SIGINT/SIGTERM or replacement; resolves with the process exit code. */
export async function main(argv: readonly string[]): Promise<number> {
	if (argv.includes("--help") || argv.includes("-h")) {
		process.stdout.write(HELP);
		return 0;
	}
	if (argv.includes("--version") || argv.includes("-v")) {
		process.stdout.write(`${packageVersion()}\n`);
		return 0;
	}
	if (argv.length > 0) {
		process.stderr.write(`unknown argument: ${argv[0]}\n${HELP}`);
		return 2;
	}

	const logger = createStderrLogger();
	const loaded = await loadLauncherConfig();
	if (!loaded.ok) {
		logger.error("invalid launcher config", { path: loaded.path, error: loaded.error });
		return 1;
	}
	const { config } = loaded;
	for (const warning of loaded.warnings) logger.warn(warning, { path: loaded.path });

	const tokenWarnings: string[] = [];
	const token = await resolveLauncherToken(config, process.env, tokenWarnings);
	for (const warning of tokenWarnings) logger.warn(warning);
	if (!token) {
		logger.error("relay token not found", { tokenEnv: config.tokenEnv, tokenFile: config.tokenFile });
		return 1;
	}

	const spawner = createSpawner({ config, logger });
	let exitCode = 0;
	let finish: () => void = () => {};
	const done = new Promise<void>((resolve) => (finish = resolve));
	const client = new LauncherClient({
		config,
		token,
		host: hostname().slice(0, 253),
		version: packageVersion(),
		onSpawn: (cwd) => spawner.start(cwd),
		onReplaced: () => {
			logger.error("replaced by another launcher with the same id", { launcherId: config.launcherId });
			exitCode = 1;
			finish();
		},
		logger,
	});

	const onSignal = (signal: string) => {
		logger.info("shutting down", { signal });
		finish();
	};
	process.once("SIGINT", () => onSignal("SIGINT"));
	process.once("SIGTERM", () => onSignal("SIGTERM"));

	logger.info("launcher starting", { launcherId: config.launcherId, roots: config.roots.length, autoPair: config.autoPair });
	client.start();
	await done;
	client.stop();
	await spawner.shutdown();
	return exitCode;
}
