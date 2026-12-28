/** The page at /activity: the trace with its filters. "#<key>" opens it at one entry with everything recorded about it. */
import { createHash } from "node:crypto";

const STYLE = `
  :root { color-scheme: dark; --bg: #0b0b0c; --card: #161618; --soft: #232326; --line: #2c2c30; --fg: #ededef;
    --dim: #9b9ba3; --link: #7aa7ff; --good: #6fd08c; --warn: #f2c14e; --bad: #ff8a80; }
  * { box-sizing: border-box; } [hidden] { display: none !important; }
  body { margin: 0 auto; max-width: 720px; padding: 0 16px calc(32px + env(safe-area-inset-bottom));
    background: var(--bg); color: var(--fg); font: 16px/1.5 system-ui, sans-serif; }
  a { color: var(--link); } h1 { font-size: 20px; margin: 0; flex: 1; } p { margin: 4px 0 0; }
  h2 { font-size: 13px; font-weight: 600; color: var(--dim); margin: 24px 0 8px; }
  header { display: flex; align-items: center; gap: 12px; padding: 16px 0; } header a { text-decoration: none; }
  form { display: flex; flex-wrap: wrap; gap: 8px; }
  label { flex: 1 1 140px; font-size: 13px; color: var(--dim); }
  select, button { font: inherit; font-size: 15px; width: 100%; min-height: 44px; color: var(--fg);
    background: var(--soft); border: 1px solid var(--line); border-radius: 12px; padding: 0 12px; }
  button { cursor: pointer; margin-top: 12px; } button:disabled { opacity: .5; cursor: default; }
  ul { list-style: none; margin: 0; padding: 0; } #entries { display: grid; gap: 8px; }
  details { background: var(--card); border: 1px solid var(--line); border-radius: 16px; padding: 12px 16px;
    overflow-wrap: anywhere; }
  summary { cursor: pointer; display: flex; flex-wrap: wrap; gap: 0 12px; align-items: baseline; min-height: 44px; }
  summary b { flex: 1 1 200px; } .dim { color: var(--dim); font-size: 14px; }
  summary .dim { flex-basis: 100%; }
  .state { font-size: 14px; font-weight: 600; color: var(--dim); }
  .done { color: var(--good); } .waiting, .active { color: var(--warn); } .attention { color: var(--bad); }
  dl { display: grid; grid-template-columns: auto 1fr; gap: 4px 16px; margin: 12px 0; font-size: 14px; }
  dt { color: var(--dim); } dd { margin: 0; }
  .links { display: flex; flex-wrap: wrap; gap: 4px 16px; } .links a { padding: 8px 0; }
  :focus-visible { outline: 2px solid var(--link); outline-offset: 2px; }
  #note { min-height: 24px; margin: 8px 0; font-size: 14px; }
`;

// Backslashes in the script are doubled. Backticks and a dollar sign before a brace must not occur: they mean something here.
const SCRIPT = `"use strict";
  const $ = (id) => document.getElementById(id);
  const el = (tag, className, text, ...kids) => {
    const node = document.createElement(tag);
    node.className = className;
    node.textContent = text;
    node.append(...kids);
    return node;
  };
  const KINDS = { job: "Task", notice: "Notice", specialist: "Specialist", approval: "Approval", action: "Result" };
  const FILTERS = ["kind", "state", "source"];
  const when = (at) => new Date(at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
  const value = (item) => item.type === "time" ? when(item.at) : item.type === "count" ? String(item.count) : item.text;
  const words = (text) => text.replaceAll("_", " ");

  function link(item) {
    const node = el("a", "", item.label);
    node.href = item.type === "entry" ? "#" + encodeURIComponent(item.key) : item.href;
    return node;
  }
  function row(entry, open) {
    const facts = el("dl", "", "");
    const add = (label, text) => facts.append(el("dt", "", label), el("dd", "", text));
    add("Origin", entry.origin.text);
    for (const item of entry.evidence) add(item.label, value(item));
    const box = el("details", "", "",
      el("summary", "", "", el("b", "", entry.title), el("span", "state " + entry.state, words(entry.status)),
        el("span", "dim", KINDS[entry.kind] + " · " + when(entry.at) + " · " + entry.origin.text)),
      el("p", "", entry.summary), facts, el("div", "links", "", ...entry.links.map(link)));
    box.open = open;
    return el("li", "", "", box);
  }
  function drawSources(sources) {
    const said = { on: "", off: "Switched off, so its past is not shown.", missing: "Not installed or not running.",
      error: "Could not be read. Something may be missing here." };
    $("sources").replaceChildren(...sources.map((source) =>
      el("li", source.state === "error" ? "attention" : "dim", source.name + ": " + (said[source.state] || source.keeps + "."))));
    if (listed) return;
    listed = true;
    const chosen = $("source").value;
    $("source").replaceChildren(new Option("All sources", ""),
      ...sources.map((source) => new Option(source.name, source.id)));
    $("source").value = chosen;
  }

  let next, asked = 0, listed = false;
  function wanted() {
    try { return decodeURIComponent(location.hash.slice(1)); } catch { return ""; }
  }
  async function load(more) {
    const own = ++asked;
    const key = wanted();
    const params = new URLSearchParams();
    if (key) params.set("key", key);
    else for (const name of FILTERS) if ($(name).value) params.set(name, $(name).value);
    if (more) params.set("cursor", next);
    $("filters").hidden = !!key;
    $("all").hidden = !key;
    $("more").disabled = true;
    try {
      const response = await fetch("/activity/data?" + params);
      if (!response.ok) throw new Error();
      const data = await response.json();
      if (own !== asked) return;
      const rows = data.items.map((entry) => row(entry, !!key));
      if (more) $("entries").append(...rows); else $("entries").replaceChildren(...rows);
      next = data.next;
      $("more").hidden = !next;
      drawSources(data.sources);
      const gap = data.complete ? "" : " Not everything could be read, so something may be missing.";
      $("note").textContent = (key ? (data.total ? "" : "This entry is not kept any more, or its plugin is off.")
        : data.total ? $("entries").children.length + " of " + data.total : "Nothing recorded matches.") + gap;
    } catch {
      if (own === asked) $("note").textContent = "Couldn’t reach Zorro. You may need to sign in again.";
    } finally {
      if (own === asked) $("more").disabled = false;
    }
  }

  const given = new URLSearchParams(location.search);
  for (const name of ["kind", "state"]) if (given.get(name)) $(name).value = given.get(name);
  // The list of sources comes with the first answer, so a filter from the address is offered before that.
  if (given.get("source")) $("source").append(new Option(given.get("source"), given.get("source"), true, true));
  $("filters").onchange = () => {
    const params = new URLSearchParams();
    for (const name of FILTERS) if ($(name).value) params.set(name, $(name).value);
    history.replaceState(null, "", "/activity" + (params.size ? "?" + params : ""));
    load(false);
  };
  $("filters").onsubmit = (event) => event.preventDefault();
  $("more").onclick = () => load(true);
  addEventListener("hashchange", () => load(false));
  load(false);
`;

const options = (all: string, values: readonly (readonly [string, string])[]) =>
  [["", all] as const, ...values]
    .map(([value, label]) => `<option value="${value}">${label}</option>`)
    .join("");

const PAGE = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#0b0b0c">
<title>Activity · Zorro</title>
<style>${STYLE}</style>
<header><a href="/">← Chat</a><h1>Activity</h1></header>
<main>
  <form id="filters">
    <label>What <select id="kind">${options("Everything", [
      ["job", "Tasks"],
      ["notice", "Notices"],
      ["specialist", "Specialists"],
      ["approval", "Approvals"],
      ["action", "Results"],
    ])}</select></label>
    <label>State <select id="state">${options("Any", [
      ["waiting", "Waiting"],
      ["active", "Under way"],
      ["done", "Done"],
      ["attention", "Needs attention"],
      ["ended", "Ended without a result"],
    ])}</select></label>
    <label>From <select id="source">${options("All sources", [])}</select></label>
  </form>
  <p id="all" hidden><a href="#">Show all activity</a></p>
  <p id="note" class="dim" role="status">Loading…</p>
  <ul id="entries"></ul>
  <button type="button" id="more" hidden>Show older</button>
  <h2>Where this comes from</h2>
  <ul id="sources"></ul>
  <p class="dim">Only what was recorded is listed. A task that is planned is not a run, and an approval is not a result.
    Emails, messages and what tools answered stay on their own pages.</p>
</main>
<script>${SCRIPT}</script>
</html>`;

const POLICY = [
  "default-src 'none'",
  `script-src 'sha256-${createHash("sha256").update(SCRIPT).digest("base64")}'`,
  "style-src 'unsafe-inline'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

export const servePage = () =>
  new Response(PAGE, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": POLICY,
      "cache-control": "no-store",
    },
  });
