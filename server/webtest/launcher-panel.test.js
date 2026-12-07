"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./harness.js");

const panel = load("launcher-panel.js").window.PiLauncherPanel;

const summary = (id, host, roots) => ({ launcherId: id, host, roots, version: "1", connectedAt: 1 });

test("reduce keeps well-formed launchers and tolerates bad input", () => {
  const out = panel.reduce([summary("a", "box", ["/w", 5, ""]), null, { host: "x" }, { launcherId: "" }]);
  assert.deepEqual(JSON.parse(JSON.stringify(out)), [{ launcherId: "a", host: "box", roots: ["/w"] }]);
  assert.equal(panel.reduce(undefined).length, 0);
  assert.equal(panel.reduce({}).length, 0);
});

test("choose keeps the selected launcher while it exists", () => {
  const list = panel.reduce([summary("a", "h1", ["/a"]), summary("b", "h2", ["/b"])]);
  assert.equal(panel.choose(list, "b").launcherId, "b");
  assert.equal(panel.choose(list, "gone").launcherId, "a");
  assert.equal(panel.choose(list, "").launcherId, "a");
  assert.equal(panel.choose([], "a"), null);
});

test("label and default cwd come from the launcher", () => {
  const [one, none] = panel.reduce([summary("a", "box", ["/w", "/x"]), summary("b", "", [])]);
  assert.equal(panel.optionLabel(one), "box (a)");
  assert.equal(panel.optionLabel(none), "b (b)");
  assert.equal(panel.defaultCwd(one), "/w");
  assert.equal(panel.defaultCwd(none), "");
  assert.equal(panel.defaultCwd(null), "");
});

test("request ids use randomUUID when available, else a valid fallback", () => {
  assert.equal(panel.newRequestId({ randomUUID: () => "u-1" }, 1, Math.random), "u-1");
  const id = panel.newRequestId(undefined, 1700000000000, () => 0.5);
  assert.match(id, /^[A-Za-z0-9._:-]{1,64}$/);
  assert.ok(panel.buildRequest("a", "/w", id));
});

test("buildRequest builds the envelope and validates fields", () => {
  assert.deepEqual(JSON.parse(JSON.stringify(panel.buildRequest("a", "/w", "r1"))), {
    type: "session.spawn",
    payload: { launcherId: "a", cwd: "/w", requestId: "r1" },
  });
  assert.equal(panel.buildRequest("", "/w", "r1"), null);
  assert.equal(panel.buildRequest("a", "", "r1"), null);
  assert.equal(panel.buildRequest("a", "/w\0", "r1"), null);
  assert.equal(panel.buildRequest("a", "x".repeat(1025), "r1"), null);
  assert.ok(panel.buildRequest("a", "x".repeat(1024), "r1"));
  assert.equal(panel.buildRequest("a", "/w", "bad id"), null);
  assert.equal(panel.buildRequest("a", "/w", "r".repeat(65)), null);
});

test("buildRequest limits cwd to 1024 UTF-8 bytes", () => {
  const cwd = "/" + "가".repeat(341);
  assert.equal(panel.buildRequest("a", cwd, "r1").payload.cwd, cwd);
  assert.equal(panel.buildRequest("a", cwd + "a", "r1"), null);
});

test("describeResult maps every code and falls back to the message", () => {
  assert.equal(panel.describeResult({ ok: true, pid: 42 }).text,
    "Started (pid 42) — it appears in the sidebar when it connects.");
  assert.equal(panel.describeResult({ ok: true }).ok, true);
  for (const code of Object.keys(panel.MESSAGES)) {
    const result = panel.describeResult({ ok: false, code, message: "raw" });
    assert.equal(result.ok, false);
    assert.equal(result.text, panel.MESSAGES[code]);
  }
  assert.equal(Object.keys(panel.MESSAGES).length, 9);
  assert.equal(panel.describeResult({ ok: false, code: "weird", message: "raw" }).text, "raw");
  assert.equal(panel.describeResult({ ok: false, code: "toString" }).text, "The launcher could not start pi.");
  assert.equal(panel.describeResult(undefined).ok, false);
});

test("pending request resolves once and ignores stale results", () => {
  const state = panel.createPending();
  assert.equal(panel.isPending(state), false);
  panel.begin(state, "r1", 100);
  assert.equal(panel.isPending(state), true);
  assert.equal(panel.resolve(state, { requestId: "other", ok: true }), null);
  assert.equal(panel.isPending(state), true);
  assert.equal(panel.resolve(state, { requestId: "r1", ok: false, code: "outside_roots" }).ok, false);
  assert.equal(panel.isPending(state), false);
  assert.equal(panel.resolve(state, { requestId: "r1", ok: true }), null);
  assert.equal(panel.resolve(state, undefined), null);
});

test("pending request expires after the timeout and then ignores late results", () => {
  const state = panel.createPending();
  assert.equal(panel.expire(state, 5), false);
  panel.begin(state, "r1", 1000);
  assert.equal(panel.expire(state, 1000 + panel.SPAWN_TIMEOUT_MS - 1), false);
  assert.equal(panel.isPending(state), true);
  assert.equal(panel.expire(state, 1000 + panel.SPAWN_TIMEOUT_MS), true);
  assert.equal(panel.isPending(state), false);
  assert.equal(panel.resolve(state, { requestId: "r1", ok: true }), null);
  assert.equal(panel.SPAWN_TIMEOUT_MS, 20000);
});
