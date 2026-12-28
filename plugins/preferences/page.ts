/** The page at /preferences. */
import { createHash } from "node:crypto";
import { MAX_NAME, MAX_PERSONA } from "./store.ts";

const STYLE = `
  :root { color-scheme: light dark; --bg: light-dark(#fbfaf8, #161514); --fg: light-dark(#1d1b19, #ece8e3);
    --dim: light-dark(#6f6963, #a19a92); --soft: light-dark(#ebe6df, #2c2926); --line: light-dark(#ddd6cd, #35312d);
    --go: light-dark(#b3361f, #f0785f); }
  * { box-sizing: border-box; } [hidden] { display: none !important; }
  body { margin: 0 auto; max-width: 720px; padding: 0 16px calc(24px + env(safe-area-inset-bottom));
    background: var(--bg); color: var(--fg); font: 16px/1.5 system-ui, sans-serif; }
  a { color: var(--go); text-decoration: none; }
  header { display: flex; align-items: center; gap: 12px; padding: 12px 0; border-bottom: 1px solid var(--line); }
  h1 { font-size: 18px; margin: 0; } h2 { font-size: 16px; margin: 32px 0 8px; }
  label { display: block; font-weight: 600; margin: 20px 0 6px; }
  input, select, textarea { display: block; width: 100%; min-height: 44px; padding: 10px 12px; font: inherit;
    color: var(--fg); background: var(--soft); border: 1px solid var(--line); border-radius: 12px; }
  textarea { min-height: 240px; resize: vertical; }
  .dim { color: var(--dim); font-size: 14px; margin: 6px 0 0; }
  .bar { position: sticky; bottom: 0; padding: 12px 0; margin-top: 16px; background: var(--bg); }
  .row { display: flex; flex-wrap: wrap; gap: 8px; }
  button { font: inherit; font-size: 15px; font-weight: 600; color: var(--fg); background: var(--soft); border: 0;
    border-radius: 12px; padding: 0 16px; min-height: 44px; cursor: pointer; }
  .main { flex: 1; color: var(--bg); background: var(--go); } button:disabled { opacity: .5; cursor: default; }
  :focus-visible { outline: 2px solid var(--go); outline-offset: 1px; }
  ul { list-style: none; margin: 0; padding: 0; }
  li a { display: block; min-height: 44px; padding: 10px 0; border-bottom: 1px solid var(--line); }
  li span { display: block; }
  #note { min-height: 21px; margin: 0 0 8px; font-size: 14px; color: var(--dim); }
  #note.bad, #warnings { color: var(--go); }
`;

// The script must not contain backslashes, backticks or a dollar sign before a brace: they mean something here.
const SCRIPT = `
  const $ = (id) => document.getElementById(id);
  const el = (tag, props, ...kids) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...kids);
    return node;
  };
  const LEVELS = { off: "Off", low: "Low", high: "High", xhigh: "Extra high" };
  const FIELDS = ["name", "persona", "model", "thinking"];
  let state, saving = false;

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

  /** Only what differs, so a page left open does not undo changes made on another device. */
  function changes() {
    const changed = {};
    if (state) for (const field of FIELDS) if ($(field).value.trim() !== state[field]) changed[field] = $(field).value;
    return changed;
  }
  function check() {
    $("save").disabled = saving || !Object.keys(changes()).length;
    $("reset").hidden = !state?.customized;
    $("reset").disabled = saving;
  }

  /** The thinking levels of the selected model. Returns the level that had to give way, if any. */
  function showModel(wanted) {
    const choice = state.models.find((model) => model.id === $("model").value);
    const levels = choice?.levels.length ? choice.levels : [wanted];
    $("thinking").replaceChildren(...levels.map((level) => el("option", { value: level, textContent: LEVELS[level] })));
    $("thinking").value = levels.includes(wanted) ? wanted : levels[0];
    $("about").textContent = choice
      ? choice.context.toLocaleString() + " tokens of context · " + (choice.images ? "sees images" : "text only, cannot see images")
      : "";
    return levels.includes(wanted) ? undefined : wanted;
  }
  function draw(next) {
    state = next;
    $("name").value = state.name;
    $("persona").value = state.persona;
    const groups = new Map();
    for (const model of state.models) {
      if (!groups.has(model.provider)) groups.set(model.provider, el("optgroup", { label: model.provider }));
      groups.get(model.provider).append(el("option", {
        value: model.id, textContent: model.name + (model.problem ? " (unavailable)" : ""),
        disabled: Boolean(model.problem) && model.id !== state.model,
      }));
    }
    $("model").replaceChildren(...groups.values());
    if (!state.models.some((model) => model.id === state.model))
      $("model").prepend(el("option", { value: state.model, textContent: state.model }));
    $("model").value = state.model;
    showModel(state.thinking);
    // Listed in words too, because a disabled option cannot say why.
    const problems = state.models.filter((model) => model.problem && model.id !== state.model).map((model) => model.problem);
    $("problems").replaceChildren(...[...new Set(problems)].map((text) => el("p", { className: "dim", textContent: text })));
    $("warnings").replaceChildren(...state.warnings.map((text) => el("p", { textContent: text })));
    $("memory").hidden = !state.memory;
    $("links").replaceChildren(...state.links.map((link) =>
      el("li", {}, el("a", { href: link.href }, link.label, el("span", { className: "dim", textContent: link.about })))));
    $("form").hidden = false;
    check();
  }

  async function send(body, done) {
    saving = true;
    check();
    note("Saving…");
    try {
      draw(await call("/preferences", body));
      note(done);
    } catch (error) {
      note(error.message, true);
    }
    saving = false;
    check();
  }
  $("form").onsubmit = (event) => {
    event.preventDefault();
    const body = changes();
    if (!saving && Object.keys(body).length) send(body, "Saved.");
  };
  $("form").oninput = check;
  $("model").onchange = () => {
    const lost = showModel($("thinking").value);
    note(lost ? "This model does not support " + LEVELS[lost].toLowerCase() + " as its thinking level. Now set to " + LEVELS[$("thinking").value].toLowerCase() + "." : "");
    check();
  };
  $("reset").onclick = () => {
    if (confirm("Go back to the default name, persona, model and thinking level?"))
      send({ name: null, persona: null, model: null, thinking: null }, "Back to the defaults.");
  };

  async function load() {
    // What is being typed is worth more than what is new on the server.
    if (saving || Object.keys(changes()).length) return;
    try {
      const next = await call("/preferences/state");
      if (!saving && !Object.keys(changes()).length) draw(next);
    } catch (error) {
      // The form, and the note in it, only show once there is something to edit.
      if (state) note(error.message, true);
      else $("warnings").textContent = error.message;
    }
  }
  document.addEventListener("visibilitychange", () => { if (!document.hidden) load(); });
  load();
`;

export const PAGE = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Preferences · Zorro</title>
<link rel="icon" href="/mark.svg">
<style>${STYLE}</style>
<header><a href="/">← Chat</a><h1>Preferences</h1></header>
<main>
  <div id="warnings" role="status"></div>
  <form id="form" hidden>
    <label for="name">Name</label>
    <input id="name" maxlength="${MAX_NAME}" required autocomplete="off" aria-describedby="name-about">
    <p id="name-about" class="dim">What your assistant calls itself.</p>
    <label for="persona">Persona</label>
    <textarea id="persona" maxlength="${MAX_PERSONA}" required aria-describedby="persona-about"></textarea>
    <p id="persona-about" class="dim">How it talks and behaves, in your own words. Used in every chat.</p>
    <label for="model">Model</label>
    <select id="model" aria-describedby="about"></select>
    <p id="about" class="dim"></p>
    <div id="problems"></div>
    <label for="thinking">Thinking</label>
    <select id="thinking" aria-describedby="thinking-about"></select>
    <p id="thinking-about" class="dim">More thinking gives slower, more careful answers.</p>
    <p class="dim">The model and thinking level also apply to new specialists, browser tasks and proactive reviews. Those already running keep the ones they started with. Memory reviews use the model only.</p>
    <p id="memory" class="dim" hidden>Long-term memory changes to a new model after the next restart.</p>
    <div class="bar">
      <p id="note" role="status"></p>
      <div class="row"><button id="save" class="main" disabled>Save</button><button id="reset" type="button" hidden>Use defaults</button></div>
    </div>
  </form>
  <h2>All settings</h2>
  <ul id="links"><li><a href="/desk#settings">Settings</a></li></ul>
</main>
<script>${SCRIPT}</script>
</html>`;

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
