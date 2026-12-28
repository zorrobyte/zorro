/** The page at /channels. */
import { createHash } from "node:crypto";

const SCRIPT = `
const $ = (selector) => document.querySelector(selector);
const node = (parent, tag, text) => {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  parent.append(element);
  return element;
};
async function api(path, body) {
  const response = await fetch(path, body === undefined ? { cache: "no-store" } : {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const text = await response.text();
  let data;
  try { data = JSON.parse(text); } catch {}
  if (!response.ok) throw new Error((data && data.error) || text.slice(0, 250) || "Request failed.");
  return data;
}
function onPress(button, save) {
  button.type = "button";
  button.onclick = async () => {
    button.disabled = true;
    $("#status").textContent = "Saving…";
    try { await save(); await load(); }
    catch (error) { $("#status").textContent = error.message; button.disabled = false; }
  };
}
function card(root, title, about, on, usable, save) {
  const block = node(root, "article");
  const head = node(block, "header");
  node(head, "h2", title);
  const button = node(head, "button", on ? "On" : "Off");
  button.setAttribute("role", "switch");
  button.setAttribute("aria-checked", String(on));
  button.setAttribute("aria-label", title);
  button.disabled = !usable;
  onPress(button, () => save(!on));
  node(block, "p", about);
  return block;
}
async function load() {
  const [{ channels }, notify] = await Promise.all([api("/api/channels"), api("/notify").catch(() => null)]);
  const root = document.createDocumentFragment();
  for (const channel of channels) {
    let input;
    const usable = channel.enabled || (channel.connected && !channel.unavailable);
    const block = card(root, channel.title, channel.about, channel.enabled, usable,
      (enabled) => api("/api/channels", {
        channel: channel.name, enabled, ...(enabled && input ? { owner: input.value.trim() } : {}),
      }));
    if (channel.name === "telegram") {
      const label = node(block, "label", "Your numeric Telegram user ID");
      input = node(label, "input");
      input.inputMode = "numeric";
      input.autocomplete = "off";
      input.value = channel.owner;
      input.disabled = channel.enabled;
    }
    const time = (at) => new Date(at).toLocaleString();
    const facts = [channel.connected ? "Connected in Composio" : "Not connected in Composio"];
    if (channel.paused) facts.push("Paused with proactive reviews");
    if (channel.checkedAt) facts.push("Last check " + time(channel.checkedAt));
    node(block, "small", facts.join(" · "));
    if (channel.unavailable) node(block, "p", channel.unavailable);
    if (channel.partial)
      node(block, "p", "The last check could read only part of the list. Changes are complete up to " +
        time(channel.syncedAt) + ".");
    if (channel.lastError) node(block, "p", channel.lastError).className = "error";
    for (const { id, part, parts, at } of channel.uncertain || []) {
      const what = parts > 1 ? "Part " + part + " of " + parts + " of a reply" : "A reply";
      node(block, "p", what + " from " + time(at) + " may not have arrived. Zorro does not send it again" +
        (part < parts ? ", nor the parts after it" : "") + ". The whole answer is in the side chat.");
      onPress(node(block, "button", "Dismiss"), () => api("/api/channels", { channel: channel.name, resolve: id }));
    }
  }
  if (notify && notify.configured) {
    const block = card(root, "Approval alerts", "Send a phone alert through ntfy when an action waits for your approval.",
      Boolean(notify.approvals), true, (approvals) => api("/notify", { approvals }));
    if (notify.lastError) node(block, "p", notify.lastError).className = "error";
  }
  $("section").replaceChildren(root);
  $("#status").textContent = "";
}
load().catch((error) => { $("#status").textContent = error.message; });
`;

export const PAGE = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<link rel="icon" href="/mark.svg">
<title>Channels · Zorro</title>
<style>
:root{color-scheme:light dark;--bg:light-dark(#faf8f4,#191816);--paper:light-dark(#fffefa,#23211f);--fg:light-dark(#28241e,#eeeae4);--dim:light-dark(#716b62,#beb5a9);--line:light-dark(#ded9d0,#403d37);--accent:light-dark(#a3381c,#ff987a);--tint:light-dark(#f3e4dc,#462e26)}
*{box-sizing:border-box}
body{margin:0 auto;padding:clamp(20px,5vw,64px) 16px;max-width:720px;background:var(--bg);color:var(--fg);font:16px/1.55 system-ui,sans-serif}
nav a{color:var(--accent);text-decoration:none;margin-right:18px}
h1{font:normal clamp(34px,6vw,50px)/1.1 Georgia,serif;letter-spacing:-1.5px;margin:22px 0 10px}
h2{margin:0;font-size:19px}
p{margin:10px 0;overflow-wrap:anywhere}
small,label,.intro{color:var(--dim);font-size:14px}
article{background:var(--paper);border:1px solid var(--line);border-radius:17px;padding:20px;margin:16px 0}
header{display:flex;justify-content:space-between;align-items:center;gap:14px}
button,input{font:inherit;color:inherit;border:1px solid var(--line);border-radius:10px;background:var(--bg);padding:9px 14px}
button{cursor:pointer;min-width:68px;min-height:44px}
button[aria-checked=true]{background:var(--tint);color:var(--accent);font-weight:600}
button:disabled,input:disabled{opacity:.55;cursor:default}
label{display:block;margin:12px 0}
input{display:block;width:100%;margin-top:4px}
#status,.error{color:var(--accent)}
</style>
<nav><a href="/">← Zorro chat</a><a href="/desk#settings">Settings</a></nav>
<h1>Channels</h1>
<p class="intro">Everything here is off until you turn it on, and uses only the accounts you connected in Composio.</p>
<div id="status" role="status">Loading…</div>
<main><section></section></main>
<script>${SCRIPT}</script>
</html>
`;

export const PAGE_POLICY = [
  "default-src 'none'",
  `script-src 'sha256-${createHash("sha256").update(SCRIPT).digest("base64")}'`,
  "style-src 'unsafe-inline'",
  "img-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");
