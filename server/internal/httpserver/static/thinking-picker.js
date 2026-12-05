(function (global) {
  "use strict";

  // Thinking-level dropdown in the top bar. Changing it sends the same
  // `/thinking <level>` command the composer accepts. pi clamps a level to what
  // the model supports, so the agent may report a different level than requested.

  function levels(catalog, current) {
    const list = catalog?.thinkingLevels || [];
    if (!list.length) return [];
    return current && !list.includes(current) ? [current, ...list] : [...list];
  }

  // Any finished `/thinking` ends the pending choice: on success the state that
  // follows shows the level pi actually applied, which clamping can make differ.
  function commandResult(view, payload) {
    if (payload?.command === "thinking") view.thinkingPending = "";
  }

  function settle(view) {
    if (view.thinkingPending && view.summary?.thinkingLevel === view.thinkingPending) view.thinkingPending = "";
  }

  function render(select, view, enabled) {
    if (!view?.summary) {
      select.replaceChildren();
      select.disabled = true;
      return;
    }
    settle(view);
    const current = view.summary.thinkingLevel || "";
    const list = levels(view.catalog, current);
    select.replaceChildren(...(list.length ? list : [current || "Thinking"]).map((level) => {
      const option = document.createElement("option");
      option.value = list.length ? level : "";
      option.textContent = level;
      return option;
    }));
    select.value = view.thinkingPending || current;
    // Agents that predate the feature report no level, so there is nothing to show.
    select.hidden = !current && !list.length;
    select.disabled = !enabled || list.length === 0 || Boolean(view.thinkingPending);
  }

  // Returns the command to send for a user choice, or "" when nothing should be sent.
  function choose(view, value) {
    if (!view?.summary || !value || view.thinkingPending || value === view.summary.thinkingLevel) return "";
    view.thinkingPending = value;
    return "/thinking " + value;
  }

  global.PiThinkingPicker = { levels, settle, commandResult, render, choose };
})(window);
