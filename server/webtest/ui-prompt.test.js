"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./harness.js");

function setup() {
  const { window } = load("approval.js", "ui-prompt.js", "notify.js");
  const sent = [];
  const send = (_view, type, payload) => sent.push({ type, ...payload }) > 0;
  const view = { summary: {}, approvals: [], uiPrompts: [], localAuto: false };
  return { uiPrompt: window.PiUiPrompt, approvals: window.PiApproval, notifier: window.PiNotifier, view, send, sent };
}

const request = (requestId, extra = {}) => ({
  ts: Date.now(),
  payload: { requestId, kind: "confirm", title: "Run rm -rf?", timeoutMs: 60000, ...extra },
});

test("queues UI prompts once and drops resolved or expired ones", () => {
  const { uiPrompt, view } = setup();
  uiPrompt.add(view, request("a"));
  uiPrompt.add(view, request("b"));
  uiPrompt.add(view, request("a"));
  uiPrompt.add(view, { ts: Date.now() - 10_000, payload: { requestId: "old", kind: "confirm", timeoutMs: 5_000 } });
  assert.equal(view.uiPrompts.length, 2);
  assert.equal(uiPrompt.current(view).requestId, "b");
  uiPrompt.resolve(view, "b");
  assert.equal(uiPrompt.current(view).requestId, "a");
});

test("sends a ui.response with the browser answer", () => {
  const { uiPrompt, view, send, sent } = setup();
  uiPrompt.add(view, request("a"));
  assert.equal(uiPrompt.respond(view, "a", { confirmed: true }, send), true);
  assert.deepEqual(sent, [{ type: "ui.response", requestId: "a", confirmed: true }]);
  assert.equal(uiPrompt.current(view), null);
});

test("sends cancelled for a dismissed prompt", () => {
  const { uiPrompt, view, send, sent } = setup();
  uiPrompt.add(view, request("a", { kind: "select", options: ["x", "y"] }));
  assert.equal(uiPrompt.respond(view, "a", { cancelled: true }, send), true);
  assert.deepEqual(sent, [{ type: "ui.response", requestId: "a", cancelled: true }]);
});

test("notifier reports waiting UI prompts when no approval is pending", () => {
  const { uiPrompt, approvals, notifier, view } = setup();
  uiPrompt.add(view, request("a"));
  const autoView = { summary: { autoApprove: true }, approvals: [], uiPrompts: [...view.uiPrompts] };
  const found = notifier.waiting([view, autoView, { summary: {}, approvals: [], uiPrompts: [] }], approvals, uiPrompt);
  assert.deepEqual(
    Array.from(found, (entry) => [entry.request.requestId, entry.kind]),
    [["a", "prompt"], ["a", "prompt"]],
  );
});
