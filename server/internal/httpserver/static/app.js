(function () {
  "use strict";

  const { byId, hide, label } = window.PiDom;
  const sessionView = window.PiSessionView;
  const clientIdKey = "pi_remote_tab_id";
  const activeKey = "pi_remote_active_session";
  const authDialog = byId("auth-dialog");
  const prompt = byId("prompt-input");
  const timeline = byId("timeline");
  const fileInput = byId("file-input");
  const mode = byId("deliver-mode");
  const modelSelect = byId("model-select");
  const thinkingSelect = byId("thinking-select");
  const newSessionConfirm = window.PiNewSession.create();
  let newSessionTimer = 0;
  const views = new Map();
  let sessions = [];
  let active = null;
  let connection = "connecting";
  let lastSession = sessionStorage.getItem(activeKey);

  const commandMenu = window.PiCommands.createMenu({
    input: prompt,
    list: byId("command-menu"),
    catalog: () => active?.catalog,
    onNeedCatalog: () => { if (controllable(active)) sendTo(active, "commands.request"); },
  });

  function browserClientId() {
    let id = sessionStorage.getItem(clientIdKey);
    if (!id) {
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      id = "web-" + Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    }
    sessionStorage.setItem(clientIdKey, id);
    return id;
  }

  const client = new window.PiRelayClient({
    clientId: browserClientId(),
    onStatus: updateConnection,
    onEnvelope: (env) => {
      handleEnvelope(env);
      if (env.type.startsWith("approval.") || env.type.startsWith("ui.")) notifier.refresh();
    },
  });
  const conversation = window.PiConversation;
  const approvals = window.PiApproval;
  const uiPrompts = window.PiUiPrompt;
  const sessionList = window.PiSessionList;
  const notifier = window.PiNotifier.create({
    approvals,
    uiPrompts,
    views: () => views.values(),
    button: byId("btn-enable-alerts"),
    onOpen: (view) => { if (view.summary) selectSession(view.summary); },
  });
  const follower = conversation.createFollower(timeline, byId("btn-jump-latest"));
  const launcher = window.PiLauncherPanel.create({ send: (env) => client.send(env) });
  const sidebar = window.PiSidebar.create({ blocked: () => authDialog.open });
  const attachments = window.PiAttachments.create({ input: fileInput, current: () => active, canAttach: controllable });
  const pairing = window.PiPairingPanel.create({ client, current: () => active, send: sendTo, onChange: () => renderBanners() });
  const updateAuth = window.PiBrowserAuth({
    connect: () => client.connect(),
    signedOut: resetWorkspace,
    status: () => connection,
  });
  const renderer = window.PiAppRender.create({
    getSessions: () => sessions,
    getActive: () => active,
    getConnection: () => connection,
    controllable,
    sendTo,
    onSelectSession: selectSession,
    client,
    sessionView,
    sessionList,
    approvals,
    uiPrompts,
    notifier,
    pairing,
    newSessionConfirm,
    timeline,
    prompt,
    fileInput,
    mode,
    modelSelect,
    thinkingSelect,
  });
  const {
    renderSessions,
    renderHeader,
    renderControls,
    renderNewSession,
    renderModel,
    renderEmptyState,
    renderActive,
    renderApprovalBanner,
    renderUiPromptBanner,
    renderBanners,
    renderDigest,
  } = renderer;

  function updateConnection(status) {
    connection = status;
    label("conn-status-text", {
      connecting: "Connecting",
      connected: "Connected",
      disconnected: "Reconnecting",
      unauthorized: "Sign in required",
    }[status]);
    byId("conn-dot").classList.toggle("online", client.ready);
    if (status === "unauthorized") clearWorkspace();
    updateAuth(status);
    renderSessions();
    renderActive();
  }

  function updateSessions(next) {
    sessions = next;
    for (const view of views.values()) {
      const summary = sessions.find((s) => s.sessionId === view.id);
      if (!sessionView.updateSummary(view, summary)) continue;
      client.unsubscribe(view.id);
      if (summary) client.subscribe(view.id);
    }
    if (!active && sessions.length > 0) {
      selectSession(sessions.find((s) => s.sessionId === lastSession) || sessions[0]);
    } else {
      renderSessions();
      renderActive();
    }
  }

  function selectSession(summary) {
    const sidebarWasOpen = sidebar.isOpen();
    sidebar.close();
    if (active) active.scroll = follower.atLatest() ? null : timeline.scrollTop;
    let view = views.get(summary.sessionId);
    if (!view) {
      const thread = document.createElement("div");
      thread.className = "conversation-thread";
      view = sessionView.create(summary, thread);
      view.onRender = (render) => {
        if (view === active) follower.keep(render);
        else render();
      };
      views.set(view.id, view);
      client.subscribe(view.id);
    }
    if (active !== view) {
      active = view;
      lastSession = active.id;
      sessionStorage.setItem(activeKey, lastSession);
      prompt.value = active.draft;
      commandMenu.reset();
      mode.value = active.mode;
      pairing.clearInput();
      disarmNewSession();
      byId("active-session-sub").classList.remove("is-expanded");
      timeline.replaceChildren(active.thread);
      attachments.render();
    }
    renderSessions();
    renderActive();
    timeline.scrollTop = active.scroll ?? timeline.scrollHeight;
    follower.update();
    if (sidebarWasOpen) sidebar.focusToggle();
  }

  function controllable(view) {
    return sessionView.isControllable(view, client.ready);
  }

  function disarmNewSession() {
    clearTimeout(newSessionTimer);
    window.PiNewSession.reset(newSessionConfirm);
  }

  function handleEnvelope(env) {
    const payload = env.payload || {};
    if (env.type === "client.welcome" || env.type === "sessions.update") {
      if (env.type === "client.welcome") launcher.setLaunchers(payload.launchers);
      updateSessions(payload.sessions || []);
      return;
    }
    if (env.type === "launchers.update") {
      launcher.setLaunchers(payload.launchers);
      return;
    }
    if (env.type === "spawn.result") {
      launcher.onResult(payload);
      return;
    }
    if (env.type === "session.replaced") {
      // The envelope carries the new id, which may not have a view yet.
      const to = window.PiNewSession.followTarget(payload, active?.id, lastSession);
      const next = to && sessions.find((s) => s.sessionId === to);
      if (next) {
        selectSession(next);
        // The history snapshot replaces the thread, so add the notice after it arrives.
        const notice = window.PiNewSession.notice(payload.reason);
        if (active.loading) active.notice = notice;
        else conversation.appendMessage(active, "system", notice);
        renderActive();
      }
      return;
    }
    const view = views.get(env.sessionId);
    if (env.type === "error") {
      const target = view || active;
      const msg = payload.message || "Relay error";
      if (target) {
        conversation.appendMessage(target, "system", msg);
        if (target === active) renderActive();
      } else {
        const errText = `Error: ${msg}`;
        label("active-session-sub", errText);
        byId("active-session-sub").title = errText;
      }
      return;
    }
    if (!view) return;
    const nearBottom = view === active && follower.atLatest();
    switch (env.type) {
      case "history.snapshot":
        sessionView.applyHistory(view, payload);
        conversation.applyEvent(view, env);
        if (view.notice) {
          conversation.appendMessage(view, "system", view.notice);
          view.notice = "";
        }
        break;
      case "pair.status":
        sessionView.applyPairStatus(view, payload);
        break;
      case "pair.required":
        sessionView.applyPairRequired(view, payload);
        if (view === active) pairing.clearInput();
        break;
      case "pair.result":
        sessionView.applyPairResult(view, payload);
        if (view === active) pairing.clearInput();
        break;
      case "approval.request":
        approvals.add(view, env);
        if (controllable(view)) approvals.answerLegacyAuto(view, sendTo);
        break;
      case "approval.resolved":
        approvals.resolve(view, payload.requestId);
        break;
      case "ui.request":
        uiPrompts.add(view, env);
        break;
      case "ui.resolved":
        uiPrompts.resolve(view, payload.requestId);
        break;
      case "commands.snapshot":
        view.catalog = payload;
        if (view === active) renderModel();
        if (view === active && document.activeElement === prompt) commandMenu.update();
        return;
      case "digest.snapshot":
        view.digest = payload.markdown || "";
        view.digestOpen = true;
        if (view === active) renderDigest();
        break;
      case "session.offline":
        updateSessions(sessions.filter((s) => s.sessionId !== view.id));
        return;
      case "command.result":
        window.PiModelPicker.commandResult(view, payload);
        window.PiThinkingPicker.commandResult(view, payload);
        if (!conversation.applyEvent(view, env)) return;
        break;
      default:
        if (!conversation.applyEvent(view, env)) return;
    }
    if (view === active) {
      renderActive();
      if (nearBottom || env.type === "history.snapshot") follower.jump();
      else follower.update();
    }
  }

  function sendTo(view, type, fields = {}) {
    return client.send({ type, sessionId: view.id, payload: { sessionId: view.id, ...fields } });
  }

  function respondApproval(approved) {
    const pending = approvals.current(active);
    if (!controllable(active) || !pending) return;
    if (approvals.respond(active, pending.requestId, approved, sendTo)) renderBanners();
  }

  function setAutoApprove(enabled) {
    if (!controllable(active)) return;
    approvals.setAuto(active, enabled, sendTo);
    renderActive();
  }

  function respondUiPrompt(cancelled) {
    const pending = uiPrompts.current(active);
    if (!controllable(active) || !pending) return;
    const response = { cancelled };
    if (!cancelled) {
      if (pending.kind === "confirm") response.confirmed = true;
      else if (pending.kind === "select") response.value = byId("ui-prompt-select").value;
      else response.value = byId("ui-prompt-input").value;
    }
    if (uiPrompts.respond(active, pending.requestId, response, sendTo)) renderBanners();
  }

  byId("active-session-sub").onclick = () => {
    byId("active-session-sub").classList.toggle("is-expanded");
  };
  byId("btn-approve-tool").onclick = () => respondApproval(true);
  byId("btn-auto-approve-tool").onclick = () => setAutoApprove(true);
  byId("btn-reject-tool").onclick = () => respondApproval(false);
  byId("btn-auto-approve").onclick = () => setAutoApprove(!approvals.isAuto(active));
  byId("btn-ui-prompt-answer").onclick = () => respondUiPrompt(false);
  byId("btn-ui-prompt-cancel").onclick = () => respondUiPrompt(true);
  byId("btn-digest").onclick = () => { if (controllable(active)) sendTo(active, "digest.request"); };
  byId("btn-new-session").onclick = () => {
    if (!controllable(active) || active.summary.state === "busy") return;
    if (window.PiNewSession.press(newSessionConfirm, Date.now()) === "send") {
      disarmNewSession();
      sendTo(active, "prompt.send", { text: "/new" });
    } else {
      clearTimeout(newSessionTimer);
      newSessionTimer = setTimeout(renderActive, window.PiNewSession.CONFIRM_MS);
    }
    renderActive();
  };
  byId("btn-close-digest").onclick = () => { active.digestOpen = false; renderActive(); };
  byId("btn-abort").onclick = () => { if (controllable(active)) sendTo(active, "turn.abort"); };
  byId("session-filter").oninput = renderSessions;
  prompt.oninput = () => {
    if (active) active.draft = prompt.value;
    commandMenu.update();
  };
  mode.onchange = () => { if (active) active.mode = mode.value; };
  modelSelect.onchange = () => {
    if (!controllable(active)) return;
    const text = window.PiModelPicker.choose(active, modelSelect.value);
    if (text && !sendTo(active, "prompt.send", { text })) active.modelPending = "";
    renderModel();
  };

  thinkingSelect.onchange = () => {
    if (!controllable(active)) return;
    const text = window.PiThinkingPicker.choose(active, thinkingSelect.value);
    if (text && !sendTo(active, "prompt.send", { text })) active.thinkingPending = "";
    renderModel();
  };

  function submitPrompt() {
    if (!controllable(active)) return;
    const text = prompt.value.trim();
    if (!text && !active.images.length) return;
    const images = active.images.map(({ mediaType, data }) => ({ mediaType, data }));
    const deliverAs = active.summary.state === "busy" ? active.mode : undefined;
    if (sendTo(active, "prompt.send", { text, images, deliverAs })) {
      conversation.appendMessage(active, "user", text || "[Image]");
      prompt.value = active.draft = "";
      active.images = [];
      commandMenu.reset();
      attachments.render();
      renderActive();
      follower.jump();
    }
  }

  byId("composer").onsubmit = (event) => { event.preventDefault(); submitPrompt(); };
  prompt.onkeydown = (event) => {
    if (commandMenu.handleKey(event)) return;
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      submitPrompt();
    }
  };

  function clearWorkspace() {
    client.subscriptions.clear();
    launcher.reset();
    views.clear();
    sessions = [];
    active = null;
    prompt.value = "";
    pairing.clearInput();
    commandMenu.reset();
    timeline.replaceChildren();
    byId("digest-body").replaceChildren();
    byId("session-filter").value = "";
    attachments.render();
  }

  function resetWorkspace() {
    client.close();
    sessionStorage.removeItem(activeKey);
    sessionStorage.removeItem(clientIdKey);
    lastSession = null;
    client.clientId = browserClientId();
    updateConnection("unauthorized");
  }

  document.addEventListener("visibilitychange", () => { if (!document.hidden) client.resume(); });
  window.addEventListener("online", () => client.resume());
  window.addEventListener("pageshow", () => client.resume());

  setInterval(renderBanners, 1000);
  client.connect();
})();
