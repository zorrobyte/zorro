/** The page at /status: what works, what is only set up, and a button to find out. */
import { createHash } from "node:crypto";

const STYLE = `
  :root { color-scheme: dark; --bg: #0b0b0c; --card: #161618; --soft: #232326; --line: #2c2c30; --fg: #ededef;
    --dim: #9b9ba3; --go: #2f6fed; --link: #7aa7ff; --good: #6fd08c; --warn: #f2c14e; --bad: #ff8a80; }
  * { box-sizing: border-box; } [hidden] { display: none !important; }
  body { margin: 0 auto; max-width: 720px; padding: 0 16px calc(32px + env(safe-area-inset-bottom));
    background: var(--bg); color: var(--fg); font: 16px/1.5 system-ui, sans-serif; }
  a { color: var(--link); } h1 { font-size: 20px; margin: 0; flex: 1; } h3 { font-size: 16px; margin: 0; flex: 1; }
  h2 { font-size: 13px; font-weight: 600; color: var(--dim); margin: 24px 0 8px; }
  header { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; padding: 16px 0; }
  header a { text-decoration: none; }
  ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
  li, .card { background: var(--card); border: 1px solid var(--line); border-radius: 16px; padding: 16px;
    overflow-wrap: anywhere; }
  .top { display: flex; flex-wrap: wrap; gap: 4px 12px; align-items: baseline; }
  .dim { color: var(--dim); font-size: 14px; } p { margin: 4px 0 0; }
  .state { font-size: 14px; font-weight: 600; color: var(--dim); }
  .healthy { color: var(--good); } .degraded { color: var(--warn); } .unhealthy { color: var(--bad); }
  button { font: inherit; font-size: 15px; font-weight: 600; color: #fff; background: var(--go); border: 0;
    border-radius: 12px; padding: 0 16px; min-height: 44px; cursor: pointer; }
  button:disabled { opacity: .5; cursor: default; }
  :focus-visible { outline: 2px solid var(--link); outline-offset: 2px; }
  #note { min-height: 24px; margin: 0; font-size: 14px; color: var(--bad); }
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
  const LABELS = {
    healthy: "Works", degraded: "Needs attention", unhealthy: "Does not work",
    unchecked: "Not checked", unconfigured: "Not set up", disabled: "Off",
  };
  const OVERALL = {
    healthy: "Everything that is on works", degraded: "Something needs attention",
    unhealthy: "Something does not work", unchecked: "Not everything is checked",
  };
  const size = (bytes) => (bytes / 1e9).toLocaleString([], { maximumFractionDigits: 1 }) + " GB";
  const duration = (seconds) => {
    const minutes = Math.floor(seconds / 60), hours = Math.floor(minutes / 60), days = Math.floor(hours / 24);
    if (days) return days + " d " + (hours % 24) + " h";
    return hours ? hours + " h " + (minutes % 60) + " min" : minutes + " min";
  };

  function row(part) {
    const checked = part.checkedAt
      ? " Checked at " + new Date(part.checkedAt).toLocaleTimeString([], { timeStyle: "short" }) + ", " + part.latencyMs + " ms."
      : "";
    return el("li", "", "",
      el("div", "top", "", el("h3", "", part.name), el("span", "state " + part.state, LABELS[part.state])),
      el("p", "dim", part.detail + checked));
  }
  function draw(report) {
    $("overall").textContent = OVERALL[report.state];
    $("overall").className = "state " + report.state;
    $("process").textContent = "Running for " + duration(report.process.uptimeSeconds) + " on Node " + report.process.node
      + (report.process.mode === "backend" ? ", as a separate backend." : ", with the web app built in.")
      + (report.disk ? " " + size(report.disk.freeBytes) + " of " + size(report.disk.totalBytes) + " free." : "");
    $("components").replaceChildren(...report.components.map(row));
    const names = (on) => report.capabilities.filter((each) => each.enabled === on).map((each) => each.name).join(", ");
    $("on").textContent = names(true);
    $("off").textContent = names(false) || "None";
  }
  // Only the newest request may draw, so a slow look cannot cover the result of a check.
  let asked = 0;
  async function load(path, options) {
    const own = ++asked;
    try {
      const response = await fetch(path, options);
      if (!response.ok) throw new Error();
      const report = await response.json();
      if (own !== asked) return;
      draw(report);
      $("note").textContent = "";
    } catch {
      if (own === asked) $("note").textContent = "Couldn’t reach Zorro. You may need to sign in again.";
    }
  }
  const look = () => { if (!document.hidden && !$("check").disabled) load("/status/data"); };
  $("check").onclick = async () => {
    $("check").disabled = true;
    $("check").textContent = "Checking…";
    await load("/status/check", { method: "POST" });
    $("check").disabled = false;
    $("check").textContent = "Check now";
  };
  document.addEventListener("visibilitychange", look);
  setInterval(look, 30000);
  look();
`;

export const PAGE = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#0b0b0c">
<title>Status · Zorro</title>
<style>${STYLE}</style>
<header>
  <a href="/">← Chat</a><h1>Status</h1>
  <button type="button" id="check">Check now</button>
</header>
<p id="note" role="alert"></p>
<main>
  <div class="card">
    <span id="overall" class="state" role="status">Loading…</span>
    <p id="process" class="dim"></p>
  </div>
  <h2>Parts</h2>
  <ul id="components"></ul>
  <p class="dim">Check now asks your model server for its list of models. It writes no text with the model and contacts
    nobody else. Memory is part of Zorro, so its state is always current.</p>
  <h2>Plugins that are on</h2>
  <div id="on" class="card dim"></div>
  <h2>Plugins that are off</h2>
  <div id="off" class="card dim"></div>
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
