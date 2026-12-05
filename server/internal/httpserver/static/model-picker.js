(function (global) {
  "use strict";

  // Model dropdown in the top bar. Changing it sends the same `/model provider/id`
  // command the composer accepts; the agent decides whether it succeeds.

  // The catalog lists "provider/id" while older agents only report the bare id.
  function currentRef(summary, catalog) {
    if (summary?.modelRef) return summary.modelRef;
    if (!summary?.model) return "";
    const matches = (catalog?.models || []).filter((ref) => ref.slice(ref.indexOf("/") + 1) === summary.model);
    return matches.length === 1 ? matches[0] : "";
  }

  function options(catalog, current) {
    const models = catalog?.models || [];
    if (!models.length) return [];
    return current && !models.includes(current) ? [current, ...models] : [...models];
  }

  // Provider is the text before the first "/"; refs without one share a group named after the ref.
  function provider(ref) {
    const slash = ref.indexOf("/");
    return slash > 0 ? ref.slice(0, slash) : "";
  }

  // Groups refs by provider, keeping the order in which each provider first appears.
  function groups(refs) {
    const byProvider = new Map();
    for (const ref of refs) {
      const name = provider(ref);
      if (!byProvider.has(name)) byProvider.set(name, []);
      byProvider.get(name).push(ref);
    }
    return Array.from(byProvider, ([name, items]) => ({ provider: name, refs: items }));
  }

  // A pending change ends when the agent reports the new model, or when the
  // command fails (see commandResult).
  function settle(view) {
    if (view.modelPending && currentRef(view.summary, view.catalog) === view.modelPending) view.modelPending = "";
  }

  // A successful result can arrive before the state that carries the new model,
  // so only a failure clears the pending choice here.
  function commandResult(view, payload) {
    if (payload?.command === "model" && !payload.ok) view.modelPending = "";
  }

  function render(select, view, enabled) {
    if (!view?.summary) {
      select.replaceChildren();
      select.disabled = true;
      return;
    }
    settle(view);
    const current = currentRef(view.summary, view.catalog);
    const refs = options(view.catalog, current);
    const shown = view.modelPending || current;
    const option = (ref, value) => {
      const element = document.createElement("option");
      element.value = value;
      element.textContent = ref;
      return element;
    };
    if (!refs.length) {
      select.replaceChildren(option(view.summary.model || "Model", ""));
    } else {
      select.replaceChildren(...groups(refs).map(({ provider: name, refs: items }) => {
        const group = document.createElement("optgroup");
        group.label = name || "other";
        group.append(...items.map((ref) => option(ref, ref)));
        return group;
      }));
    }
    select.value = shown;
    select.disabled = !enabled || refs.length === 0 || Boolean(view.modelPending);
  }

  // Returns the command to send for a user choice, or "" when nothing should be sent.
  function choose(view, value) {
    if (!view?.summary || !value || view.modelPending || value === currentRef(view.summary, view.catalog)) return "";
    view.modelPending = value;
    return "/model " + value;
  }

  global.PiModelPicker = { currentRef, options, provider, groups, settle, commandResult, render, choose };
})(window);
