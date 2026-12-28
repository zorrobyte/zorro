/** The page at /feedback: why Zorro wrote, what the owner thinks of it, mutes, limits and commitments. */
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
  h1 { font-size: 18px; margin: 0; } h2 { font-size: 16px; margin: 28px 0 8px; } h3 { font-size: 16px; margin: 0; }
  ul { list-style: none; margin: 0; padding: 0; }
  li { padding: 12px 0; border-bottom: 1px solid var(--line); overflow-wrap: anywhere; }
  li.linked { outline: 2px solid var(--go); outline-offset: 4px; border-radius: 4px; }
  .text { white-space: pre-wrap; } .dim { color: var(--dim); font-size: 14px; }
  .row { display: flex; flex-wrap: wrap; align-items: end; gap: 8px; margin-top: 8px; }
  button { font: inherit; font-size: 15px; font-weight: 600; color: var(--fg); background: var(--soft); border: 0;
    border-radius: 12px; padding: 0 16px; min-height: 44px; cursor: pointer; }
  button[aria-pressed=true], .main { color: var(--bg); background: var(--go); }
  button:disabled { opacity: .5; cursor: default; }
  :focus-visible { outline: 2px solid var(--go); outline-offset: 1px; }
  form { display: grid; gap: 12px; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); align-items: end; }
  label { display: grid; gap: 4px; font-size: 14px; color: var(--dim); }
  input { width: 100%; font: inherit; font-size: 16px; color: var(--fg); background: var(--bg); min-height: 44px;
    border: 1px solid var(--line); border-radius: 12px; padding: 0 12px; }
  details { margin-top: 8px; } summary { cursor: pointer; } details ul { margin: 4px 0 0; }
  details li { padding: 4px 0; border: 0; } blockquote { margin: 4px 0; padding-left: 12px; border-left: 3px solid var(--line); }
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
  const opened = new Set();
  let state, shown, jumped = false;

  const when = (at) => new Date(at).toLocaleString([], { dateStyle: "medium", timeStyle: "short", timeZone: state.timezone });
  const note = (text, bad) => { $("note").textContent = text; $("note").className = bad ? "bad" : ""; };
  const dim = (text) => el("div", { className: "dim", textContent: text });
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
  function button(label, path, body, { pressed, done } = {}) {
    const node = el("button", { type: "button", textContent: label });
    if (pressed !== undefined) node.setAttribute("aria-pressed", String(pressed));
    node.onclick = async () => {
      const row = [...node.parentElement.querySelectorAll("button")];
      for (const each of row) each.disabled = true;
      note("");
      try { await call(path, body); note(done || "Saved."); } catch (error) { note(error.message, true); }
      for (const each of row) each.disabled = false;
      await refresh();
    };
    return node;
  }
  function link({ href, label }) {
    const node = el("a", { href, textContent: label });
    if (!href.startsWith("/")) { node.target = "_blank"; node.rel = "noopener noreferrer"; }
    return node;
  }
  // Stays open when the list is drawn again.
  function fold(key, title, ...kids) {
    const node = el("details", { open: opened.has(key) }, el("summary", { textContent: title }), ...kids);
    node.ontoggle = () => { if (node.open) opened.add(key); else opened.delete(key); };
    return node;
  }

  function nudgeRow(nudge) {
    const rate = (value) => ({ id: nudge.id, rating: nudge.rating === value ? null : value });
    const row = el("li", { id: "nudge-" + nudge.id },
      el("div", { className: "text", textContent: nudge.text }),
      dim([when(nudge.sentAt), nudge.label, nudge.reaction && "You reacted " + nudge.reaction, nudge.dismissed && "Dismissed"].filter(Boolean).join(" · ")));
    const buttons = el("div", { className: "row" },
      button("Useful", "/feedback/rate", rate("useful"), { pressed: nudge.rating === "useful" }),
      button("Not useful", "/feedback/rate", rate("not_useful"), { pressed: nudge.rating === "not_useful" }),
      button(nudge.dismissed ? "Undo dismiss" : "Dismiss", "/feedback/dismiss", { id: nudge.id, dismissed: !nudge.dismissed }));
    const category = state.categories.find((entry) => entry.name === nudge.category);
    if (!nudge.requested && !category?.muted)
      buttons.append(button("Mute " + nudge.label, "/feedback/mute", { category: nudge.category, muted: true }, { done: nudge.label + " is muted." }));
    const links = el("div", { className: "row" });
    if (nudge.original) links.append(link(nudge.original));
    if (nudge.message) links.append(link({ href: nudge.message, label: "Show in chat" }));
    row.append(buttons, fold("why:" + nudge.id, "Why did I get this?",
      el("ul", {}, ...nudge.why.map((reason) => el("li", { textContent: reason }))),
      dim("What Zorro saw"), el("blockquote", { className: "text", textContent: nudge.detail }), links));
    return row;
  }
  function pendingRow(event) {
    const row = el("li", {}, el("h3", { textContent: event.title }),
      dim([event.label, event.source, event.waiting].filter(Boolean).join(" · ")),
      el("div", { className: "text", textContent: event.detail }));
    if (event.removable)
      row.append(el("div", { className: "row" }, button("Dismiss", "/feedback/pending/dismiss", { id: event.id }, { done: "Zorro will not write about it." })));
    return row;
  }
  function categoryRow(category) {
    const body = { category: category.name };
    const about = category.muted
      ? (category.until ? "Muted until " + when(category.until) : "Muted")
      : category.pace;
    const row = el("li", {}, el("h3", { textContent: category.label }), dim(about), dim(category.record));
    row.append(el("div", { className: "row" }, ...(category.muted
      ? [button("Unmute", "/feedback/mute", { ...body, muted: false })]
      : [button("Mute for a week", "/feedback/mute", { ...body, muted: true, days: 7 }), button("Mute", "/feedback/mute", { ...body, muted: true })])));
    return row;
  }
  function commitmentRow(item) {
    const open = item.status === "open";
    const about = open
      ? (item.nextAt ? "Next follow-up " + when(item.nextAt) : "No more follow-ups planned")
      : (item.status === "done" ? "Done " : "Dropped ") + when(item.closedAt);
    const row = el("li", { id: "commitment-" + item.id }, el("h3", { textContent: item.title }),
      dim([item.party && "With " + item.party, about].filter(Boolean).join(" · ")));
    const change = (label, body) => button(label, "/feedback/commitments/update", { id: item.id, ...body });
    row.append(
      el("div", { className: "row" }, ...(open
        ? [change("Done", { status: "done" }), change("Not now, ask in a week", { days: 7 }), change("Drop", { status: "dropped" })]
        : [change("Reopen", { status: "open" })])),
      fold("evidence:" + item.id, "Evidence", ...item.evidence.map((entry) => el("div", {},
        el("blockquote", { className: "text", textContent: entry.quote }),
        dim(when(entry.at)), ...(entry.href ? [link({ href: entry.href, label: "Open your message" })] : [])))));
    return row;
  }

  function fill(id, rows, empty) {
    $(id).replaceChildren(...(rows.length ? rows : [el("li", { className: "dim", textContent: empty })]));
  }
  const FIELDS = ["dailyLimit", "modelDailyLimit", "spacingMinutes", "sourceCooldownMinutes", "sourceDailyLimit"];
  function draw() {
    $("status").textContent = state.status;
    $("today").textContent = state.today.sent + " of " + state.settings.dailyLimit + " messages and " +
      state.today.reviews + " of " + state.settings.modelDailyLimit + " model reviews used today.";
    fill("nudges", state.nudges.map(nudgeRow), "Zorro has not written to you by itself yet.");
    fill("pending", state.pending.map(pendingRow), "Nothing is waiting.");
    fill("categories", state.categories.map(categoryRow), "");
    fill("commitments", state.commitments.filter((item) => item.status === "open").map(commitmentRow), "No open commitments.");
    const closed = state.commitments.filter((item) => item.status !== "open");
    $("closed").replaceChildren(...closed.map(commitmentRow));
    $("history").hidden = closed.length === 0;
    // Never overwrites a limit that is being changed.
    if (!$("limits").contains(document.activeElement)) for (const name of FIELDS) {
      $(name).defaultValue = $(name).value = String(state.settings[name]);
    }
    if (!jumped) jump();
  }
  function jump() {
    jumped = true;
    let id;
    try { id = decodeURIComponent(location.hash.slice(1)); } catch { return; }
    for (const other of document.querySelectorAll(".linked")) other.classList.remove("linked");
    const target = id && $(id);
    if (!target) return;
    if (target.closest("details")) target.closest("details").open = true;
    target.classList.add("linked");
    target.scrollIntoView({ block: "center" });
  }

  let loading;
  const refresh = () => (loading ??= call("/feedback/data").then((next) => {
    // Redrawing an unchanged page could swallow a tap or close what is being read.
    const text = JSON.stringify(next);
    if (text === shown) return;
    shown = text;
    state = next;
    draw();
  }).catch((error) => note(error.message, true)).finally(() => { loading = undefined; }));

  function form(id, submit) {
    $(id).onsubmit = async (event) => {
      event.preventDefault();
      const send = event.target.querySelector("button");
      send.disabled = true;
      note("");
      try { await submit(event.target); note("Saved."); } catch (error) { note(error.message, true); }
      send.disabled = false;
      document.activeElement?.blur();
      await refresh();
    };
  }
  form("limits", () => {
    const changed = FIELDS.filter(name => $(name).value !== $(name).defaultValue);
    if (changed.length) return call("/feedback/settings", Object.fromEntries(changed.map(name => [name, Number($(name).value)])));
  });
  form("add", async (target) => {
    const data = Object.fromEntries([...new FormData(target)].filter(([, value]) => value));
    await call("/feedback/commitments", data);
    target.reset();
  });
  window.onhashchange = jump;
  document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });
  setInterval(() => { if (!document.hidden) refresh(); }, 15000);
  refresh();
`;

const limit = (name: string, label: string, max: number) =>
  `<label>${label}<input id="${name}" name="${name}" type="number" inputmode="numeric" min="0" max="${max}" step="1" required></label>`;

export const PAGE = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Feedback · Zorro</title>
<style>${STYLE}</style>
<header><a href="/">← Chat</a><h1>Feedback</h1></header>
<p id="note" role="status"></p>
<main>
  <p id="status"></p>
  <p id="today" class="dim"></p>
  <h2>What Zorro wrote to you by itself</h2>
  <ul id="nudges"></ul>
  <h2>Commitments</h2>
  <p class="dim">Things you wait for or promised. Zorro adds them from your own words, and checks back a few times.</p>
  <ul id="commitments"></ul>
  <details><summary>Add a commitment</summary>
    <form id="add">
      <label>What is it?<input name="title" maxlength="140" required></label>
      <label>Who with? (optional)<input name="party" maxlength="100"></label>
      <label>What shows it?<input name="quote" maxlength="500" required></label>
      <label>Follow up (optional)<input name="followUpAt" type="datetime-local"></label>
      <button class="main">Add</button>
    </form>
  </details>
  <details id="history" hidden><summary>Closed commitments</summary><ul id="closed"></ul></details>
  <h2>Waiting for a review</h2>
  <ul id="pending"></ul>
  <h2>Categories</h2>
  <p class="dim">Your ratings, reactions and dismissals make a category rarer or more frequent. A mute stops it. Reminders and notices you asked for still arrive.</p>
  <ul id="categories"></ul>
  <h2>Limits</h2>
  <form id="limits">
    ${limit("dailyLimit", "Messages a day", 50)}
    ${limit("modelDailyLimit", "Model reviews a day", 50)}
    ${limit("spacingMinutes", "Minutes between messages", 1440)}
    ${limit("sourceCooldownMinutes", "Minutes between messages from one source", 10080)}
    ${limit("sourceDailyLimit", "Messages a day from one source", 50)}
    <button class="main">Save limits</button>
  </form>
  <p><a href="/desk#settings">Quiet hours, review times and pauses →</a></p>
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
