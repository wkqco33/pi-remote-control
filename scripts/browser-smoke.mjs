// Browser smoke test: system Chrome (CDP) <-> real Go relay <-> fake agents and launcher.
// No dependencies; needs Node >= 22 (global WebSocket and fetch).
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { checkRealPi } from "./real-pi-smoke.mjs";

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

// Fake pi agent speaking the wire protocol. Records prompts and approval responses.
async function fakeAgent(port, { sessionId, sessionName, previousSessionId, modelRef = "acme/small" }) {
	const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/agent`);
	cleanups.push(() => ws.close());
	const agent = { ws, prompts: [], approvals: [], model: modelRef, history: [{ role: "assistant", text: `hello from ${sessionId}` }] };
	const send = (type, payload, clientId) => ws.send(JSON.stringify({ type, sessionId, ...(clientId && { clientId }), payload }));
	agent.send = send;
	ws.addEventListener("message", (ev) => {
		const env = JSON.parse(String(ev.data));
		if (env.type === "history.request") {
			send("history.snapshot", { items: agent.history }, env.clientId);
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
		} else if (env.type === "approval.response") {
			agent.approvals.push(env.payload);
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

async function fakeLauncher(port) {
	const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/launcher`);
	cleanups.push(() => ws.close());
	const launcherId = "smoke-launcher";
	const requests = [];
	const send = (env) => ws.send(JSON.stringify(env));
	ws.addEventListener("message", (ev) => {
		const env = JSON.parse(String(ev.data));
		if (env.type === "session.spawn") requests.push(env);
	});
	await new Promise((resolve, reject) => {
		ws.addEventListener("open", resolve, { once: true });
		ws.addEventListener("error", () => reject(new Error("launcher websocket error")), { once: true });
	});
	send({ type: "launcher.hello", payload: { launcherId, host: "smoke-host", roots: ["/tmp"], serverToken: TOKEN, protocolVersion: 1 } });
	return {
		ws,
		requests,
		reply({ clientId, payload: { requestId } }) {
			send({ type: "spawn.result", clientId, payload: { requestId, launcherId, ok: true, pid: 42 } });
		},
	};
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
	return { send, evaluate, navigate, errors };
}

function step(msg) {
	console.log(`- ${msg}`);
}

async function checkLauncherDialog(port, page, agent) {
	const launcher = await fakeLauncher(port);
	const ev = page.evaluate;
	const visible = `!document.getElementById('btn-launch').classList.contains('hidden')`;
	const dialogOpen = `document.getElementById('launch-dialog').open`;
	const message = `document.getElementById('launch-message').textContent`;
	await waitFor("launcher button appears", () => ev(visible));
	await ev(`document.getElementById('btn-launch').click()`);
	if (!(await ev(dialogOpen))) throw new Error("launcher dialog did not open");
	await ev(`(() => {
		document.getElementById('launch-cwd').value = '/' + '가'.repeat(341) + 'a';
		document.getElementById('btn-launch-start').click();
	})()`);
	if (!(await ev(`${message}.includes('1024 UTF-8 bytes')`))) throw new Error("missing path byte limit feedback");
	await ev(`(() => {
		document.getElementById('launch-cwd').value = '/tmp/smoke';
		document.getElementById('btn-launch-start').click();
	})()`);
	const request = await waitFor("launcher receives start request", () => launcher.requests[0]);
	if (request.payload.cwd !== "/tmp/smoke") throw new Error("launcher received a different folder");
	agent.send("session.state", { state: "busy" });
	await waitFor("busy state reaches browser", () => ev(`!document.getElementById('btn-abort').disabled`));
	if (!(await ev(`${visible} && ${dialogOpen}`))) throw new Error("session state hid the launcher or closed its dialog");

	// An agent can register before the launcher reports that its child started.
	const started = await fakeAgent(port, { sessionId: "launched", sessionName: "launched-session" });
	const listed = (name) => ev(`document.getElementById('session-list').textContent.includes(${JSON.stringify(name)})`);
	await waitFor("launched session listed before spawn result", () => listed("launched-session"));
	launcher.reply(request);
	await waitFor("successful launch is reported", () => ev(`${message}.includes('Started (pid 42)')`));

	const other = await fakeAgent(port, { sessionId: "unrelated", sessionName: "unrelated-session" });
	await waitFor("unrelated session listed after spawn result", () => listed("unrelated-session"));
	if (!(await ev(`${visible} && ${dialogOpen} && ${message}.includes('Started (pid 42)')`))) {
		throw new Error("session list update cleared the launch result");
	}
	await ev(`document.getElementById('btn-launch-cancel').click()`);
	if (await ev(dialogOpen)) throw new Error("Close did not dismiss the launch dialog");
	started.ws.close();
	other.ws.close();
	launcher.ws.close();
	agent.send("session.state", { state: "idle" });
	await waitFor("launcher goes offline and active agent returns to idle", () =>
		ev(`!(${visible}) && document.getElementById('btn-abort').disabled`),
	);
	step("launcher dialog survives session changes, validates path bytes, and keeps the start result visible");
}

async function checkTopbar(page) {
	for (const width of [320, 900, 1440]) {
		await page.send("Emulation.setDeviceMetricsOverride", { width, height: 800, deviceScaleFactor: 1, mobile: false });
		await waitFor(`topbar viewport resizes to ${width}px`, () => page.evaluate(`innerWidth === ${width}`));
		const layout = await page.evaluate(`(() => {
			const bar = document.querySelector('.topbar');
			const bounds = bar.getBoundingClientRect();
			const controls = [...bar.querySelectorAll('h1, button, select, .context-badge')].filter((el) => el.getClientRects().length);
			return {
				overflow: document.documentElement.scrollWidth > innerWidth || bar.scrollWidth > bar.clientWidth,
				outside: controls.filter((el) => {
					const rect = el.getBoundingClientRect();
					return !rect.width || rect.left < bounds.left - 1 || rect.right > bounds.right + 1;
				}).map((el) => el.id),
			};
		})()`);
		if (layout.overflow || layout.outside.length) throw new Error(`topbar at ${width}px: ${JSON.stringify(layout)}`);
	}
	await page.send("Emulation.clearDeviceMetricsOverride");
	step("topbar controls fit at 320px, 900px, and 1440px");
}

async function run() {
	const realPi = process.env.SMOKE_REAL_PI === "1";
	const chrome = findChrome();
	if (!chrome) {
		console.log("SKIP: no Chrome found");
		process.exit(realPi || process.env.SMOKE_REQUIRE_BROWSER === "1" ? 1 : 0);
	}
	const { port, base } = await startRelay();
	step(`relay up on ${base}`);
	const agent1 = realPi ? null : await fakeAgent(port, { sessionId: "smoke-1", sessionName: "smoke-one" });
	if (agent1) {
		await waitFor("relay lists smoke-1", async () => {
			const res = await fetch(`${base}/api/sessions`, { headers: { Authorization: `Bearer ${TOKEN}` } });
			return (await res.json()).sessions?.some((s) => s.sessionId === "smoke-1");
		});
	}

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
	if (realPi) {
		await checkRealPi({ port, base, token: TOKEN, page, waitFor, cleanups });
		if (page.errors.length) throw new Error(`browser console errors:\n${page.errors.join("\n")}`);
		return;
	}
	await waitFor("active session smoke-one with 3 models", async () => {
		const state = await q("#model-select", "({title: document.getElementById('active-session-title').textContent, n: e.options.length, value: e.value, disabled: e.disabled})");
		return state && state.title === "smoke-one" && state.n === 3 && state.value === "acme/small" && !state.disabled;
	});
	step("signed in; session active; model select enabled with 3 models (acme/small)");
	await checkLauncherDialog(port, page, agent1);
	agent1.send("session.state", { contextUsage: { tokens: 9000, contextWindow: 12000, percent: 75 } });
	await waitFor("context usage badge is visible", () => q("#context-badge", "!e.hidden"));
	await checkTopbar(page);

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

	const toolCallId = "smoke-bash";
	const command = "printf '<tag>\\n'\n  git status --short";
	const requestId = "smoke-approval";
	agent2.send("approval.request", { requestId, toolCallId, toolName: "bash", command, shared: true, timeoutMs: 60000 });
	await waitFor("shared approval displays plain command text and terminal option", async () =>
		(await q("#approval-command", "e.checkVisibility() && !e.children.length && e.textContent")) === command &&
		(await q("#approval-shared", "e.checkVisibility() && e.textContent.includes('pi terminal')")),
	);
	await q("#btn-approve-tool", "e.click()");
	await waitFor("agent receives shared approval from browser", () =>
		agent2.approvals.some((approval) => approval.requestId === requestId && approval.approved === true),
	);
	await waitFor("approval banner closes after browser response", () => q("#approval-banner", "!e.checkVisibility()"));

	const terminalRequestId = "smoke-terminal-approval";
	agent2.send("approval.request", { requestId: terminalRequestId, toolCallId, toolName: "bash", shared: true, timeoutMs: 60000 });
	await waitFor("second shared approval", () => q("#approval-banner", "e.checkVisibility()"));
	agent2.send("approval.resolved", { requestId: terminalRequestId, approved: true, reason: "user" });
	await waitFor("approval banner closes after terminal response", () => q("#approval-banner", "!e.checkVisibility()"));
	step("shared approvals display their command and can resolve through either channel");

	const showBashCommand = async () => {
		const selector = `[data-tool-call-id="${toolCallId}"] .tool-command`;
		await waitFor("Bash command starts collapsed", async () =>
			(await q(selector, "!e.closest('details').open && !e.checkVisibility() && e.children.length === 0 && e.textContent")) === command,
		);
		await q(".tool-group > summary", "e.click()");
		await waitFor("expanded Bash command preserves text and status", async () =>
			(await q(selector, "e.checkVisibility() && e.textContent")) === command &&
			(await q(".tool-card-status", "e.textContent")) === "Done · 12 ms",
		);
	};
	agent2.send("tool.start", { toolCallId, toolName: "bash", command });
	agent2.send("tool.end", { toolCallId, toolName: "bash", isError: false, durationMs: 12 });
	await showBashCommand();
	step("live Bash command starts collapsed and expands");
	agent2.history.push({ role: "tool", text: "bash", toolCallId, command, status: "done", durationMs: 12 });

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
	await showBashCommand();
	step("Bash commands expand during live updates and after session history reload");
	await ev(`(() => { const s = document.getElementById('theme-select'); s.value = 'system'; s.dispatchEvent(new Event('change', {bubbles: true})); })()`);
	step("theme select applies GitHub Dark, persists across reload, and returns to system");

	const launcher = await fakeLauncher(port);
	await waitFor("launcher visible before sign-out", () => q("#btn-launch", `!e.classList.contains('hidden')`));
	await ev(`document.getElementById('btn-auth-settings').click(); document.getElementById('btn-sign-out').click()`);
	await waitFor("launcher hidden after sign-out", () => q("#btn-launch", `e.classList.contains('hidden')`));
	launcher.ws.close();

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
