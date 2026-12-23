(function (global) {
  "use strict";

  // Tells the user about approvals and UI prompts that are waiting while the
  // tab is hidden. Only sessions opened in this tab are subscribed, so only
  // they are reported.

  function waiting(views, approvals, uiPrompts) {
    const found = [];
    for (const view of views) {
      const approval = !approvals.isAuto(view) && approvals.current(view);
      if (approval) {
        found.push({ view, request: approval, kind: "approval" });
        continue;
      }
      const prompt = uiPrompts?.current(view);
      if (prompt) found.push({ view, request: prompt, kind: "prompt" });
    }
    return found;
  }

  function createNotifier({ approvals, uiPrompts, views, button, onOpen }) {
    const baseTitle = document.title;
    const announced = new Set();
    const supported = () => "Notification" in global;

    function announce({ view, request, kind }) {
      if (announced.has(request.requestId) || !supported() || global.Notification.permission !== "granted") return;
      try {
        const isPrompt = kind === "prompt";
        const notification = new global.Notification(
          isPrompt ? "User input requested" : "Tool approval requested",
          {
            body: `${isPrompt ? (request.title || "pi") : (request.toolName || "Tool")} is waiting in pi remote.`,
            tag: request.requestId,
          },
        );
        notification.onclick = () => {
          global.focus();
          onOpen(view);
          notification.close();
        };
        announced.add(request.requestId);
      } catch (_) {
        // Some mobile browsers only allow notifications from a service worker.
      }
    }

    function refresh() {
      const pending = waiting(views(), approvals, uiPrompts);
      const hidden = document.hidden;
      const need = pending[0]?.kind === "prompt" ? "Input needed" : "Approval needed";
      const next = hidden && pending.length ? `(${pending.length}) ${need} · ${baseTitle}` : baseTitle;
      if (document.title !== next) document.title = next;
      if (hidden) pending.forEach(announce);
      button.classList.toggle("hidden", !supported() || global.Notification.permission !== "default");
    }

    button.addEventListener("click", async () => {
      await global.Notification.requestPermission();
      refresh();
    });
    document.addEventListener("visibilitychange", refresh);
    return { refresh };
  }

  global.PiNotifier = { waiting, create: createNotifier };
})(window);
