/** The page at /connections: sign in to apps, sign out, set permissions, and decide on requests. */
import { createHash } from "node:crypto";

const STYLE = `
  :root { color-scheme: light dark; --bg: light-dark(#fbfaf8, #161514); --fg: light-dark(#1d1b19, #ece8e3);
    --dim: light-dark(#6f6963, #a19a92); --soft: light-dark(#ebe6df, #2c2926); --line: light-dark(#ddd6cd, #35312d);
    --go: light-dark(#b3361f, #f0785f); }
  * { box-sizing: border-box; } [hidden] { display: none !important; }
  body { margin: 0 auto; max-width: 720px; padding: 0 16px calc(24px + env(safe-area-inset-bottom));
    background: var(--bg); color: var(--fg); font: 16px/1.5 system-ui, sans-serif; }
  a { color: var(--go); } header a { text-decoration: none; }
  header { display: flex; align-items: center; gap: 12px; padding: 12px 0; border-bottom: 1px solid var(--line); }
  h1 { font-size: 18px; margin: 0; } h2 { font-size: 16px; margin: 24px 0 8px; } h3 { font-size: 16px; margin: 0; }
  ul { list-style: none; margin: 0; padding: 0; }
  li { padding: 12px 0; border-bottom: 1px solid var(--line); overflow-wrap: anywhere; }
  .focus { border-left: 3px solid var(--go); padding-left: 12px; }
  .app { display: flex; align-items: center; gap: 12px; } .app > div { flex: 1; min-width: 0; }
  .dim { color: var(--dim); font-size: 14px; }
  .row { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
  button, .button { display: inline-flex; align-items: center; justify-content: center; font: inherit; font-size: 15px;
    font-weight: 600; color: var(--fg); background: var(--soft); border: 0; border-radius: 12px; padding: 0 16px;
    min-height: 44px; cursor: pointer; text-decoration: none; }
  .main { color: var(--bg); background: var(--go); } button:disabled { opacity: .5; cursor: default; }
  :focus-visible { outline: 2px solid var(--go); outline-offset: 1px; }
  pre { background: var(--soft); border-radius: 8px; padding: 12px; margin: 8px 0 0; font: 14px/1.5 ui-monospace, monospace;
    white-space: pre-wrap; overflow-wrap: anywhere; }
  summary { cursor: pointer; }
  label { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-top: 8px; }
  label > span { flex: 1; min-width: 0; }
  select, input { font: inherit; font-size: 16px; color: var(--fg); background: var(--soft); border: 0;
    border-radius: 12px; padding: 0 12px; min-height: 44px; max-width: 60%; } select:disabled { opacity: .5; }
  #note { min-height: 24px; margin: 12px 0 0; font-size: 14px; color: var(--dim); } #note.bad { color: var(--go); }
`;

// The script must not contain backslashes, backticks or a dollar sign before a brace: they mean something here.
const SCRIPT = `
  const $ = (id) => document.getElementById(id);
  const el = (tag, props, ...kids) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...kids);
    return node;
  };
  const STATES = {
    READY: "Ready", ACTIVE: "Connected", NONE: "Not connected", UNAVAILABLE: "Unavailable",
    INITIALIZING: "Waiting for sign-in", INITIATED: "Waiting for sign-in",
    EXPIRED: "Sign-in expired", REVOKED: "Access was revoked", FAILED: "Sign-in failed", INACTIVE: "Turned off",
  };
  const RESULTS = {
    approved: "Approved, about to run", running: "Running", succeeded: "Done", failed: "Failed",
    uncertain: "Unknown outcome", denied: "Denied", expired: "Expired",
    revoked: "Withdrawn because you changed the permissions",
  };
  const MODES = { allow: "Allow", ask: "Ask me", deny: "Deny", none: "No exception" };
  const SETTINGS = {
    reads: ["Reading", ["allow", "ask", "deny"]],
    changes: ["Changing anything", ["ask", "deny"]],
    background: ["Reading in the background", ["allow", "deny"]],
  };
  const signIn = new Map();
  /** The apps whose permissions are unfolded. A redraw must not close them. */
  const unfolded = new Set();
  let state, shown, opened = "";

  const when = (at) => new Date(at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
  const note = (text, bad) => { $("note").textContent = text; $("note").className = bad ? "bad" : ""; };
  async function call(path, body) {
    let response;
    try {
      response = await fetch(path, body && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    } catch {
      throw new Error("Couldn’t reach Zorro. Try again.");
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "Something went wrong. You may need to sign in again.");
    return data;
  }
  const button = (label, main, task) => el("button", {
    type: "button", textContent: label, className: main ? "main" : "",
    onclick: async (event) => {
      const row = [...event.currentTarget.parentElement.querySelectorAll("button")];
      for (const each of row) each.disabled = true;
      note("");
      try { await task(); } catch (error) { note(error.message, true); }
      for (const each of row) each.disabled = false;
      await refresh();
    },
  });

  function appRow(app) {
    if (app.connected) signIn.delete(app.toolkit);
    const row = el("li", { className: "app" }, el("div", {},
      el("h3", { textContent: app.name }),
      el("div", { className: "dim", textContent: STATES[app.status] || app.status })));
    if (signIn.has(app.toolkit))
      row.append(el("a", { className: "button main", href: signIn.get(app.toolkit), target: "_blank", rel: "noopener noreferrer", textContent: "Open sign-in" }));
    else if (!app.connected && app.status !== "UNAVAILABLE")
      row.append(button(app.status === "NONE" ? "Connect" : "Reconnect", true, async () => {
        signIn.set(app.toolkit, (await call("/connections/connect", { toolkit: app.toolkit })).url);
        note("Open the sign-in, finish there, then come back.");
        draw();
      }));
    if (app.managed && app.connected)
      row.append(button("Disconnect", false, async () => {
        if (!confirm("Disconnect " + app.name + "? Zorro loses access until you sign in again.")) return;
        await call("/connections/disconnect", { toolkit: app.toolkit });
        note(app.name + " is disconnected.");
      }));
    return row;
  }
  const nameOf = (toolkit) => (state.apps.find((app) => app.toolkit === toolkit) || { name: toolkit }).name;
  async function permit(body) {
    const before = state.permissions.changes[0];
    const { changes } = await call("/connections/policy", body);
    const latest = changes[0];
    const saved = latest && (!before || latest.at !== before.at);
    note(saved && latest.revoked ? "Saved. Requests to this app that had not run were withdrawn: " + latest.revoked + "." : "Saved.");
  }
  function setting(policy, key) {
    const [label, modes] = SETTINGS[key];
    const select = el("select", { id: "policy-" + policy.toolkit + "-" + key },
      ...modes.map((mode) => el("option", { value: mode, textContent: MODES[mode] })));
    select.value = policy[key];
    select.onchange = async () => {
      select.disabled = true;
      try { await permit({ toolkit: policy.toolkit, [key]: select.value }); } catch (error) { note(error.message, true); }
      // Redraw in any case: a choice that was not saved must not stay on the page.
      shown = "";
      await loading;
      await refresh();
    };
    return el("label", {}, el("span", { textContent: label }), select);
  }
  function permissionRow(policy) {
    const { toolkit, exceptions } = policy;
    const summary = "Reading: " + MODES[policy.reads] + " · Changes: " + MODES[policy.changes]
      + (policy.background === "deny" ? " · Background: Deny" : "")
      + (exceptions.length ? " · Exceptions: " + exceptions.length : "");
    const box = el("details", { open: unfolded.has(toolkit) },
      el("summary", { id: "policy-" + toolkit }, nameOf(toolkit) + " ", el("div", { className: "dim", textContent: summary })),
      ...Object.keys(SETTINGS).map((key) => setting(policy, key)));
    box.ontoggle = () => { if (box.open) unfolded.add(toolkit); else unfolded.delete(toolkit); };
    if (policy.replies !== undefined)
      box.append(el("p", { className: "dim", textContent: policy.replies
        ? "Your Telegram channel is on, so its replies to you are sent without asking. Deny changes to stop them."
        : "No replies are sent through a Telegram channel." }));
    for (const { tool, mode } of exceptions)
      box.append(el("div", { className: "app" },
        el("div", {}, tool, el("div", { className: "dim", textContent: MODES[mode] })),
        button("Remove", false, () => permit({ toolkit, tool, mode: null }))));
    return el("li", {}, box);
  }
  function changeRow(change) {
    const what = SETTINGS[change.what] ? SETTINGS[change.what][0] : change.what;
    return el("li", {},
      nameOf(change.toolkit) + " · " + what + ": " + MODES[change.from] + " → " + MODES[change.to],
      el("div", { className: "dim", textContent: when(change.at) + (change.revoked ? " · requests withdrawn: " + change.revoked : "") }));
  }
  function requestRow(request) {
    const pending = request.status === "pending";
    const payload = el("pre", { textContent: JSON.stringify(JSON.parse(request.payload), null, 2) });
    const id = "request-" + request.id;
    const row = el("li", { id, className: location.hash === "#" + id ? "focus" : "" },
      el("h3", { textContent: request.name }),
      el("div", { className: "dim", textContent: request.slug + " · " + request.toolkit + (request.account ? " · account " + request.account : "") }),
      el("div", { className: "dim", textContent: pending ? "Expires " + when(request.expiresAt) : (RESULTS[request.status] || request.status) + " · " + when(request.updatedAt) }));
    if (request.error) row.append(el("div", { textContent: request.error }));
    if (!pending) {
      row.append(el("details", {}, el("summary", { textContent: "Details" }), payload,
        ...(request.result ? [el("pre", { textContent: request.result })] : [])));
      return row;
    }
    const decide = (decision) => async () => {
      await call("/connections/decide", { id: request.id, digest: request.digest, decision });
      note(decision === "approve" ? "Approved." : "Denied.");
    };
    row.append(payload, el("div", { className: "row" },
      button("Approve", true, decide("approve")), button("Deny", false, decide("deny"))));
    return row;
  }
  function draw() {
    $("warning").hidden = !state.warning;
    $("warning").textContent = state.warning || "";
    $("apps").replaceChildren(...state.apps.map(appRow));
    // Oldest first, so a new request never moves the buttons of one being read.
    const waiting = state.requests.filter((request) => request.status === "pending").reverse();
    $("waiting").replaceChildren(...waiting.map(requestRow));
    $("none").hidden = waiting.length > 0;
    const past = state.requests.filter((request) => request.status !== "pending").slice(0, 50);
    $("past").replaceChildren(...past.map(requestRow));
    $("history").hidden = past.length === 0;
    const focused = document.activeElement ? document.activeElement.id : "";
    const { toolkits, changes } = state.permissions;
    $("permissions").replaceChildren(...toolkits.map(permissionRow));
    if (focused.startsWith("policy-") && $(focused)) $(focused).focus();
    $("changes").replaceChildren(...changes.map(changeRow));
    $("changed").hidden = changes.length === 0;
    // Filled once: what is being typed for an exception stays, and the apps only change with a restart.
    if (!$("exception-app").options.length)
      $("exception-app").append(...toolkits.map(({ toolkit }) => el("option", { value: toolkit, textContent: nameOf(toolkit) })));
    if (opened !== location.hash) show();
  }
  // "#request-<id>" opens the page at one request. The rows come after the page has loaded, so the browser cannot.
  function show() {
    opened = location.hash;
    if (!opened) return;
    const row = $(opened.slice(1));
    if (row) row.scrollIntoView({ block: "center" });
    else note("That request is no longer listed.");
  }
  let loading;
  const refresh = () => (loading ??= call("/connections/state").then((next) => {
    // Redrawing an unchanged page could swallow a tap or close what is being read.
    const text = JSON.stringify(next);
    if (text === shown) return;
    shown = text;
    state = next;
    draw();
  }).catch((error) => note(error.message, true)).finally(() => { loading = undefined; }));
  $("exception-add").append(button("Save exception", false, async () => {
    const tool = $("exception-tool").value.trim();
    if (!tool) throw new Error("Enter the name of a tool, such as GMAIL_FETCH_EMAILS.");
    await permit({ toolkit: $("exception-app").value, tool, mode: $("exception-mode").value });
    $("exception-tool").value = "";
  }));
  addEventListener("hashchange", () => { if (state) draw(); });
  document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });
  setInterval(() => { if (!document.hidden) refresh(); }, 10000);
  refresh();
`;

export const PAGE = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Connections · Zorro</title>
<style>${STYLE}</style>
<header><a href="/">← Chat</a><h1>Connections</h1></header>
<p id="note" role="status"></p>
<p id="warning" hidden></p>
<main>
  <h2>Waiting for you</h2>
  <p id="none" class="dim">No requests.</p>
  <ul id="waiting"></ul>
  <h2>Apps</h2>
  <ul id="apps"></ul>
  <h2>Permissions</h2>
  <p class="dim">Anything not known to only read counts as a change, and a change never runs without your approval. Background covers schedules, channels and the inbox: nobody is there to ask, so reading set to “Ask me” does not run for channels or the inbox. Changing a permission withdraws the app’s requests that have not run.</p>
  <ul id="permissions"></ul>
  <details><summary>Add an exception for one tool</summary>
    <label><span>App</span><select id="exception-app"></select></label>
    <label><span>Tool name</span><input id="exception-tool" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="GMAIL_FETCH_EMAILS"></label>
    <label><span>Rule</span><select id="exception-mode"><option value="ask">Ask me</option><option value="deny">Deny</option><option value="allow">Allow, for reading only</option></select></label>
    <div id="exception-add" class="row"></div>
  </details>
  <section id="changed" hidden><h2>Permission changes</h2><ul id="changes"></ul></section>
  <section id="history" hidden><h2>Earlier requests</h2><ul id="past"></ul></section>
</main>
<script>${SCRIPT}</script>
</html>`;

export const PAGE_POLICY = [
  "default-src 'none'",
  `script-src 'sha256-${createHash("sha256").update(SCRIPT).digest("base64")}'`,
  "style-src 'unsafe-inline'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");
