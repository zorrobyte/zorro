/** The page at /approvals. The client's approvals.js fills it, and draws the cards in the chat with the same code. */
const PAGE = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Approvals · Zorro</title>
<link rel="icon" href="/mark.svg">
<link rel="stylesheet" href="/shell.css">
<style>
  * { box-sizing: border-box; } [hidden] { display: none !important; }
  body { margin: 0 auto; max-width: 720px; padding: 0 16px calc(24px + env(safe-area-inset-bottom)); background: var(--bg);
    color: var(--fg); font: 16px/1.5 system-ui, sans-serif; }
  header { display: flex; align-items: center; gap: 12px; padding: 12px 0; border-bottom: 1px solid var(--line); }
  header a { color: var(--go); text-decoration: none; } h1 { font-size: 18px; margin: 0; }
</style>
<header><a href="/">← Chat</a><h1>Approvals</h1></header>
<main id="approval-inbox">
  <noscript>This page needs JavaScript. You can also decide in <a href="/desk#actions">Actions</a>,
    <a href="/connections">Connections</a>, <a href="/workspace">Workspace</a> and <a href="/computer">Computer</a>.</noscript>
</main>
<script src="/approvals.js" defer></script>
</html>`;

const POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "connect-src 'self'",
  "img-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

export const page = () =>
  new Response(PAGE, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": POLICY,
      "cache-control": "no-store",
    },
  });
