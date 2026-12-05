(function (global) {
  "use strict";

  // "New session" button: a two-step inline confirm, then the same `/new` the
  // composer accepts. The relay later announces the replacement session, also
  // after a local /resume or /fork.

  const CONFIRM_MS = 4000;

  // Older extensions do not list `new`, so the button stays hidden for them.
  function supported(view) {
    return (view?.catalog?.commands || []).some((command) => command.name === "new");
  }

  function enabled(view, controllable) {
    return controllable && view.summary.state !== "busy";
  }

  function create() {
    return { armedAt: 0 };
  }

  function isArmed(state, now) {
    return state.armedAt > 0 && now - state.armedAt < CONFIRM_MS;
  }

  // First click arms the confirmation; a second click inside the window confirms.
  function press(state, now) {
    if (isArmed(state, now)) {
      state.armedAt = 0;
      return "send";
    }
    state.armedAt = now;
    return "armed";
  }

  function reset(state) {
    state.armedAt = 0;
  }

  function label(armed) {
    return armed ? "Confirm new session" : "New session";
  }

  // The session to follow, or "" when the replacement does not concern this browser.
  function followTarget(payload, activeId, lastId) {
    if (!payload?.to || !payload.from) return "";
    return activeId === payload.from || lastId === payload.from ? payload.to : "";
  }

  const NOTICES = {
    new: "Started a new session.",
    resume: "Resumed another session.",
    fork: "Forked the session.",
  };

  // Text for the system message shown in the followed session; unknown reasons read as /new.
  function notice(reason) {
    return Object.hasOwn(NOTICES, reason) ? NOTICES[reason] : NOTICES.new;
  }

  global.PiNewSession = { CONFIRM_MS, supported, enabled, create, isArmed, press, reset, label, followTarget, notice };
})(window);
