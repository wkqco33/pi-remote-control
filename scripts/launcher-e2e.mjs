// Launcher e2e: real Go relay <-> real pi-remote-launcher (built dist) <-> fake web client.
// The "pi" binary is a tiny shell script that records how it was started. Needs Node >= 22.
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const TOKEN = "launcher-e2e-token";
const SERVER_BIN = new URL("../bin/pi-remote-server", import.meta.url).pathname;
const LAUNCHER_BIN = new URL("../extension/bin/pi-remote-launcher.mjs", import.meta.url).pathname;

const cleanups = [];
const cleanup = () => {
	for (const fn of cleanups.reverse()) {
		try {
			fn();
		} catch {
			// best effort
		}
	}
	cleanups.length = 0;
};
process.on("exit", cleanup);
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => process.exit(130));

const step = (msg) => console.log(`- ${msg}`);
async function waitFor(what, predicate, timeoutMs = 10000) {
	const end = Date.now() + timeoutMs;
	while (Date.now() < end) {
		const value = await predicate();
		if (value) return value;
		await delay(50);
	}
	throw new Error(`timeout waiting for: ${what}`);
}
function freePort() {
	return new Promise((resolve, reject) => {
		const srv = createServer();
		srv.listen(0, "127.0.0.1", () => {
			const { port } = srv.address();
			srv.close(() => resolve(port));
		});
		srv.on("error", reject);
	});
}

if (!existsSync(join(LAUNCHER_BIN, "..", "..", "dist", "launcher", "main.js"))) {
	throw new Error("extension/dist is missing: run `npm --prefix extension run build` first");
}

const work = mkdtempSync(join(tmpdir(), "launcher-e2e-"));
cleanups.push(() => rmSync(work, { recursive: true, force: true }));
const home = join(work, "home");
const root = join(work, "root");
const project = join(root, "project");
const outside = join(work, "outside");
for (const dir of [home, project, outside]) mkdirSync(dir, { recursive: true });
symlinkSync(outside, join(root, "escape"));
const record = join(work, "pi-record.json");
const fakePi = join(work, "fake-pi.sh");
// Records cwd/args/PI_REMOTE_LAUNCHED, then blocks on stdin like pi's RPC mode.
writeFileSync(fakePi, `#!/bin/sh\nprintf '{"cwd":"%s","args":"%s","launched":"%s","pid":%s}' "$PWD" "$*" "$PI_REMOTE_LAUNCHED" "$$" > "${record}"\nexec cat >/dev/null\n`);
chmodSync(fakePi, 0o755);

const port = await freePort();
const relay = spawn(SERVER_BIN, ["--addr", `127.0.0.1:${port}`, "--token", TOKEN], { stdio: "ignore" });
cleanups.push(() => relay.kill("SIGKILL"));
await waitFor("relay health", async () => (await fetch(`http://127.0.0.1:${port}/healthz`).catch(() => null))?.ok);
step(`relay up on 127.0.0.1:${port}`);

const configPath = join(work, "launcher.json");
writeFileSync(configPath, JSON.stringify({ serverUrl: `ws://127.0.0.1:${port}/ws/launcher`, launcherId: "e2e-box", roots: [root], piCommand: fakePi, autoPair: true, maxSessions: 2 }));
const launcher = spawn(process.execPath, [LAUNCHER_BIN], {
	env: { ...process.env, HOME: home, PI_REMOTE_LAUNCHER_CONFIG: configPath, PI_REMOTE_SERVER_TOKEN: TOKEN },
	stdio: ["ignore", "ignore", "pipe"],
});
let launcherErr = "";
launcher.stderr.on("data", (d) => (launcherErr += d));
cleanups.push(() => launcher.kill("SIGKILL"));

const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/client`);
cleanups.push(() => ws.close());
const inbox = [];
ws.addEventListener("message", (ev) => inbox.push(JSON.parse(String(ev.data))));
await new Promise((resolve, reject) => {
	ws.addEventListener("open", resolve, { once: true });
	ws.addEventListener("error", () => reject(new Error("client websocket error")), { once: true });
});
ws.send(JSON.stringify({ type: "client.hello", payload: { clientId: "e2e-web", serverToken: TOKEN } }));
const launchers = async () =>
	inbox.findLast((e) => e.type === "launchers.update" || e.type === "client.welcome")?.payload?.launchers ?? [];
await waitFor(`launcher registered (launcher stderr: ${launcherErr})`, async () => (await launchers()).some((l) => l.launcherId === "e2e-box"));
step("launcher registered; web client sees it in launchers.update");

let n = 0;
async function spawnRequest(cwd) {
	const requestId = `req-${++n}`;
	ws.send(JSON.stringify({ type: "session.spawn", payload: { launcherId: "e2e-box", cwd, requestId } }));
	return waitFor(`spawn.result ${requestId}`, async () => inbox.find((e) => e.type === "spawn.result" && e.payload.requestId === requestId), 8000).then((e) => e.payload);
}

const bad = [
	["relative path", "project", "invalid_cwd"],
	["outside the root", outside, "outside_roots"],
	["symlink escape", join(root, "escape"), "outside_roots"],
	["dot-dot traversal", join(project, "..", "..", "outside"), "outside_roots"],
	["missing folder", join(root, "nope"), "invalid_cwd"],
];
for (const [name, cwd, code] of bad) {
	const result = await spawnRequest(cwd);
	if (result.ok || result.code !== code) throw new Error(`${name}: expected ${code}, got ${JSON.stringify(result)}`);
}
step("relative, outside-root, symlink-escape, traversal and missing paths are all refused with the right code");
if (existsSync(record)) throw new Error("a refused request still started a process");

const ok = await spawnRequest(project);
if (!ok.ok || !ok.pid) throw new Error(`spawn failed: ${JSON.stringify(ok)}`);
await waitFor("fake pi recorded its start", () => existsSync(record) && readFileSync(record, "utf8").endsWith("}"));
const seen = JSON.parse(readFileSync(record, "utf8"));
if (seen.cwd !== realpathSync(project) || seen.args !== "--mode rpc" || seen.launched !== "1") {
	throw new Error(`unexpected child start: ${JSON.stringify(seen)}`);
}
try {
	process.kill(seen.pid, 0);
} catch {
	throw new Error("the spawned process is not running (stdin must stay open)");
}
step(`spawned pid ${ok.pid} in the project dir with --mode rpc and PI_REMOTE_LAUNCHED=1, still running`);

launcher.kill("SIGTERM");
await waitFor("launcher exits", () => launcher.exitCode !== null || launcher.signalCode !== null, 8000);
await waitFor("child stopped with the launcher", () => {
	try {
		process.kill(seen.pid, 0);
		return false;
	} catch {
		return true;
	}
}, 8000);
step("stopping the launcher stops its children");
await waitFor("launcher unregistered", async () => !(await launchers()).some((l) => l.launcherId === "e2e-box"));
step("relay drops the launcher from the list");
console.log("LAUNCHER E2E PASSED");
process.exit(0);
