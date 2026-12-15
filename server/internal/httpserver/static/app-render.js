(function (global) {
  "use strict";

  // DOM rendering for the workspace. State lives in app.js and is read through
  // accessors so the renderer stays free of network and event wiring.

  const { byId, hide, label } = global.PiDom;

  function create(options) {
    const {
      getSessions,
      getActive,
      getConnection,
      controllable,
      sendTo,
      onSelectSession,
      client,
      sessionView,
      sessionList,
      approvals,
      notifier,
      pairing,
      newSessionConfirm,
      timeline,
      prompt,
      fileInput,
      mode,
      modelSelect,
      thinkingSelect,
    } = options;

    function renderSessions() {
      const sessions = getSessions();
      const active = getActive();
      const connection = getConnection();
      label("session-count", sessions.length);
      sessionList.render(byId("session-list"), {
        sessions: sessionList.filter(sessions, byId("session-filter").value),
        activeId: active?.id,
        emptyMessage: connection === "connected" ?
          (sessions.length ? "No matching sessions." : "No sessions online.") :
          sessionView.connectionHint(connection),
        onSelect: onSelectSession,
      });
    }

    function renderMetaChip(text, extraClass) {
      const chip = document.createElement("span");
      chip.className = extraClass ? `meta-chip ${extraClass}` : "meta-chip";
      chip.textContent = text;
      return chip;
    }

    function renderHeader() {
      const active = getActive();
      const summary = active?.summary;
      const title = summary && sessionList.title(summary);
      const subText = summary ? sessionView.subtitle(summary) : "Running pi sessions appear in the sidebar.";
      const subEl = byId("active-session-sub");
      label("active-session-title", title || (active ? "Session offline" : "No session selected"));
      subEl.title = subText;
      if (!summary) {
        subEl.textContent = subText;
        return;
      }
      const items = [];
      if (summary.branch) items.push(renderMetaChip(summary.branch));
      if (summary.runningTool) items.push(renderMetaChip(summary.runningTool, "meta-chip-tool"));
      const secondary = [
        summary.host,
        summary.cwd,
        summary.extensionVersion && `ext ${summary.extensionVersion}`,
      ].filter(Boolean).join(" · ");
      if (secondary) {
        const path = document.createElement("span");
        path.className = "meta-path";
        path.textContent = secondary;
        items.push(path);
      }
      if (items.length === 0) {
        subEl.textContent = subText;
        return;
      }
      subEl.replaceChildren(...items);
    }

    function renderControls() {
      const active = getActive();
      const enabled = controllable(active);
      for (const control of [prompt, fileInput, mode]) control.disabled = !enabled;
      const autoButton = byId("btn-auto-approve");
      const autoOn = approvals.isAuto(active);
      autoButton.setAttribute("aria-pressed", String(autoOn));
      autoButton.classList.toggle("is-active", autoOn);
      autoButton.textContent = autoOn ? "Auto-approve: On" : "Auto-approve: Off";
      autoButton.disabled = !enabled;
      byId("btn-send").disabled = !enabled;
      byId("btn-digest").disabled = !enabled;
      byId("btn-abort").disabled = !enabled || active.summary.state !== "busy";
      renderNewSession(enabled, active);
      renderModel(enabled, active);
    }

    function renderNewSession(enabled, active = getActive()) {
      const button = byId("btn-new-session");
      const armed = global.PiNewSession.isArmed(newSessionConfirm, Date.now());
      button.hidden = !global.PiNewSession.supported(active);
      button.disabled = !enabled || !global.PiNewSession.enabled(active, enabled);
      button.classList.toggle("btn-danger", armed);
      button.textContent = global.PiNewSession.label(armed);
    }

    function renderModel(enabled = controllable(getActive()), active = getActive()) {
      if (enabled && active && !active.catalog && !active.catalogRequested) {
        active.catalogRequested = Boolean(sendTo(active, "commands.request"));
      }
      global.PiModelPicker.render(modelSelect, active, enabled);
      global.PiThinkingPicker.render(thinkingSelect, active, enabled);
      global.PiContextUsage.render(byId("context-badge"), active?.summary);
    }

    function renderEmptyState() {
      const active = getActive();
      const empty = !active?.thread.hasChildNodes();
      hide("empty-state", !empty);
      hide("timeline", empty);
      if (!empty) return;
      const { title, description } = sessionView.emptyState({
        ready: client.ready,
        connection: getConnection(),
        view: active,
      });
      label("empty-title", title);
      label("empty-description", description);
    }

    function renderApprovalBanner() {
      const active = getActive();
      const approval = controllable(active) && !approvals.isAuto(active) && approvals.current(active);
      const seconds = approval ? Math.ceil((approval.expiresAt - Date.now()) / 1000) : 0;
      hide("approval-banner", seconds <= 0);
      hide("approval-shared", seconds <= 0 || approval.shared !== true);
      const command = seconds > 0 && typeof approval.command === "string" ? approval.command : "";
      hide("approval-command", !command);
      label("approval-command", command);
      if (seconds > 0) {
        label("approval-tool-name", approval.toolName || "Tool");
        label("approval-countdown", `(${seconds}s)`);
      }
    }

    // Banners also run on a timer because codes and approvals expire.
    function renderBanners() {
      notifier.refresh();
      pairing.render();
      renderApprovalBanner();
    }

    function renderDigest() {
      const active = getActive();
      const body = byId("digest-body");
      body.dataset.sessionId = active?.id || "";
      body.innerHTML = global.PiMarkdown.render(active?.digest);
    }

    function renderActive() {
      const active = getActive();
      renderHeader();
      renderControls();
      renderEmptyState();
      renderBanners();
      hide("digest-panel", !active?.digestOpen);
      if (active?.digestOpen && byId("digest-body").dataset.sessionId !== active.id) renderDigest();
    }

    return {
      renderSessions,
      renderHeader,
      renderControls,
      renderNewSession,
      renderModel,
      renderEmptyState,
      renderActive,
      renderApprovalBanner,
      renderBanners,
      renderDigest,
    };
  }

  global.PiAppRender = { create };
})(window);
