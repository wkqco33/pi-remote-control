(function (global) {
  "use strict";

  // Color theme selection. Loaded synchronously in <head> so the stored theme is
  // on <html data-theme> before the first paint. "system" follows the OS setting.

  const STORAGE_KEY = "pi_remote_theme";
  const THEMES = [
    { id: "system", label: "System" },
    { id: "light", label: "Light" },
    { id: "dark", label: "Dark" },
    { id: "slate", label: "Slate" },
    { id: "ocean", label: "Ocean" },
    { id: "sepia", label: "Sepia" },
    { id: "github-dark", label: "GitHub Dark" },
    { id: "high-contrast", label: "High contrast" },
  ];
  const IDS = new Set(THEMES.map((theme) => theme.id));

  function normalize(choice) {
    return IDS.has(choice) ? choice : "system";
  }

  // The data-theme value for a choice: "system" becomes light or dark.
  function resolve(choice, prefersDark) {
    const id = normalize(choice);
    if (id !== "system") return id;
    return prefersDark ? "dark" : "light";
  }

  function readStored(storage) {
    try {
      return normalize(storage?.getItem(STORAGE_KEY));
    } catch {
      return "system"; // storage blocked (privacy mode): fall back to the OS setting.
    }
  }

  function writeStored(storage, choice) {
    try {
      storage?.setItem(STORAGE_KEY, normalize(choice));
    } catch {
      // Not persisted; the choice still applies to this page.
    }
  }

  function render(select, choice) {
    select.replaceChildren(...THEMES.map((theme) => {
      const option = global.document.createElement("option");
      option.value = theme.id;
      option.textContent = theme.label;
      return option;
    }));
    select.value = normalize(choice);
  }

  function start() {
    const doc = global.document;
    const root = doc?.documentElement;
    if (!root) return;
    const storage = global.localStorage;
    const media = global.matchMedia?.("(prefers-color-scheme: dark)");
    let choice = readStored(storage);
    const apply = () => {
      root.dataset.theme = resolve(choice, Boolean(media?.matches));
      root.dataset.themeChoice = choice;
    };
    apply();
    media?.addEventListener?.("change", () => { if (choice === "system") apply(); });
    // Another tab changed the theme.
    global.addEventListener?.("storage", (event) => {
      if (event.key !== STORAGE_KEY) return;
      choice = normalize(event.newValue);
      apply();
      const select = doc.getElementById("theme-select");
      if (select) select.value = choice;
    });
    doc.addEventListener("DOMContentLoaded", () => {
      const select = doc.getElementById("theme-select");
      if (!select) return;
      render(select, choice);
      select.addEventListener("change", () => {
        choice = normalize(select.value);
        writeStored(storage, choice);
        apply();
      });
    });
  }

  global.PiTheme = { STORAGE_KEY, THEMES, normalize, resolve, readStored, writeStored, render };
  start();
})(window);
