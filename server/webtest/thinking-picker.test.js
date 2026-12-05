"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./harness.js");

const catalog = { thinkingLevels: ["off", "low", "high"] };
const picker = () => load("thinking-picker.js");

test("render lists the catalog levels and disables the select while a change is pending", () => {
  const { window, element } = picker();
  const select = element("select");
  const view = { summary: { thinkingLevel: "low" }, catalog };
  window.PiThinkingPicker.render(select, view, true);
  assert.deepEqual(select.children.map((o) => o.value), catalog.thinkingLevels);
  assert.equal(select.value, "low");
  assert.equal(select.disabled, false);
  assert.equal(select.hidden, false);

  assert.equal(window.PiThinkingPicker.choose(view, "high"), "/thinking high");
  window.PiThinkingPicker.render(select, view, true);
  assert.equal(select.value, "high");
  assert.equal(select.disabled, true);
});

test("render is hidden for agents without a level and disabled when uncontrollable", () => {
  const { window, element } = picker();
  const select = element("select");
  window.PiThinkingPicker.render(select, { summary: {} }, true);
  assert.equal(select.hidden, true);
  window.PiThinkingPicker.render(select, { summary: { thinkingLevel: "low" }, catalog }, false);
  assert.equal(select.disabled, true);
  window.PiThinkingPicker.render(select, undefined, true);
  assert.equal(select.disabled, true);
});

test("levels adds a current level missing from the catalog", () => {
  const { window } = picker();
  assert.deepEqual(Array.from(window.PiThinkingPicker.levels(catalog, "xhigh")), ["xhigh", ...catalog.thinkingLevels]);
  assert.deepEqual(Array.from(window.PiThinkingPicker.levels(null, "low")), []);
});

test("choose ignores the current level and repeated picks", () => {
  const { window } = picker();
  const view = { summary: { thinkingLevel: "low" }, catalog };
  assert.equal(window.PiThinkingPicker.choose(view, "low"), "");
  assert.equal(window.PiThinkingPicker.choose(view, ""), "");
  assert.equal(window.PiThinkingPicker.choose(view, "high"), "/thinking high");
  assert.equal(window.PiThinkingPicker.choose(view, "off"), "");
});

test("any thinking result clears the pending choice, even when pi clamped the level", () => {
  const { window } = picker();
  for (const ok of [true, false]) {
    const view = { summary: { thinkingLevel: "low" }, catalog, thinkingPending: "high" };
    window.PiThinkingPicker.commandResult(view, { command: "model", ok });
    assert.equal(view.thinkingPending, "high");
    window.PiThinkingPicker.commandResult(view, { command: "thinking", ok });
    assert.equal(view.thinkingPending, "");
  }
});

test("pending settles when the agent reports the requested level", () => {
  const { window } = picker();
  const view = { summary: { thinkingLevel: "high" }, catalog, thinkingPending: "high" };
  window.PiThinkingPicker.settle(view);
  assert.equal(view.thinkingPending, "");
});
