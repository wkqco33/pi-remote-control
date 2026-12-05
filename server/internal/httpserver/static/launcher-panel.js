(function (global) {
  "use strict";

  // "New pi session" dialog: asks a connected launcher daemon to start pi in a folder.
  // The pure helpers below are unit-tested; create() holds the DOM wiring.

  const SPAWN_TIMEOUT_MS = 20000;
  const ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;
  const MAX_CWD = 1024;

  const MESSAGES = {
    launcher_offline: "The launcher is not connected.",
    launcher_busy: "The launcher is busy. Try again in a moment.",
    rate_limited: "Too many start requests. Wait a minute and try again.",
    invalid_request: "The request was rejected as invalid.",
    invalid_cwd: "That folder does not exist or is not an absolute path.",
    outside_roots: "That folder is outside the roots this launcher allows.",
    limit_reached: "The launcher is already running its maximum number of sessions.",
    spawn_failed: "pi could not be started on that machine.",
    exited_early: "pi exited right after starting.",
  };

  // Keeps only well-formed launcher summaries.
  function reduce(launchers) {
    if (!Array.isArray(launchers)) return [];
    return launchers
      .filter((item) => item && typeof item.launcherId === "string" && item.launcherId)
      .map((item) => ({
        launcherId: item.launcherId,
        host: typeof item.host === "string" ? item.host : "",
        roots: Array.isArray(item.roots) ? item.roots.filter((root) => typeof root === "string" && root) : [],
      }));
  }

  // The selected launcher if it still exists, otherwise the first one.
  function choose(launchers, selectedId) {
    return launchers.find((item) => item.launcherId === selectedId) || launchers[0] || null;
  }

  function optionLabel(launcher) {
    return `${launcher.host || launcher.launcherId} (${launcher.launcherId})`;
  }

  function defaultCwd(launcher) {
    return launcher?.roots[0] || "";
  }

  function newRequestId(cryptoApi, now, random) {
    if (typeof cryptoApi?.randomUUID === "function") return cryptoApi.randomUUID();
    return `req-${now.toString(36)}-${Math.floor(random() * 0x100000000).toString(36)}`;
  }

  // The session.spawn envelope, or null while the form is incomplete or invalid.
  function buildRequest(launcherId, cwd, requestId) {
    if (!launcherId || !ID_RE.test(requestId)) return null;
    if (!cwd || cwd.length > MAX_CWD || cwd.includes("\0")) return null;
    return { type: "session.spawn", payload: { launcherId, cwd, requestId } };
  }

  // { ok, text } for a spawn.result payload.
  function describeResult(payload) {
    if (payload?.ok) {
      const pid = Number.isInteger(payload.pid) ? ` (pid ${payload.pid})` : "";
      return { ok: true, text: `Started${pid} — it appears in the sidebar when it connects.` };
    }
    const code = payload?.code;
    if (typeof code === "string" && Object.hasOwn(MESSAGES, code)) return { ok: false, text: MESSAGES[code] };
    return { ok: false, text: payload?.message || "The launcher could not start pi." };
  }

  function createPending() {
    return { requestId: "", startedAt: 0 };
  }

  function begin(state, requestId, now) {
    state.requestId = requestId;
    state.startedAt = now;
  }

  function isPending(state) {
    return state.requestId !== "";
  }

  // Consumes the pending request; a result for any other id is ignored (null).
  function resolve(state, payload) {
    if (!state.requestId || payload?.requestId !== state.requestId) return null;
    state.requestId = "";
    return describeResult(payload);
  }

  // True once the timeout has passed; clears the pending request.
  function expire(state, now) {
    if (!state.requestId || now - state.startedAt < SPAWN_TIMEOUT_MS) return false;
    state.requestId = "";
    return true;
  }

  function create({ send }) {
    const { byId } = global.PiDom;
    const button = byId("btn-launch");
    const dialog = byId("launch-dialog");
    const select = byId("launch-launcher");
    const cwd = byId("launch-cwd");
    const roots = byId("launch-roots");
    const start = byId("btn-launch-start");
    const message = byId("launch-message");
    const pending = createPending();
    let launchers = [];
    let timer = 0;
    let startedCount = -1;

    function setBusy(busy) {
      for (const el of [select, cwd, start]) el.disabled = busy;
      byId("launch-form").setAttribute("aria-busy", String(busy));
    }

    function show(text, isError) {
      message.textContent = text;
      message.classList.toggle("form-error", isError);
    }

    function renderRoots() {
      const launcher = choose(launchers, select.value);
      roots.replaceChildren(...(launcher?.roots || []).map((root) => {
        const option = document.createElement("option");
        option.value = root;
        return option;
      }));
    }

    function renderOptions() {
      const previous = select.value;
      select.replaceChildren(...launchers.map((item) => {
        const option = document.createElement("option");
        option.value = item.launcherId;
        option.textContent = optionLabel(item);
        return option;
      }));
      const chosen = choose(launchers, previous);
      select.value = chosen ? chosen.launcherId : "";
      // Only a change of launcher replaces what the user may already have typed.
      if (chosen && (!cwd.value || chosen.launcherId !== previous)) cwd.value = defaultCwd(chosen);
      renderRoots();
    }

    function setLaunchers(next) {
      launchers = reduce(next);
      button.classList.toggle("hidden", launchers.length === 0);
      if (launchers.length === 0 && dialog.open) dialog.close();
      if (dialog.open) renderOptions();
    }

    function open() {
      if (launchers.length === 0) return;
      show("", false);
      if (!isPending(pending)) setBusy(false);
      select.value = "";
      cwd.value = "";
      renderOptions();
      startedCount = -1;
      dialog.showModal();
      cwd.focus();
    }

    function finish(result) {
      clearTimeout(timer);
      setBusy(false);
      show(result.text, !result.ok);
      if (result.ok) startedCount = result.sessions;
    }

    function submit(event) {
      event.preventDefault();
      if (isPending(pending)) return;
      const id = newRequestId(global.crypto, Date.now(), Math.random);
      const request = buildRequest(select.value, cwd.value.trim(), id);
      if (!request) {
        show("Choose a launcher and enter an absolute folder path.", true);
        return;
      }
      begin(pending, id, Date.now());
      setBusy(true);
      show("Starting…", false);
      if (!send(request)) {
        pending.requestId = "";
        setBusy(false);
        show("Not connected to the relay.", true);
        return;
      }
      timer = setTimeout(() => {
        if (expire(pending, Date.now())) finish({ ok: false, text: "No response from the launcher." });
      }, SPAWN_TIMEOUT_MS);
    }

    function onResult(payload, sessionCount) {
      const result = resolve(pending, payload);
      if (!result) return;
      finish({ ...result, sessions: sessionCount });
    }

    // Closes the dialog once a new session shows up after a successful start.
    function onSessions(count) {
      if (startedCount >= 0 && count > startedCount && dialog.open) {
        startedCount = -1;
        dialog.close();
      }
    }

    button.onclick = open;
    byId("launch-form").onsubmit = submit;
    select.onchange = () => {
      cwd.value = defaultCwd(choose(launchers, select.value));
      renderRoots();
    };
    byId("btn-launch-cancel").onclick = () => dialog.close();

    return { setLaunchers, onResult, onSessions, isOpen: () => dialog.open };
  }

  global.PiLauncherPanel = {
    SPAWN_TIMEOUT_MS, MESSAGES, reduce, choose, optionLabel, defaultCwd, newRequestId,
    buildRequest, describeResult, createPending, begin, isPending, resolve, expire, create,
  };
})(window);
