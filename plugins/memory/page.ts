/** The /knowledge page: one self-contained document. */
import { createHash } from "node:crypto";
import {
  CONTROLS_HTML,
  CONTROLS_SCRIPT,
  CONTROLS_STYLE,
  FORGET_HTML,
  FORGET_SCRIPT,
  FORGET_STYLE,
} from "./memory-ui.ts";
import { PEOPLE_HTML, PEOPLE_SCRIPT } from "./people-ui.ts";

const STYLE = `
  :root { color-scheme: light dark; --bg: light-dark(#fbfaf8, #161514); --fg: light-dark(#1d1b19, #ece8e3);
    --dim: light-dark(#6f6963, #a19a92); --soft: light-dark(#ebe6df, #2c2926); --line: light-dark(#ddd6cd, #35312d);
    --go: light-dark(#b3361f, #f0785f); }
  * { box-sizing: border-box; } [hidden] { display: none !important; }
  body { margin: 0; background: var(--bg); color: var(--fg); font: 16px/1.5 system-ui, sans-serif; }
  a { color: var(--go); text-decoration: none; display: inline-flex; align-items: center; min-height: 44px; }
  header { display: flex; align-items: center; gap: 16px; padding: 8px 16px; border-bottom: 1px solid var(--line); }
  h1 { font-size: 18px; margin: 0; } h2 { font-size: 16px; margin: 0; }
  main { max-width: 720px; margin: 0 auto; padding: 16px 16px calc(32px + env(safe-area-inset-bottom)); }
  form { display: flex; flex-direction: column; gap: 8px; margin: 16px 0; }
  .row { display: flex; flex-wrap: wrap; gap: 8px; } .row input { flex: 1 1 200px; }
  button { font: inherit; font-size: 15px; font-weight: 600; color: var(--fg); background: var(--soft); border: 0;
    border-radius: 12px; padding: 0 16px; min-height: 44px; cursor: pointer; }
  button.main { color: var(--bg); background: var(--go); } button.bad { color: var(--go); }
  button:disabled { opacity: .5; cursor: default; }
  input, textarea { width: 100%; font: inherit; color: inherit; background: transparent; border: 1px solid var(--line);
    border-radius: 12px; padding: 8px 12px; min-height: 44px; } textarea { min-height: 88px; resize: vertical; }
  :focus-visible { outline: 2px solid var(--go); outline-offset: 2px; }
  #facts { list-style: none; margin: 0; padding: 0; } #facts[aria-busy=true] { opacity: .5; }
  #facts li { padding: 16px 0; border-top: 1px solid var(--line); }
  #facts p { margin: 0 0 8px; overflow-wrap: anywhere; } #facts form { margin: 0; }
  .dim { color: var(--dim); font-size: 14px; } .bad { color: var(--go); }
  #note { min-height: 24px; margin: 8px 0; overflow-wrap: anywhere; }
  dialog { width: min(440px, calc(100vw - 32px)); color: var(--fg); background: var(--bg); border: 1px solid var(--line);
    border-radius: 16px; padding: 20px; overflow-wrap: anywhere; } dialog::backdrop { background: rgb(0 0 0 / .4); }
  dialog form { margin: 0; } dialog p { margin: 0; } dialog .row { justify-content: flex-end; }
${CONTROLS_STYLE}${FORGET_STYLE}`;

// The script must not contain backslashes, backticks or a dollar sign before a brace.
const FACTS_SCRIPT = `
  const $ = (id) => document.getElementById(id);
  const el = (tag, props, ...kids) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...kids);
    return node;
  };
  const SOURCES = { chat: "from your chat", owner: "written by you here" };
  let ticket = 0, draftId = crypto.randomUUID();
  // "about" is the person or group whose facts are listed, if any.
  let about, peopleTicket = 0;

  const teller = (node) => (text, bad) => { node.textContent = text; node.className = bad ? "bad" : ""; };
  const note = teller($("note"));
  const saved = (stored) => "Saved as: " + stored.map((fact) => "“" + fact.text + "”").join(" ");

  async function call(path, body) {
    let response;
    try {
      response = await fetch(path, body && {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      });
    } catch {
      throw new Error("Couldn’t reach Zorro. Try again.");
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok)
      throw Object.assign(new Error(data.error || "Something went wrong."), { data, status: response.status });
    return data;
  }
  // One action at a time per button, which is off while it runs.
  const run = (task, say = note) => async (event) => {
    event?.preventDefault?.();
    const button = event?.submitter ?? event?.currentTarget;
    const lock = button instanceof HTMLButtonElement ? button : undefined;
    if (lock) lock.disabled = true;
    try { await task(event); } catch (error) { say(error.message, true); }
    if (lock) lock.disabled = false;
  };

  function ask({ title, text, limits = "", ok, no = "Cancel" }) {
    $("askTitle").textContent = title;
    $("target").textContent = text;
    $("limits").textContent = limits;
    $("yes").textContent = ok;
    $("no").textContent = no;
    $("ask").returnValue = "";
    return new Promise((done) => {
      $("ask").onclose = () => done($("ask").returnValue === "ok");
      $("ask").showModal();
      $("no").focus();
    });
  }
  $("askForm").onsubmit = (event) => { event.preventDefault(); $("ask").close("ok"); };
  $("no").onclick = () => $("ask").close("");

  const local = (href) => new URL(href, location.origin).origin === location.origin;

  function row(fact) {
    const said = fact.at ? new Date(fact.at).toLocaleDateString([], { dateStyle: "medium" }) : "";
    const meta = [said && "Said " + said, !fact.origin && SOURCES[fact.source]].filter(Boolean).join(", ");
    const edit = el("button", { type: "button", textContent: "Correct" });
    const forget = el("button", { type: "button", textContent: "Forget", className: "bad" });
    const label = el("button", { type: "button", textContent: "Label" });
    label.onclick = () => editLabels(fact, item, label);
    const item = el("li", {}, el("p", { textContent: fact.text }));
    if (fact.about?.length) item.append(el("p", { textContent: "About " + fact.about.map(named).join(", "), className: "dim" }));
    if (meta) item.append(el("p", { textContent: meta, className: "dim" }));
    if (fact.origin) {
      const { label, href } = fact.origin;
      item.append(el("p", { textContent: label, className: "dim" }));
      if (href && local(href)) item.append(el("a", { href, textContent: href.includes("/message/") ? "Open the first message" : "Open the chat" }));
    }
    if (fact.path) item.append(el("p", {
      textContent: "In the log: " + fact.path + (fact.line ? ", line " + fact.line : ""), className: "dim",
    }));
    if (fact.secret) item.append(el("p", {
      textContent: "This looks like a password, code or account number. Zorro does not use it. You can forget it here.", className: "bad",
    }));
    item.append(el("div", { className: "row" }, edit, label, forget));

    edit.onclick = () => {
      const requestId = crypto.randomUUID();
      const field = el("textarea", { value: fact.text, maxLength: 1000, required: true });
      field.setAttribute("aria-label", "Corrected fact");
      const cancel = el("button", { type: "button", textContent: "Cancel" });
      const form = el("form", {}, field,
        el("div", { className: "row" }, el("button", { className: "main", textContent: "Save" }), cancel));
      const kept = [...item.childNodes];
      cancel.onclick = () => { item.replaceChildren(...kept); edit.focus(); };
      form.onsubmit = run(async () => {
        const text = field.value;
        if (!(await ask({
          title: "Correct this fact?", text: "“" + fact.text + "” will be replaced by “" + text + "”.", ok: "Correct",
          limits: "The original chat messages stay as they are.",
        }))) return;
        note("Saving…");
        const { stored } = await call("/knowledge/correct", { id: fact.id, text, requestId });
        refreshMemory();
        await load();
        note(saved(stored));
      });
      item.replaceChildren(form);
      field.focus();
    };
    forget.onclick = run(async () => { note(""); await planForget([fact.id]); });
    return item;
  }

  async function load() {
    const mine = ++ticket;
    const query = $("find").value.trim();
    const asked = [
      query && "q=" + encodeURIComponent(query),
      about && about.type + "=" + encodeURIComponent(about.name),
    ].filter(Boolean).join("&");
    $("facts").setAttribute("aria-busy", "true");
    void loadPeople();
    try {
      const { facts } = await call("/knowledge/facts" + (asked ? "?" + asked : ""));
      if (mine !== ticket) return;
      $("facts").replaceChildren(...facts.map(row));
      $("none").textContent = facts.length ? "" : asked ? "Nothing found for that." : "Zorro doesn’t know anything yet.";
    } finally {
      if (mine === ticket) $("facts").removeAttribute("aria-busy");
    }
  }

  $("search").onsubmit = run(async () => { note(""); await load(); });
  $("add").onsubmit = run(async () => {
    note("Saving…");
    const { stored } = await call("/knowledge/add", { text: $("text").value, requestId: draftId });
    draftId = crypto.randomUUID();
    if (stored.length) $("text").value = "";
    refreshMemory();
    await load();
    note(stored.length ? saved(stored) : "Nothing new was recorded. Zorro may already know this, or a full sentence may help.");
  });
  run(load)();
`;
const SCRIPT = FACTS_SCRIPT + PEOPLE_SCRIPT + CONTROLS_SCRIPT + FORGET_SCRIPT;

export const PAGE = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Knowledge · Zorro</title>
<style>${STYLE}</style>
<header>
  <a href="/">← Chat</a>
  <h1>What Zorro knows about you</h1>
</header>
<main>${CONTROLS_HTML}
  <form id="add">
    <h2><label for="text">Tell Zorro something</label></h2>
    <textarea id="text" maxlength="1000" required placeholder="My sister Ada lives in Lyon."></textarea>
    <div class="row"><button class="main">Save</button></div>
  </form>${PEOPLE_HTML}
  <form id="search" role="search">
    <h2><label for="find">Find facts</label></h2>
    <div class="row"><input id="find" type="search" maxlength="500" placeholder="Family, work, travel…"><button>Search</button></div>
    <span class="dim">The list shows the closest matches. Search by topic to see more.</span>
  </form>
  <p id="note" role="status"></p>
  <ul id="facts" aria-label="Facts"></ul>
  <p id="none" class="dim"></p>
</main>
<dialog id="ask" aria-labelledby="askTitle">
  <form id="askForm">
    <h2 id="askTitle"></h2>
    <p id="target"></p>
    <p id="limits" class="dim"></p>
    <div class="row"><button id="no" type="button"></button><button id="yes" class="main"></button></div>
  </form>
</dialog>${FORGET_HTML}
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
