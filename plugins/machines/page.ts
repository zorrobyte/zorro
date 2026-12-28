/** The owner-facing workspace for reviewing and tracking machine commands. */
import { createHash } from "node:crypto";
import { SCRIPT } from "./page-client.ts";
import { STYLE } from "./page-style.ts";

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#0e0e10">
<title>Machines · Zorro</title>
<link rel="icon" href="/mark.svg">
<script src="/appearance.js"></script>
<link rel="stylesheet" href="/shell.css">
<link rel="stylesheet" href="/appearance.css">
<style>${STYLE}</style>
</head>
<body>
<nav id="rail" aria-label="Main navigation"></nav>
<main id="machines">
  <header class="page-header">
    <div>
      <a class="back" href="/">← Chat</a>
      <h1>Machines</h1>
    </div>
    <div class="refresh">
      <button id="refresh" type="button">Refresh</button>
      <span id="last-refresh" class="muted"></span>
    </div>
  </header>
  <p id="load-status" class="page-note muted" role="status">Loading machines…</p>
  <p id="load-error" class="page-note notice error" role="alert" hidden></p>
  <p id="action-status" class="page-note notice" role="status" hidden></p>
  <p id="link-status" class="page-note notice" role="status" hidden></p>
  <div id="workspace" class="workspace" hidden>
    <section class="inventory" aria-labelledby="inventory-title">
      <h2 id="inventory-title">Managed machines</h2>
      <ul id="devices" class="device-list"></ul>
      <p id="empty-inventory" class="muted" hidden>No machines are configured. Add machines in Zorro’s configuration.</p>
    </section>
    <div class="machine-workspace">
      <section id="device" class="device-panel" aria-labelledby="device-title" hidden>
        <div id="device-heading" class="device-heading"></div>
        <div class="operations">
          <h3>Operations</h3>
          <div id="operations"></div>
        </div>
      </section>
      <section id="activity" class="activity" aria-labelledby="activity-title" hidden>
        <header class="section-header">
          <h2 id="activity-title">Command activity</h2>
          <button id="activity-scope" type="button" aria-pressed="false">All machines</button>
        </header>
        <section id="pending" class="pending" aria-labelledby="pending-title" hidden>
          <h3 id="pending-title">Awaiting approval</h3>
          <ul id="requests" class="run-list"></ul>
        </section>
        <ul id="runs" class="run-list"></ul>
        <p id="empty-activity" class="muted" hidden></p>
        <button id="older" type="button" hidden>Show older runs</button>
      </section>
    </div>
  </div>
  <noscript><p>Enable JavaScript to review machine commands and see their results.</p></noscript>
</main>
<dialog id="review" aria-labelledby="review-title" aria-describedby="review-instruction">
  <h2 id="review-title"></h2>
  <p id="review-instruction" class="muted"></p>
  <div id="review-details"></div>
  <p id="review-error" class="notice error" role="alert" hidden></p>
  <div class="review-actions">
    <button id="close-review" type="button" autofocus>Cancel</button>
    <button id="deny" class="danger" type="button" hidden>Deny request</button>
    <button id="confirm" class="primary" type="button"></button>
  </div>
</dialog>
<script>${SCRIPT}</script>
<script src="/shell.js" defer></script>
</body>
</html>`;

const POLICY = [
  "default-src 'none'",
  `script-src 'self' 'sha256-${createHash("sha256").update(SCRIPT).digest("base64")}'`,
  "style-src 'self' 'unsafe-inline'",
  "connect-src 'self'",
  "img-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

export function page(): Response {
  return new Response(PAGE, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": POLICY,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}
