(function (global) {
  "use strict";

  // Pending extension UI dialogs (confirm/select/input/editor) per session view.
  // The agent owns timeout defaults; the view only tracks what is still waiting.

  function add(view, { ts, payload = {} }) {
    if (!payload.requestId) return;
    if (!Array.isArray(view.uiPrompts)) view.uiPrompts = [];
    const expiresAt = (ts || Date.now()) + (payload.timeoutMs || 300000);
    if (expiresAt <= Date.now()) return;
    resolve(view, payload.requestId);
    view.uiPrompts.push({ ...payload, expiresAt });
  }

  function resolve(view, requestId) {
    if (!Array.isArray(view.uiPrompts)) return;
    view.uiPrompts = view.uiPrompts.filter((item) => item.requestId !== requestId);
  }

  function current(view) {
    return (view?.uiPrompts || []).find((item) => item.expiresAt > Date.now()) || null;
  }

  function respond(view, requestId, response, send) {
    if (!send(view, "ui.response", { requestId, ...response })) return false;
    resolve(view, requestId);
    return true;
  }

  global.PiUiPrompt = { add, resolve, current, respond };
})(window);
