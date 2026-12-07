import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const LAUNCHER_BIN = fileURLToPath(new URL("../extension/bin/pi-remote-launcher.mjs", import.meta.url));
const PI_BIN = fileURLToPath(new URL("../extension/node_modules/.bin/pi", import.meta.url));
const EXTENSION_ENTRY = fileURLToPath(new URL("../extension/src/index.ts", import.meta.url));

function processExists(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		if (error.code === "ESRCH") return false;
		throw error;
	}
}

export async function checkRealPi({ port, base, token, page, waitFor, cleanups }) {
	const work = mkdtempSync(join(tmpdir(), "pi-smoke-real-"));
	cleanups.push(() => rmSync(work, { recursive: true, force: true }));
	const home = join(work, "home");
	const agentDir = join(home, ".pi", "agent");
	const project = join(work, "real-pi-project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(project);
	const cwd = realpathSync(project);
	const launcherConfig = join(work, "launcher.json");
	const remoteConfig = join(work, "remote-control.json");
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ extensions: [EXTENSION_ENTRY] }));
	writeFileSync(remoteConfig, JSON.stringify({
		serverUrl: `ws://127.0.0.1:${port}/ws/agent`,
		requirePairing: true,
	}));
	writeFileSync(launcherConfig, JSON.stringify({
		serverUrl: `ws://127.0.0.1:${port}/ws/launcher`,
		launcherId: "real-pi-smoke",
		roots: [cwd],
		piCommand: process.env.PI_SMOKE_PI_COMMAND || PI_BIN,
		autoPair: true,
		maxSessions: 1,
	}));

	// Use a dedicated process group so a failure or interrupt cannot orphan pi.
	const launcher = spawn(process.execPath, [LAUNCHER_BIN], {
		cwd,
		detached: true,
		env: {
			HOME: home,
			PATH: process.env.PATH,
			PI_CODING_AGENT_DIR: agentDir,
			PI_OFFLINE: "1",
			PI_REMOTE_CONFIG: remoteConfig,
			PI_REMOTE_LAUNCHER_CONFIG: launcherConfig,
			PI_REMOTE_SERVER_TOKEN: token,
		},
		stdio: ["ignore", "ignore", "pipe"],
	});
	let finished = false;
	cleanups.push(() => {
		if (!finished && launcher.pid) process.kill(-launcher.pid, "SIGKILL");
	});
	let stderr = "";
	launcher.stderr.on("data", (data) => { stderr = (stderr + data).slice(-4000); });
	launcher.on("error", (error) => { stderr = (stderr + String(error)).slice(-4000); });

	const ev = page.evaluate;
	const launchVisible = "!document.getElementById('btn-launch').classList.contains('hidden')";
	const launchResult = "document.getElementById('launch-message').textContent";
	const sessions = async () => {
		const response = await fetch(`${base}/api/sessions`, { headers: { Authorization: `Bearer ${token}` } });
		if (!response.ok) throw new Error(`GET /api/sessions returned ${response.status}`);
		return (await response.json()).sessions;
	};

	try {
		await waitFor("real launcher button", () => ev(launchVisible));
		await ev("document.getElementById('btn-launch').click()");
		if ((await ev("document.getElementById('launch-cwd').value")) !== cwd) {
			throw new Error("launch dialog did not select the configured root");
		}
		await ev("document.getElementById('btn-launch-start').click()");
		await waitFor("real pi launch result", () => ev("!document.getElementById('btn-launch-start').disabled"));
		const result = await ev(launchResult);
		const pid = Number(/^Started \(pid ([1-9]\d*)\)/.exec(result)?.[1]);
		if (!pid || !processExists(pid)) throw new Error(`pi did not start: ${result}`);
		const session = await waitFor("real pi agent registers", async () =>
			(await sessions()).find((item) => item.cwd === cwd && item.extensionVersion && !item.requirePairing),
		);
		const sessionVisible = `[...document.querySelectorAll('#session-list [data-session-id]')]
			.some((el) => el.dataset.sessionId === ${JSON.stringify(session.sessionId)})`;
		await waitFor("real pi appears in the sidebar", () => ev(sessionVisible));
		console.log("- browser launched real pi and listed its registered session");

		launcher.kill("SIGTERM");
		await waitFor("launcher exits", () => launcher.exitCode !== null || launcher.signalCode !== null);
		if (launcher.exitCode !== 0) throw new Error("launcher did not shut down cleanly");
		await waitFor("real pi exits", () => !processExists(pid));
		finished = true;
		await waitFor("real pi session and launcher disappear from browser", () =>
			ev(`!(${sessionVisible}) && !(${launchVisible})`),
		);
		console.log("- launcher shutdown stopped real pi and removed its session and launcher from the browser");
	} catch (error) {
		throw new Error(`${error.message}\nlauncher stderr: ${stderr}`, { cause: error });
	}
}
