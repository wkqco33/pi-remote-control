"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./harness.js");

const newSession = load("new-session.js").window.PiNewSession;

test("supported only when the catalog lists the new command", () => {
  const view = (commands) => ({ catalog: { commands } });
  assert.equal(newSession.supported(view([{ name: "compact" }, { name: "new" }])), true);
  assert.equal(newSession.supported(view([{ name: "compact" }])), false);
  assert.equal(newSession.supported({}), false);
  assert.equal(newSession.supported(undefined), false);
});

test("enabled needs a controllable, non-busy session", () => {
  const view = (state) => ({ summary: { state } });
  assert.equal(newSession.enabled(view("idle"), true), true);
  assert.equal(newSession.enabled(view("busy"), true), false);
  assert.equal(newSession.enabled(view("idle"), false), false);
});

test("second press inside the window confirms; a late one re-arms", () => {
  const state = newSession.create();
  assert.equal(newSession.isArmed(state, 100), false);
  assert.equal(newSession.press(state, 100), "armed");
  assert.equal(newSession.isArmed(state, 100 + newSession.CONFIRM_MS - 1), true);
  assert.equal(newSession.press(state, 100 + newSession.CONFIRM_MS - 1), "send");
  assert.equal(newSession.isArmed(state, 200), false);

  assert.equal(newSession.press(state, 1000), "armed");
  assert.equal(newSession.isArmed(state, 1000 + newSession.CONFIRM_MS), false);
  assert.equal(newSession.press(state, 1000 + newSession.CONFIRM_MS), "armed");
});

test("reset disarms and the label follows the state", () => {
  const state = newSession.create();
  newSession.press(state, 5);
  newSession.reset(state);
  assert.equal(newSession.isArmed(state, 6), false);
  assert.equal(newSession.label(false), "New session");
  assert.equal(newSession.label(true), "Confirm new session");
});

test("follows a replacement only for the viewed or last selected session", () => {
  const payload = { from: "a", to: "b" };
  assert.equal(newSession.followTarget(payload, "a", ""), "b");
  assert.equal(newSession.followTarget(payload, null, "a"), "b");
  assert.equal(newSession.followTarget(payload, "c", "c"), "");
  assert.equal(newSession.followTarget({ from: "a" }, "a", "a"), "");
  assert.equal(newSession.followTarget(undefined, "a", "a"), "");
});

test("notice words the replacement by reason and defaults to a new session", () => {
  assert.equal(newSession.notice("new"), "Started a new session.");
  assert.equal(newSession.notice("resume"), "Resumed another session.");
  assert.equal(newSession.notice("fork"), "Forked the session.");
  assert.equal(newSession.notice(undefined), "Started a new session.");
  assert.equal(newSession.notice("toString"), "Started a new session.");
});
