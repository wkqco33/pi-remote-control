"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { load } = require("./harness.js");

const theme = () => load("theme.js").window.PiTheme;
const css = readFileSync(join(__dirname, "..", "internal", "httpserver", "static", "styles.css"), "utf8");

test("resolve maps system to the OS scheme and keeps explicit themes", () => {
  const { resolve, normalize } = theme();
  assert.equal(resolve("system", true), "dark");
  assert.equal(resolve("system", false), "light");
  assert.equal(resolve("sepia", true), "sepia");
  assert.equal(resolve("bogus", true), "dark");
  assert.equal(normalize(null), "system");
  assert.equal(normalize("github-dark"), "github-dark");
});

test("stored choice survives bad values and blocked storage", () => {
  const { readStored, writeStored, STORAGE_KEY } = theme();
  const data = new Map();
  const storage = { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v) };
  writeStored(storage, "ocean");
  assert.equal(data.get(STORAGE_KEY), "ocean");
  assert.equal(readStored(storage), "ocean");
  data.set(STORAGE_KEY, "<script>");
  assert.equal(readStored(storage), "system");
  const blocked = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); } };
  assert.equal(readStored(blocked), "system");
  assert.doesNotThrow(() => writeStored(blocked, "dark"));
});

test("render lists every theme and selects the choice", () => {
  const { window, element } = load("theme.js");
  const select = element("select");
  window.PiTheme.render(select, "github-dark");
  assert.deepEqual(select.children.map((o) => o.value), Array.from(window.PiTheme.THEMES, (t) => t.id));
  assert.equal(select.value, "github-dark");
});

// --- WCAG contrast of the theme tokens in styles.css ---

function tokenBlock(selector) {
  const start = css.indexOf(selector + " {");
  assert.ok(start >= 0, `missing ${selector}`);
  const body = css.slice(start, css.indexOf("}", start));
  return Object.fromEntries([...body.matchAll(/--([\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
}

function palette(id) {
  const base = tokenBlock(":root");
  return id === "light" ? base : { ...base, ...tokenBlock(`:root[data-theme="${id}"]`) };
}

function luminance(hex) {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  assert.ok(m, `not a #rrggbb color: ${hex}`);
  const [r, g, b] = [0, 2, 4].map((i) => {
    const c = parseInt(m[1].slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const SURFACES = ["canvas", "sidebar", "surface", "raised", "selected"];
// [foreground, backgrounds, minimum ratio]. Text needs 4.5:1, UI boundaries 3:1.
const PAIRS = [
  ["text", SURFACES, 4.5],
  ["muted", SURFACES, 4.5],
  ["accent", ["canvas", "sidebar", "surface", "selected"], 4.5],
  ["on-primary", ["primary", "primary-hover"], 4.5],
  ["negative", ["canvas", "surface", "negative-bg"], 4.5],
  ["warning", ["surface", "warning-bg"], 4.5],
  ["tok-keyword", ["raised"], 4.5],
  ["tok-string", ["raised"], 4.5],
  ["tok-number", ["raised"], 4.5],
  ["input-border", ["surface", "sidebar"], 3],
  ["focus", ["canvas", "surface"], 3],
];

for (const { id } of load("theme.js").window.PiTheme.THEMES.filter((t) => t.id !== "system")) {
  test(`theme ${id} meets WCAG AA contrast`, () => {
    const colors = palette(id);
    const failures = [];
    for (const [fg, backgrounds, min] of PAIRS) {
      // The high-contrast theme holds text to AAA.
      const need = id === "high-contrast" && min === 4.5 ? 7 : min;
      for (const bg of backgrounds) {
        const ratio = contrast(colors[fg], colors[bg]);
        if (ratio < need) failures.push(`${fg} on ${bg}: ${ratio.toFixed(2)} < ${need}`);
      }
    }
    assert.deepEqual(failures, []);
  });
}
