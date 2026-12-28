/** The page at /watches: what each page check found, when the next one is due, and pause, resume and check now. */
import { createHash } from "node:crypto";

const STYLE = `
  :root { color-scheme: light dark; --bg: light-dark(#fbfaf8, #161514); --fg: light-dark(#1d1b19, #ece8e3);
    --dim: light-dark(#6f6963, #a19a92); --soft: light-dark(#ebe6df, #2c2926); --line: light-dark(#ddd6cd, #35312d);
    --go: light-dark(#b3361f, #f0785f); }
  * { box-sizing: border-box; }
  body { margin: 0 auto; max-width: 720px; padding: 0 16px calc(24px + env(safe-area-inset-bottom));
    background: var(--bg); color: var(--fg); font: 16px/1.5 system-ui, sans-serif; }
  a { color: var(--go); } header a { text-decoration: none; }
  header { display: flex; align-items: center; gap: 12px; padding: 12px 0; border-bottom: 1px solid var(--line); }
  h1 { font-size: 18px; margin: 0; } h2 { font-size: 16px; margin: 0; }
  ul { list-style: none; margin: 0; padding: 0; }
  li { padding: 16px 0; border-bottom: 1px solid var(--line); overflow-wrap: anywhere; }
  .dim { color: var(--dim); font-size: 14px; } .bad { color: var(--go); }
  dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 2px 12px; margin: 8px 0 0; font-size: 14px; }
  dt { color: var(--dim); } dd { margin: 0; }
  .row { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
  button { font: inherit; font-size: 15px; font-weight: 600; color: var(--fg); background: var(--soft); border: 0;
    border-radius: 12px; padding: 0 16px; min-height: 44px; cursor: pointer; }
  button:disabled { opacity: .5; cursor: default; }
  :focus-visible { outline: 2px solid var(--go); outline-offset: 1px; }
  details { margin-top: 8px; } summary { cursor: pointer; min-height: 32px; }
  details li { padding: 8px 0; border: 0; font-size: 14px; }
  #note { min-height: 24px; margin: 12px 0 0; font-size: 14px; color: var(--dim); } #note.bad { color: var(--go); }
`;

// The script must not contain backslashes, backticks or a dollar sign before a brace: they mean something here.
const SCRIPT = `
  const $ = (id) => document.getElementById(id);
  const el = (tag, props, ...kids) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...kids.filter(Boolean));
    return node;
  };
  const STATES = { checking: "Checking now", paused: "Paused", failing: "Cannot be read", stale: "Reading is out of date",
    watching: "Watching", complete: "Finished", cancelled: "Cancelled", expired: "Expired" };
  const OUTCOMES = { first: "First reading", unchanged: "No change", changed: "Changed", matched: "Phrase found",
    unmatched: "Phrase is gone", failed: "Failed", interrupted: "Cut off by a restart" };
  const TRIGGERS = { retry: "second try", manual: "you asked" };
  const opened = new Set();
  let state, shown, loading;

  const when = (at) => at === undefined ? "Never" : new Date(at).toLocaleString([], { dateStyle: "medium", timeStyle: "short", timeZone: state.timezone });
  const note = (text, bad) => { $("note").textContent = text; $("note").className = bad ? "bad" : ""; };
  const dim = (text) => el("div", { className: "dim", textContent: text });
  const source = (url, label) => el("a", { href: url, textContent: label, target: "_blank", rel: "noopener noreferrer" });
  const every = (minutes) => minutes < 1 ? Math.round(minutes * 60) + " seconds" : minutes + (minutes === 1 ? " minute" : " minutes");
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
  function button(label, path, id, done, question) {
    const node = el("button", { type: "button", textContent: label });
    node.onclick = async () => {
      if (question && !confirm(question)) return;
      node.disabled = true;
      note("");
      try { await call(path, { id }); note(done); } catch (error) { note(error.message, true); }
      node.disabled = false;
      await refresh();
    };
    return node;
  }
  function checkRow(check, url) {
    const facts = [when(check.at), TRIGGERS[check.trigger], check.recovered && "readable again",
      check.missed && "about " + check.missed + " missed before it"].filter(Boolean).join(" · ");
    return el("li", {},
      el("div", { className: check.outcome === "failed" ? "bad" : "", textContent: OUTCOMES[check.outcome] }),
      (check.summary || check.error) && el("div", { textContent: check.summary || check.error }),
      dim(facts), check.comparedAt && dim("Compared with the reading of " + when(check.comparedAt)),
      source(url, "Open source"));
  }
  function history(watch) {
    const list = el("ul", {}, ...watch.checks.map((check) => checkRow(check, watch.url)));
    const node = el("details", { open: opened.has(watch.id) }, el("summary", { textContent: "Check history" }), list);
    if (!watch.checks.length) list.append(el("li", { className: "dim", textContent: "No checks are recorded yet." }));
    const load = async () => {
      try {
        const { checks } = await call("/watches/history?id=" + encodeURIComponent(watch.id));
        if (checks.length) list.replaceChildren(...checks.map((check) => checkRow(check, watch.url)));
      } catch (error) { note(error.message, true); }
    };
    // Opening a list that is drawn open also fires this, so an open history is loaded again after each change.
    node.ontoggle = () => {
      if (!node.open) { opened.delete(watch.id); return; }
      opened.add(watch.id);
      if (watch.more) load();
    };
    return node;
  }
  function watchRow(watch) {
    const facts = el("dl", {});
    const fact = (name, value) => facts.append(el("dt", { textContent: name }), el("dd", { textContent: value }));
    fact("Last attempt", when(watch.checkedAt));
    fact("Last success", when(watch.succeededAt));
    if (watch.nextAt !== undefined) fact("Next scheduled", when(watch.nextAt));
    if (watch.retryAt !== undefined) fact("Next try", when(watch.retryAt));
    fact("Missed checks", watch.missed ? "About " + watch.missed : "None known");
    const active = watch.status === "active";
    const bad = watch.state === "failing" || watch.state === "stale";
    const row = el("li", {}, el("h2", { textContent: watch.title }),
      el("div", { className: bad ? "bad" : "dim", textContent: STATES[watch.state] }),
      source(watch.url, watch.url),
      dim("Every " + every(watch.minutes) + (watch.contains ? ", for “" + watch.contains + "”" : "") + (watch.once ? ", once" : "")),
      watch.error && el("div", { className: "bad", textContent: watch.error }),
      watch.stale && watch.succeededAt !== undefined && dim("What Zorro last read may no longer be true."),
      facts);
    if (active) row.append(el("div", { className: "row" },
      button("Check now", "/watches/refresh", watch.id, "Checking. The schedule stays as it is."),
      watch.paused
        ? button("Resume", "/watches/resume", watch.id, "Resumed at the next scheduled time.")
        : button("Pause", "/watches/pause", watch.id, "Paused."),
      button("Cancel watch", "/api/watches/cancel", watch.id, "Cancelled.", "Stop watching “" + watch.title + "”?")));
    row.append(history(watch));
    return row;
  }
  const refresh = () => (loading ??= call("/watches/data").then((next) => {
    // Redrawing an unchanged page could swallow a tap or close what is being read.
    const text = JSON.stringify(next);
    if (text === shown) return;
    shown = text;
    state = next;
    $("watches").replaceChildren(...(state.watches.length ? state.watches.map(watchRow)
      : [el("li", { className: "dim", textContent: "Nothing is being watched." })]));
  }).catch((error) => note(error.message, true)).finally(() => { loading = undefined; }));
  document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });
  setInterval(() => { if (!document.hidden) refresh(); }, 15000);
  refresh();
`;

export const PAGE = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Watches · Zorro</title>
<style>${STYLE}</style>
<header><a href="/">← Chat</a><h1>Watches</h1></header>
<p id="note" role="status"></p>
<main>
  <p class="dim">Pages are read at intervals, so a change that is undone between two checks is not seen. <a href="/desk#watches">Add a watch in the desk</a></p>
  <ul id="watches"></ul>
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
