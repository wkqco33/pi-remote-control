"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./harness.js");

const catalog = { models: ["acme/small", "acme/large", "other/small"] };
const picker = () => load("model-picker.js");
// Option elements of a select, whether or not they sit inside provider groups.
const optionTexts = (select) => select.children.flatMap((child) => (child.tag === "optgroup" ? child.children : [child])).map((o) => o.textContent);

test("currentRef prefers modelRef, then a unique catalog match", () => {
  const { window } = picker();
  assert.equal(window.PiModelPicker.currentRef({ modelRef: "acme/small", model: "small" }, catalog), "acme/small");
  assert.equal(window.PiModelPicker.currentRef({ model: "large" }, catalog), "acme/large");
  assert.equal(window.PiModelPicker.currentRef({ model: "small" }, catalog), "");
  assert.equal(window.PiModelPicker.currentRef({ model: "large" }, null), "");
  assert.equal(window.PiModelPicker.currentRef(undefined, catalog), "");
});

test("options adds a missing current model and is empty without a catalog", () => {
  const { window } = picker();
  assert.deepEqual(Array.from(window.PiModelPicker.options(catalog, "acme/large")), catalog.models);
  assert.deepEqual(Array.from(window.PiModelPicker.options(catalog, "x/new")), ["x/new", ...catalog.models]);
  assert.deepEqual(Array.from(window.PiModelPicker.options(null, "x/new")), []);
});

test("render fills the select and disables it while a change is pending", () => {
  const { window, element } = picker();
  const select = element("select");
  const view = { summary: { modelRef: "acme/small" }, catalog };
  window.PiModelPicker.render(select, view, true);
  assert.deepEqual(optionTexts(select), catalog.models);
  assert.equal(select.value, "acme/small");
  assert.equal(select.disabled, false);

  assert.equal(window.PiModelPicker.choose(view, "acme/large"), "/model acme/large");
  window.PiModelPicker.render(select, view, true);
  assert.equal(select.value, "acme/large");
  assert.equal(select.disabled, true);

  view.summary = { modelRef: "acme/large" };
  window.PiModelPicker.render(select, view, true);
  assert.equal(view.modelPending, "");
  assert.equal(select.disabled, false);
});

test("render disables the select when uncontrollable or without models", () => {
  const { window, element } = picker();
  const select = element("select");
  window.PiModelPicker.render(select, { summary: { modelRef: "acme/small" }, catalog }, false);
  assert.equal(select.disabled, true);
  window.PiModelPicker.render(select, { summary: { model: "small" } }, true);
  assert.equal(select.disabled, true);
  assert.deepEqual(optionTexts(select), ["small"]);
});

test("choose ignores the current model and repeated picks", () => {
  const { window } = picker();
  const view = { summary: { modelRef: "acme/small" }, catalog };
  assert.equal(window.PiModelPicker.choose(view, "acme/small"), "");
  assert.equal(window.PiModelPicker.choose(view, ""), "");
  assert.equal(window.PiModelPicker.choose(view, "acme/large"), "/model acme/large");
  assert.equal(window.PiModelPicker.choose(view, "other/small"), "");
});

test("pending choice survives a successful result and settles on the reported model", () => {
  const { window } = picker();
  const view = { summary: { model: "small", modelRef: "acme/small" }, catalog, modelPending: "acme/large" };
  window.PiModelPicker.commandResult(view, { command: "model", ok: true });
  assert.equal(view.modelPending, "acme/large");
  window.PiModelPicker.commandResult(view, { command: "model", ok: false });
  assert.equal(view.modelPending, "");

  // Older agents report only the bare id.
  const legacy = { summary: { model: "large" }, catalog, modelPending: "acme/large" };
  window.PiModelPicker.settle(legacy);
  assert.equal(legacy.modelPending, "");
});

test("groups keep the order in which each provider first appears", () => {
  const { window } = picker();
  const groups = window.PiModelPicker.groups(["b/one", "a/one", "b/two", "bare"]);
  assert.deepEqual(Array.from(groups.map((g) => g.provider)), ["b", "a", ""]);
  assert.deepEqual(Array.from(groups[0].refs), ["b/one", "b/two"]);
});

test("render puts models into one optgroup per provider, current model included", () => {
  const { window, element } = picker();
  const select = element("select");
  const view = { summary: { modelRef: "x/new" }, catalog };
  window.PiModelPicker.render(select, view, true);
  assert.deepEqual(select.children.map((g) => [g.tag, g.label]), [["optgroup", "x"], ["optgroup", "acme"], ["optgroup", "other"]]);
  assert.deepEqual(select.children[0].children.map((o) => o.value), ["x/new"]);
  assert.deepEqual(select.children[1].children.map((o) => o.value), ["acme/small", "acme/large"]);
  assert.equal(select.value, "x/new");
});
