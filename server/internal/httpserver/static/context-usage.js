(function (global) {
  "use strict";

  // Context-window usage badge in the top bar. Pure formatting; no DOM access.

  const WARN_PERCENT = 80;
  const number = new Intl.NumberFormat("en-US");

  // Returns { text, title, warn } or null when the session reports no usage.
  function format(usage) {
    if (!usage || !(usage.contextWindow > 0)) return null;
    const total = number.format(usage.contextWindow);
    if (typeof usage.percent !== "number" || typeof usage.tokens !== "number") {
      return { text: "ctx –", title: `Unknown / ${total} tokens (recalculated after the next response)`, warn: false };
    }
    return {
      text: `ctx ${Math.round(usage.percent)}%`,
      title: `${number.format(usage.tokens)} / ${total} tokens`,
      warn: usage.percent >= WARN_PERCENT,
    };
  }

  function render(badge, summary) {
    const info = format(summary?.contextUsage);
    badge.hidden = !info;
    if (!info) return;
    badge.textContent = info.text;
    badge.title = info.title;
    badge.classList.toggle("is-warn", info.warn);
  }

  global.PiContextUsage = { WARN_PERCENT, format, render };
})(window);
