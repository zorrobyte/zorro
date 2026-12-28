/** Self-contained browser script for /machines. API values are only inserted as text. */
export const SCRIPT = `
(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const make = (tag, className = "", text) => {
    const node = document.createElement(tag);
    node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const text = (id, value) => {
    const node = $(id);
    if (node.textContent !== value) node.textContent = value;
  };
  const show = (id, message) => {
    text(id, message);
    $(id).hidden = !message;
  };
  const button = (label, work, className = "") => {
    const node = make("button", className, label);
    node.type = "button";
    node.onclick = work;
    return node;
  };
  const heading = (id, size, label) => {
    const node = make(size, id, label);
    node.id = id;
    node.tabIndex = -1;
    return node;
  };
  const FACTS = {
    approved: ["Approved · waiting to start", "active"],
    running: ["Running", "active"],
    succeeded: ["Succeeded", ""],
    failed: ["Failed", "attention"],
    uncertain: ["Outcome unknown", "attention"],
    denied: ["Denied", ""],
    expired: ["Expired", ""],
    blocked: ["Blocked", "attention"],
    pending: ["Awaiting approval", "active"],
  };
  const PLATFORM = { macos: "macOS", windows: "Windows", linux: "Linux" };
  const SOURCE = { owner: "You", assistant: "Assistant", schedule: "Schedule" };
  const CONTACT = { unchecked: "No contact recorded", reachable: "Confirmed at last contact", unknown: "Contact uncertain" };
  const activityPageSize = 12;
  const maxDisplayedOutput = 32_768;
  const encoder = new TextEncoder();
  const displayDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
  const displayTime = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "numeric", second: "numeric" });
  const when = (at, fallback = "Not recorded") => at && Number.isFinite(new Date(at).valueOf()) ? displayDate.format(new Date(at)) : fallback;
  const duration = (milliseconds) => new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(milliseconds / 1_000) + " s";
  const nameOf = (run) => run.commandLabel || "One-off command";
  const platform = (device) => Object.hasOwn(PLATFORM, device.platform) ? PLATFORM[device.platform] : "System unspecified";
  const transport = (device) => device.transport === "local" ? "Local" : "SSH";
  const contact = (device) => Object.hasOwn(CONTACT, device.status) ? CONTACT[device.status] : CONTACT.unchecked;
  const chosen = () => state?.machines.find((device) => device.id === selection);
  const active = (run) => run.status === "approved" || run.status === "running";
  const recentFirst = (a, b) => Date.parse(b.requestedAt) - Date.parse(a.requestedAt);
  const historyFirst = (a, b) => Number(active(b)) - Number(active(a)) || recentFirst(a, b);
  function linkedRun() {
    if (!location.hash.startsWith("#run-")) return undefined;
    try { return decodeURIComponent(location.hash.slice(5)); } catch { return undefined; }
  }

  let state, selection, reviewing, refreshTimer, refreshing;
  let allMachines = false, limit = activityPageSize, link = linkedRun();
  let stale = true, saving = false;
  const drawn = new Map();
  const openedRuns = new Map();
  const makeFact = ([label, value]) => {
    const item = make("div");
    item.append(make("dt", "", label), make("dd", "", value));
    return item;
  };
  const facts = (...items) => {
    const node = make("dl", "facts");
    node.append(...items.filter(Boolean).map(makeFact));
    return node;
  };
  const block = (label, value, formatted = false) => {
    const node = make("div");
    const content = make(formatted ? "pre" : "p", "review-consequences", value);
    if (formatted) content.dir = "ltr";
    node.append(make("h4", "", label), content);
    return node;
  };
  function runDetails(run) {
    const details = make("div", "run-info");
    details.append(facts(
      ["Machine", run.machineLabel],
      ["Target", run.target || "Target unavailable"],
      ["Requested", when(run.requestedAt)],
      ["Updated", when(run.updatedAt)],
      Object.hasOwn(SOURCE, run.source) && ["Requested by", SOURCE[run.source]],
      run.decidedAt && ["Decision recorded", when(run.decidedAt)],
      run.startedAt && ["Started", when(run.startedAt)],
      run.endedAt && ["Ended", when(run.endedAt)],
      Number.isFinite(run.timeoutMs) && ["Timeout", duration(run.timeoutMs)],
      Number.isFinite(run.durationMs) && ["Duration", duration(run.durationMs)],
      Number.isInteger(run.exitCode) && ["Exit code", String(run.exitCode)],
    ), block("Exact command", run.command, true), block("Consequences", run.consequences || "No consequences were recorded."));
    if (active(run)) details.append(make("p", "muted", "Once a command starts, it can only be stopped on the machine itself."));
    if (run.status === "uncertain") details.append(make("p", "notice error", "Zorro couldn’t confirm whether the command finished. Check the machine before requesting it again."));
    if (run.error) details.append(block("Result details", run.error));
    if (typeof run.output === "string") {
      details.append(block("Command output", run.output.slice(0, maxDisplayedOutput) || "No output captured.", true));
      if (run.truncated || run.output.length > maxDisplayedOutput) details.append(make("p", "muted", "Output was truncated."));
    } else if (run.truncated) details.append(make("p", "muted", "Output was truncated."));
    return details;
  }
  function replace(id, data, build) {
    const key = JSON.stringify(data);
    if (drawn.get(id) === key) return;
    const root = $(id);
    const previous = root.contains(document.activeElement) && document.activeElement.dataset.focus;
    root.replaceChildren(...build());
    drawn.set(id, key);
    if (previous) {
      const next = Array.from(root.querySelectorAll("[data-focus]")).find((item) => item.dataset.focus === previous);
      next?.focus({ preventScroll: true });
    }
  }
  function reviewButton(label, work, key) {
    const node = button(label, work);
    node.dataset.review = "";
    if (key) node.dataset.focus = key;
    return node;
  }
  function deviceRow(device, waiting) {
    const item = make("li");
    const pick = button("", () => {
      if (selection === device.id) return;
      selection = device.id;
      allMachines = false;
      limit = activityPageSize;
      show("action-status", "");
      show("link-status", "");
      render();
    });
    pick.setAttribute("aria-pressed", String(selection === device.id));
    pick.setAttribute("aria-controls", "device");
    pick.dataset.focus = device.id;
    pick.append(make("strong", "", device.label), make("span", "muted", platform(device) + " · " + transport(device)), make("span", "muted", contact(device)));
    if (waiting) {
      const count = make("span", "count", String(waiting));
      count.setAttribute("aria-label", String(waiting) + " awaiting approval");
      pick.append(count);
    }
    item.append(pick);
    return item;
  }
  function operationRow(device, operation) {
    const item = make("li", "command");
    const words = make("div");
    words.append(make("h4", "", operation.label), make("p", "muted", operation.consequences));
    const review = reviewButton("Review command", () => reviewRequest(device, operation), operation.id);
    review.setAttribute("aria-label", "Review command: " + operation.label);
    item.append(words, review);
    return item;
  }
  function editor(label, className, rows, maximum) {
    const field = make("label", "", label);
    const input = make("textarea", className);
    input.rows = rows;
    input.required = true;
    input.maxLength = maximum;
    input.spellcheck = false;
    input.autocomplete = "off";
    input.oninput = () => input.setCustomValidity("");
    field.append(input);
    return { field, input };
  }
  function oneOff(device) {
    const group = make("details", "one-off");
    const form = make("form");
    const command = editor("Exact command", "command-entry", 3, 8_192);
    const consequences = editor("What will this command change?", "", 2, 2_000);
    command.input.dir = "ltr";
    const submit = reviewButton("Review one-off command", null);
    submit.type = "submit";
    form.onsubmit = (event) => {
      event.preventDefault();
      if (stale) return;
      for (const { input } of [command, consequences]) {
        const bytes = encoder.encode(input.value).length;
        if (!input.value.trim()) input.setCustomValidity("Enter text for this field.");
        else if (bytes > input.maxLength) input.setCustomValidity("Shorten this text to " + input.maxLength + " bytes or fewer.");
        if (!input.reportValidity()) return;
      }
      reviewRequest(device, { label: "One-off command", command: command.input.value,
        consequences: consequences.input.value, timeoutMs: device.timeoutMs }, () => {
        form.reset();
        group.open = false;
        group.querySelector("summary").focus();
      });
    };
    form.append(command.field, consequences.field, submit);
    group.append(make("summary", "", "Request a one-off command"), form);
    return group;
  }
  function operationList(device) {
    const nodes = [];
    if (device.commands.length) {
      const list = make("ul", "command-list");
      list.append(...device.commands.map((operation) => operationRow(device, operation)));
      nodes.push(list);
    } else if (!device.allowOneOff) nodes.push(make("p", "muted", "No operations are configured for this machine."));
    if (device.allowOneOff) nodes.push(oneOff(device));
    return nodes;
  }
  function renderDevice(device) {
    $("device").hidden = !device;
    if (!device) return;
    replace("device-heading", [device.id, device.label, device.transport, device.platform, device.target, device.lastContactAt, device.status, device.allowScheduled], () => [
      heading("device-title", "h2", device.label),
      facts(["Target", device.target || "Target unavailable"], ["Connection", transport(device) + " · " + platform(device)],
        ["Contact status", contact(device)], ["Last contact", when(device.lastContactAt, "No contact recorded")],
        ["Scheduled requests", device.allowScheduled ? "Named commands only, with approval" : "Off"]),
      device.transport === "local" ? make("p", "muted contact-note", "Local operations run on the machine hosting Zorro.") :
        make("p", "muted contact-note", "Zorro records contact when SSH reports a command result."),
    ]);
    replace("operations", [device.id, device.label, device.target, device.commands, device.allowOneOff, device.timeoutMs], () => operationList(device));
  }
  function pendingRow(run) {
    const item = make("li", "request");
    item.id = "run-" + run.id;
    const words = make("div");
    words.append(make("h4", "", nameOf(run)), make("p", "muted", run.machineLabel + " · " + when(run.requestedAt)));
    if (run.expiresAt) words.append(make("p", "muted", "Expires " + when(run.expiresAt)));
    const review = reviewButton("Review request", () => reviewDecision(run), run.id);
    review.setAttribute("aria-label", "Review request: " + nameOf(run) + " on " + run.machineLabel);
    item.append(words, review);
    return item;
  }
  function historyRow(run) {
    const item = make("li");
    item.id = "run-" + run.id;
    const disclosure = make("details", "run");
    const summary = make("summary");
    const [label, tone] = Object.hasOwn(FACTS, run.status) ? FACTS[run.status] : ["Status unavailable", "attention"];
    const pill = make("span", "pill", label);
    pill.dataset.tone = tone;
    summary.dataset.focus = run.id;
    summary.append(make("strong", "", nameOf(run)), pill, make("span", "muted", run.machineLabel + " · " + when(run.requestedAt)));
    disclosure.append(summary);
    let built = false;
    const expand = () => {
      if (built) return;
      built = true;
      disclosure.append(runDetails(run));
    };
    disclosure.open = openedRuns.get(run.id) ?? active(run);
    if (disclosure.open) expand();
    disclosure.ontoggle = () => {
      if (disclosure.open) expand();
      if (disclosure.isConnected) openedRuns.set(run.id, disclosure.open);
    };
    item.append(disclosure);
    return item;
  }
  function renderActivity() {
    const scoped = state.runs.filter((run) => allMachines || !selection || run.machineId === selection);
    const pending = scoped.filter((run) => run.status === "pending").sort(recentFirst);
    const runs = scoped.filter((run) => run.status !== "pending").sort(historyFirst);
    $("activity").hidden = !selection && state.runs.length === 0;
    $("activity-scope").hidden = !selection;
    $("activity-scope").setAttribute("aria-pressed", String(allMachines));
    $("pending").hidden = pending.length === 0;
    replace("requests", pending, () => pending.map(pendingRow));
    const visible = runs.slice(0, limit);
    replace("runs", visible, () => visible.map(historyRow));
    $("older").hidden = limit >= runs.length;
    show("empty-activity", runs.length ? "" : pending.length ? "No previous runs in this view." : "No command requests or runs in this view.");
  }
  function render() {
    const disabled = !state?.enabled;
    $("workspace").hidden = disabled;
    if (disabled) return;
    for (const key of openedRuns.keys()) if (!state.runs.some((run) => run.id === key)) openedRuns.delete(key);
    $("empty-inventory").hidden = !!state.machines.length;
    if (!chosen() && !state.runs.some((run) => run.machineId === selection)) selection = state.machines[0]?.id;
    const counts = new Map();
    for (const run of state.runs) if (run.status === "pending") counts.set(run.machineId, (counts.get(run.machineId) || 0) + 1);
    const inventory = state.machines.map((device) => ({ id: device.id, label: device.label, platform: device.platform, status: device.status, transport: device.transport, pending: counts.get(device.id) || 0 }));
    replace("devices", [selection, inventory], () => inventory.map((device) => deviceRow(device, device.pending)));
    renderDevice(chosen());
    renderActivity();
    for (const control of $("workspace").querySelectorAll("[data-review]")) control.disabled = stale;
  }

  function followLink() {
    if (!link || stale || !state?.enabled || saving) return;
    const id = link;
    link = undefined;
    const run = state.runs.find((entry) => entry.id === id);
    if (!run) {
      show("link-status", "This command request is no longer in recent activity.");
      return;
    }
    if ($("review").open) $("review").close();
    show("link-status", "");
    selection = run.machineId;
    allMachines = false;
    const history = state.runs.filter((entry) => entry.machineId === selection && entry.status !== "pending").sort(historyFirst);
    limit = Math.max(activityPageSize, history.findIndex((entry) => entry.id === id) + 1);
    openedRuns.set(id, true);
    render();
    const row = $("run-" + id);
    row?.scrollIntoView({ block: "nearest" });
    if (run.status === "pending") {
      row?.querySelector("button")?.focus({ preventScroll: true });
      reviewDecision(run);
    } else {
      const disclosure = row?.querySelector("details");
      if (disclosure) {
        disclosure.open = true;
        disclosure.querySelector("summary").focus({ preventScroll: true });
      }
    }
  }
  function startReview(review) {
    if (stale || $("review").open) return;
    reviewing = review;
    text("review-title", review.id ? "Review command request" : "Review command");
    text("review-instruction", review.id ? "Check the machine, exact command and consequences before deciding." : "Submitting creates an approval request. Approve it separately to run the command.");
    $("review-details").replaceChildren(
      facts(["Machine", review.machineLabel], ["Target", review.target || "Target unavailable"], ["Operation", review.label],
        Object.hasOwn(SOURCE, review.source) && ["Requested by", SOURCE[review.source]],
        Number.isFinite(review.timeoutMs) && ["Timeout", duration(review.timeoutMs)],
        review.expiresAt && ["Expires", when(review.expiresAt)]),
      block("Exact command", review.command, true), block("Consequences", review.consequences || "No consequences were recorded."),
    );
    text("confirm", review.id ? "Approve and run" : "Request approval");
    $("deny").hidden = !review.id;
    show("review-error", "");
    updateReview();
    $("review").showModal();
  }
  function reviewRequest(device, operation, onSaved) {
    startReview({ ...operation, id: undefined, commandId: operation.id, machineId: device.id,
      machineLabel: device.label, target: device.target, requestId: crypto.randomUUID(), onSaved });
  }
  function reviewDecision(run) {
    startReview({ ...run, label: nameOf(run) });
  }
  function reviewProblem() {
    if (stale) return "Refresh the machine list before continuing.";
    if (!reviewing) return "";
    if (reviewing.id) {
      const run = state.runs.find(({ id }) => id === reviewing.id);
      if (run?.status !== "pending") return "This request was updated. Close this review to see its current status.";
      return "";
    }
    const device = state.machines.find(({ id }) => reviewing.machineId === id);
    const command = device?.commands.find(({ id }) => reviewing.commandId === id);
    if (!device || device.target !== reviewing.target || device.label !== reviewing.machineLabel || (reviewing.commandId ?
      !command || command.command !== reviewing.command || command.consequences !== reviewing.consequences || command.timeoutMs !== reviewing.timeoutMs :
      !device.allowOneOff || device.timeoutMs !== reviewing.timeoutMs)) {
      return "Machine settings changed. Close this review and review the operation again.";
    }
    return "";
  }
  function updateReview() {
    if (!reviewing) return;
    const problem = reviewProblem();
    $("confirm").disabled = saving || !!problem;
    $("deny").disabled = saving || !!problem;
    $("close-review").disabled = saving;
    show("review-error", problem || reviewing.error || "");
  }
  const unknownChange = "Zorro didn’t confirm the request. Refresh to check its status before trying again.";
  function readError(response, data, changesState) {
    if (response.status === 401 || response.redirected) return "Your sign-in has ended. Reload the page to sign in again.";
    if (typeof data?.error === "string") return data.error.slice(0, 400);
    if (response.status === 404) return "The machines plugin is unavailable.";
    return changesState ? unknownChange : "Zorro couldn’t read the machine list. Try again.";
  }
  async function api(path, body) {
    let response;
    try {
      response = await fetch(path, {
        cache: "no-store", signal: AbortSignal.timeout(12_000),
        ...(body && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      });
    } catch {
      throw new Error(body ? unknownChange : "Couldn’t reach Zorro. Try refreshing.");
    }
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) throw new Error(readError(response, data, !!body));
    return data;
  }
  function scheduleRefresh() {
    clearTimeout(refreshTimer);
    if (document.hidden || saving) return;
    refreshTimer = setTimeout(() => void refresh(), state?.runs.some(active) ? 1_000 : 5_000);
  }
  function isRun(run) {
    return run && typeof run.id === "string" && typeof run.machineId === "string" && typeof run.machineLabel === "string" &&
      typeof run.status === "string" && typeof run.command === "string";
  }
  function isDevice(device) {
    return device && typeof device.id === "string" && typeof device.label === "string" && Array.isArray(device.commands) &&
      device.commands.every((command) => command && typeof command.id === "string" && typeof command.command === "string" && typeof command.label === "string");
  }
  function refresh(manual = false) {
    if (refreshing) return refreshing;
    clearTimeout(refreshTimer);
    if (manual) show("load-status", "Refreshing machines…");
    $("refresh").setAttribute("aria-disabled", "true");
    refreshing = (async () => {
      try {
        const result = await api("/machines/state");
        if (typeof result.enabled !== "boolean" || !Array.isArray(result.machines) || !Array.isArray(result.runs) ||
          !result.runs.every(isRun) || !result.machines.every(isDevice)) {
          throw new Error("Zorro returned an unreadable machine list.");
        }
        state = result;
        stale = false;
        render();
        if (result.enabled) show("load-status", manual ? "Machines refreshed." : "");
        else show("load-status", result.problem || "Machine management is disabled in Zorro’s configuration.");
        show("load-error", "");
        followLink();
        text("last-refresh", "Updated " + displayTime.format(new Date()));
      } catch (error) {
        stale = true;
        render();
        show("load-status", "");
        show("load-error", error.message + (state?.enabled ? " Showing the last successful refresh." : ""));
      } finally {
        refreshing = undefined;
        $("refresh").removeAttribute("aria-disabled");
        updateReview();
        scheduleRefresh();
      }
    })();
    return refreshing;
  }
  async function submit(decision) {
    if (!reviewing || saving || reviewProblem()) return;
    const review = reviewing;
    saving = true;
    clearTimeout(refreshTimer);
    review.error = "";
    updateReview();
    show("action-status", "");
    try {
      await refreshing;
      const problem = reviewProblem();
      if (problem) throw new Error(problem);
      const data = review.id ? await api("/machines/decide", { id: review.id, decision }) : await api("/machines/request", {
        machineId: review.machineId, requestId: review.requestId,
        ...(review.commandId ? { commandId: review.commandId } : { command: review.command, consequences: review.consequences }),
      });
      if (!isRun(data.run)) throw new Error(unknownChange);
      const run = data.run;
      const current = state.runs.find(({ id }) => id === run.id);
      if (!current || Date.parse(current.updatedAt) <= Date.parse(run.updatedAt)) {
        state.runs = [run, ...state.runs.filter(({ id }) => id !== run.id)];
      }
      const final = state.runs.find(({ id }) => id === run.id);
      $("review").close();
      review.onSaved?.();
      render();
      if (document.activeElement === document.body) $("activity-title").focus();
      const label = Object.hasOwn(FACTS, final.status) ? FACTS[final.status][0] : "Status unavailable";
      show("action-status", final.machineLabel + " · " + nameOf(final) + " · " + label);
    } catch (error) {
      review.error = error.message;
    } finally {
      saving = false;
      updateReview();
      void refresh();
    }
  }

  $("activity-title").tabIndex = -1;
  $("activity-scope").onclick = () => {
    allMachines = !allMachines;
    limit = activityPageSize;
    renderActivity();
    for (const control of $("requests").querySelectorAll("[data-review]")) control.disabled = stale;
  };
  $("older").onclick = () => {
    const index = limit;
    limit += activityPageSize;
    renderActivity();
    $("runs").querySelectorAll("summary")[index]?.focus();
  };
  $("refresh").onclick = () => void refresh(true);
  $("close-review").onclick = () => $("review").close();
  $("review").oncancel = (event) => { if (saving) event.preventDefault(); };
  $("review").onclose = () => { if (!$("review").open) reviewing = undefined; };
  $("confirm").onclick = () => void submit("approve");
  $("deny").onclick = () => void submit("deny");
  window.addEventListener("hashchange", () => {
    link = linkedRun();
    if (!link) show("link-status", "");
    else followLink();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) clearTimeout(refreshTimer);
    else void refresh();
  });
  void refresh();
})();
`;
