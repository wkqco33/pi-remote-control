// Browser smoke test: system Chrome (CDP) <-> real Go relay <-> fake agents.
// No dependencies; needs Node >= 22 (global WebSocket and fetch).
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const TOKEN = "smoke-secret-token";
const SERVER_BIN = new URL("../bin/pi-remote-server", import.meta.url).pathname;
const MODELS = ["acme/small", "acme/large", "other/x"];

const cleanups = [];
let cleaned = false;
function cleanup() {
	if (cleaned) return;
	cleaned = true;
	for (const fn of cleanups.reverse()) {
		try {
			fn();
		} catch {
			// best effort
		}
	}
}
process.on("exit", cleanup);
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => process.exit(130));

async function waitFor(what, predicate, timeoutMs = 10000) {
	const end = Date.now() + timeoutMs;
	let last;
	while (Date.now() < end) {
		try {
			last = await predicate();
			if (last) return last;
		} catch (err) {
			last = err;
		}
		await delay(100);
	}
	throw new Error(`timeout waiting for: ${what}${last instanceof Error ? ` (${last.message})` : ""}`);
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

async function startRelay() {
	const port = await freePort();
	const proc = spawn(SERVER_BIN, ["--addr", `127.0.0.1:${port}`, "--token", TOKEN], { stdio: ["ignore", "ignore", "pipe"] });
	let stderr = "";
	proc.stderr.on("data", (d) => (stderr += d));
	cleanups.push(() => proc.kill("SIGKILL"));
	const base = `http://127.0.0.1:${port}`;
	await waitFor("relay health", async () => (await fetch(`${base}/healthz`)).ok, 5000).catch((e) => {
		throw new Error(`${e.message}\nrelay stderr: ${stderr}`);
	});
	return { port, base };
}

// Fake pi agent speaking the wire protocol. Records every prompt.send text.
async function fakeAgent(port, { sessionId, sessionName, previousSessionId, modelRef = "acme/small" }) {
	const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/agent`);
	cleanups.push(() => ws.close());
	const agent = { ws, prompts: [], model: modelRef };
	const send = (type, payload, clientId) => ws.send(JSON.stringify({ type, sessionId, ...(clientId && { clientId }), payload }));
	agent.send = send;
	ws.addEventListener("message", (ev) => {
		const env = JSON.parse(String(ev.data));
		if (env.type === "history.request") {
			send("history.snapshot", { items: [{ role: "assistant", text: `hello from ${sessionId}` }] }, env.clientId);
		} else if (env.type === "commands.request") {
			send(
				"commands.snapshot",
				{
					commands: [
						{ name: "new", source: "builtin" },
						{ name: "model", source: "builtin" },
					],
					models: MODELS,
					thinkingLevels: ["off", "low", "high"],
				},
				env.clientId,
			);
		} else if (env.type === "prompt.send") {
			agent.prompts.push(env.payload.text);
		}
	});
	await new Promise((resolve, reject) => {
		ws.addEventListener("open", resolve, { once: true });
		ws.addEventListener("error", () => reject(new Error("agent websocket error")), { once: true });
	});
	send("agent.hello", {
		serverToken: TOKEN,
		sessionId,
		sessionName,
		...(previousSessionId && { previousSessionId }),
		host: "smoke-host",
		cwd: "/tmp/smoke",
		model: modelRef.split("/")[1],
		modelRef,
		state: "idle",
		requirePairing: false,
		protocolVersion: 1,
	});
	return agent;
}

function findChrome() {
	const candidates = [process.env.CHROME_BIN, "google-chrome", "chromium", "chromium-browser"].filter(Boolean);
	return candidates.find((bin) => spawnSync(bin, ["--version"], { stdio: "ignore" }).status === 0);
}

async function launchChrome(bin) {
	const dir = mkdtempSync(join(tmpdir(), "pi-smoke-chrome-"));
	const args = ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${dir}`, "--no-first-run", "--no-default-browser-check", "about:blank"];
	if (process.env.CI) args.push("--no-sandbox");
	const proc = spawn(bin, args, { stdio: ["ignore", "ignore", "pipe"] });
	cleanups.push(() => {
		proc.kill("SIGKILL");
		rmSync(dir, { recursive: true, force: true });
	});
	const wsUrl = await new Promise((resolve, reject) => {
		let buf = "";
		proc.stderr.on("data", (d) => {
			buf += d;
			const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
			if (m) resolve(m[1]);
		});
		proc.on("exit", (code) => reject(new Error(`chrome exited early (code ${code}): ${buf}`)));
		setTimeout(() => reject(new Error(`chrome did not report a DevTools port: ${buf}`)), 15000);
	});
	return new URL(wsUrl).port;
}

// Minimal CDP page session: send(method, params) plus a log of console errors.
async function openPage(devtoolsPort, url) {
	const target = await (await fetch(`http://127.0.0.1:${devtoolsPort}/json/new?about:blank`, { method: "PUT" })).json();
	const ws = new WebSocket(target.webSocketDebuggerUrl);
	cleanups.push(() => ws.close());
	await new Promise((resolve, reject) => {
		ws.addEventListener("open", resolve, { once: true });
		ws.addEventListener("error", () => reject(new Error("cdp websocket error")), { once: true });
	});
	let nextId = 1;
	const pending = new Map();
	const errors = [];
	ws.addEventListener("message", (ev) => {
		const msg = JSON.parse(String(ev.data));
		if (msg.id && pending.has(msg.id)) {
			const { resolve, reject } = pending.get(msg.id);
			pending.delete(msg.id);
			msg.error ? reject(new Error(`${msg.error.message}`)) : resolve(msg.result);
		} else if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") {
			errors.push(msg.params.args.map((a) => a.value ?? a.description ?? "").join(" "));
		} else if (msg.method === "Runtime.exceptionThrown") {
			const d = msg.params.exceptionDetails;
			errors.push(d.exception?.description || d.text);
		}
	});
	const send = (method, params = {}) =>
		new Promise((resolve, reject) => {
			const id = nextId++;
			pending.set(id, { resolve, reject });
			ws.send(JSON.stringify({ id, method, params }));
		});
	await send("Runtime.enable");
	await send("Page.enable");
	// Evaluate an expression (awaiting promises) and return its JSON value.
	const evaluate = async (expression) => {
		const res = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
		if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
		return res.result.value;
	};
	const navigate = async (to) => {
		await send("Page.navigate", { url: to });
		await waitFor("page load", async () => (await evaluate("document.readyState")) === "complete");
	};
	await navigate(url);
	return { evaluate, navigate, errors };
}

function step(msg) {
	console.log(`- ${msg}`);
}

async function run() {
	const chrome = findChrome();
	if (!chrome) {
		console.log("SKIP: no Chrome found");
		process.exit(process.env.SMOKE_REQUIRE_BROWSER === "1" ? 1 : 0);
	}
	const { port, base } = await startRelay();
	step(`relay up on ${base}`);
	const agent1 = await fakeAgent(port, { sessionId: "smoke-1", sessionName: "smoke-one" });
	await waitFor("relay lists smoke-1", async () => {
		const res = await fetch(`${base}/api/sessions`, { headers: { Authorization: `Bearer ${TOKEN}` } });
		return (await res.json()).sessions?.some((s) => s.sessionId === "smoke-1");
	});

	const devtoolsPort = await launchChrome(chrome);
	const page = await openPage(devtoolsPort, `${base}/`);
	const ev = page.evaluate;
	const q = (sel, expr) => ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); return e ? (${expr}) : null; })()`);

	// Sign in through the same endpoint the UI form uses, then reload.
	const status = await ev(
		`fetch('/api/browser-auth', {method:'POST', headers:{Authorization:'Bearer ${TOKEN}'}, credentials:'same-origin'}).then(r => r.status)`,
	);
	if (status !== 204) throw new Error(`browser-auth returned ${status}`);
	await page.navigate(`${base}/`);
	await waitFor("active session smoke-one with 3 models", async () => {
		const state = await q("#model-select", "({title: document.getElementById('active-session-title').textContent, n: e.options.length, value: e.value, disabled: e.disabled})");
		return state && state.title === "smoke-one" && state.n === 3 && state.value === "acme/small" && !state.disabled;
	});
	step("signed in; session active; model select enabled with 3 models (acme/small)");

	// Model change.
	await ev(`(() => { const s = document.getElementById('model-select'); s.value = 'acme/large'; s.dispatchEvent(new Event('change', {bubbles: true})); })()`);
	await waitFor("agent receives /model acme/large", () => agent1.prompts.includes("/model acme/large"));
	agent1.send("command.result", { command: "model", ok: true, message: "Model set to acme/large" });
	agent1.send("session.state", { state: "idle", model: "large", modelRef: "acme/large" });
	await waitFor("model select shows acme/large and is enabled", async () => {
		const s = await q("#model-select", "({value: e.value, disabled: e.disabled})");
		return s && s.value === "acme/large" && !s.disabled;
	});
	step("model change sent as /model acme/large and applied");

	// New session: two-step confirm.
	const btn = await q("#btn-new-session", "({hidden: e.hidden, disabled: e.disabled, label: e.textContent})");
	if (!btn || btn.hidden || btn.disabled) throw new Error(`new-session button not usable: ${JSON.stringify(btn)}`);
	await ev("document.getElementById('btn-new-session').click()");
	await waitFor("new-session button armed", async () => (await q("#btn-new-session", "e.textContent")) !== btn.label);
	await delay(300);
	if (agent1.prompts.includes("/new")) throw new Error("/new was sent after only one click");
	await ev("document.getElementById('btn-new-session').click()");
	await waitFor("agent receives /new", () => agent1.prompts.includes("/new"));
	step("new-session needs two clicks, then sends /new");

	// Simulate pi replacing the session.
	agent1.send("command.result", { command: "new", ok: true, message: "New session started" });
	agent1.ws.close();
	const agent2 = await fakeAgent(port, { sessionId: "smoke-2", sessionName: "smoke-two", previousSessionId: "smoke-1" });
	cleanups.push(() => agent2.ws.close());
	await waitFor("UI switches to smoke-two", async () => (await ev("document.getElementById('active-session-title').textContent")) === "smoke-two");
	await waitFor("'Started a new session.' notice in timeline", () =>
		ev(`document.getElementById('timeline').textContent.includes('Started a new session.') && document.getElementById('timeline').textContent.includes('hello from smoke-2')`),
	);
	step("UI followed to smoke-two and shows the new-session notice");

	// Theme: choose GitHub Dark, check the tokens apply, then survive a reload.
	const themeState = `({n: document.getElementById('theme-select').options.length, value: document.getElementById('theme-select').value, theme: document.documentElement.dataset.theme, canvas: getComputedStyle(document.documentElement).getPropertyValue('--canvas').trim()})`;
	const initialTheme = await ev(themeState);
	if (initialTheme.n !== 8 || initialTheme.value !== "system" || !["light", "dark"].includes(initialTheme.theme)) {
		throw new Error(`unexpected initial theme state: ${JSON.stringify(initialTheme)}`);
	}
	await ev(`(() => { const s = document.getElementById('theme-select'); s.value = 'github-dark'; s.dispatchEvent(new Event('change', {bubbles: true})); })()`);
	const chosen = await ev(themeState);
	if (chosen.theme !== "github-dark" || chosen.canvas !== "#0d1117") throw new Error(`theme not applied: ${JSON.stringify(chosen)}`);
	await page.navigate(`${base}/`);
	await waitFor("theme persists after reload", async () => {
		const s = await ev(themeState);
		return s.theme === "github-dark" && s.value === "github-dark";
	});
	await ev(`(() => { const s = document.getElementById('theme-select'); s.value = 'system'; s.dispatchEvent(new Event('change', {bubbles: true})); })()`);
	step("theme select applies GitHub Dark, persists across reload, and returns to system");

	if (page.errors.length) throw new Error(`browser console errors:\n${page.errors.join("\n")}`);
	step("no console errors");
}

const timer = setTimeout(() => {
	console.error("FAIL: overall timeout (60s)");
	process.exit(1);
}, 60000);
timer.unref();

const started = Date.now();
try {
	await run();
	console.log(`SMOKE PASSED in ${((Date.now() - started) / 1000).toFixed(1)}s`);
} catch (err) {
	console.error(`SMOKE FAILED: ${err.message}`);
	process.exitCode = 1;
} finally {
	cleanup();
}
process.exit(process.exitCode ?? 0);
