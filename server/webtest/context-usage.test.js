"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./harness.js");

const { window, element } = load("context-usage.js");
const usage = window.PiContextUsage;

test("format shows a rounded percent with grouped token counts", () => {
  assert.deepEqual({ ...usage.format({ tokens: 60000, contextWindow: 200000, percent: 30.4 }) },
    { text: "ctx 30%", title: "60,000 / 200,000 tokens", warn: false });
});

test("format warns from 80 percent", () => {
  assert.equal(usage.format({ tokens: 1, contextWindow: 10, percent: 79.9 }).warn, false);
  assert.equal(usage.format({ tokens: 8, contextWindow: 10, percent: 80 }).warn, true);
});

test("format shows a dash right after compaction and nothing without usage", () => {
  const unknown = usage.format({ tokens: null, contextWindow: 200000, percent: null });
  assert.equal(unknown.text, "ctx –");
  assert.equal(unknown.warn, false);
  assert.match(unknown.title, /200,000/);
  assert.equal(usage.format(undefined), null);
  assert.equal(usage.format({ tokens: 1, contextWindow: 0, percent: 1 }), null);
});

test("render hides the badge without usage and toggles the warning class", () => {
  const badge = element("span");
  usage.render(badge, {});
  assert.equal(badge.hidden, true);
  usage.render(badge, { contextUsage: { tokens: 90, contextWindow: 100, percent: 90 } });
  assert.equal(badge.hidden, false);
  assert.equal(badge.textContent, "ctx 90%");
  assert.equal(badge.classList.contains("is-warn"), true);
  usage.render(badge, { contextUsage: { tokens: 10, contextWindow: 100, percent: 10 } });
  assert.equal(badge.classList.contains("is-warn"), false);
});
