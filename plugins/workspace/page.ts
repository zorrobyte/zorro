/** The owner's page at /workspace. */
import { createHash } from "node:crypto";
import { MAX_FILE } from "./files.ts";

const STYLE = `
  :root { color-scheme: light dark; --bg: light-dark(#fbfaf8, #161514); --fg: light-dark(#1d1b19, #ece8e3);
    --dim: light-dark(#6f6963, #a19a92); --soft: light-dark(#ebe6df, #2c2926); --line: light-dark(#ddd6cd, #35312d);
    --go: light-dark(#b3361f, #f0785f); }
  * { box-sizing: border-box; } [hidden] { display: none !important; }
  body { margin: 0; min-height: 100dvh; display: flex; flex-direction: column; background: var(--bg); color: var(--fg);
    font: 16px/1.5 system-ui, sans-serif; }
  a { color: var(--go); text-decoration: none; }
  header { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; padding: 12px 16px;
    border-bottom: 1px solid var(--line); }
  h1 { font-size: 18px; margin: 0; flex: 1; } h2 { font-size: 20px; line-height: 1.25; margin: 0; overflow-wrap: anywhere; }
  nav { display: flex; gap: 4px; overflow-x: auto; } nav button[aria-current=page] { color: var(--bg); background: var(--fg); }
  button, .button { display: inline-flex; align-items: center; justify-content: center; font: inherit; font-size: 15px;
    font-weight: 600; color: var(--fg); background: var(--soft); border: 0; border-radius: 12px; padding: 0 14px;
    min-height: 40px; cursor: pointer; white-space: nowrap; }
  button.main { color: var(--bg); background: var(--go); } button.bad { color: var(--go); }
  button:disabled { opacity: .5; cursor: default; }
  input, textarea { width: 100%; font: inherit; color: inherit; background: transparent; border: 1px solid var(--line);
    border-radius: 12px; padding: 8px 12px; min-height: 44px; }
  :focus-visible { outline: 2px solid var(--go); outline-offset: 1px; }
  main { flex: 1; width: 100%; max-width: 1200px; margin: 0 auto; padding: 16px; }
  .row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; } .dim { color: var(--dim); font-size: 14px; }
  #crumbs { margin: 12px 0; overflow-wrap: anywhere; } #crumbs button { background: none; padding: 0 6px; color: var(--go); }
  #files .panes { display: grid; grid-template-columns: minmax(260px, 2fr) 3fr; gap: 20px; align-items: start; }
  ul { list-style: none; margin: 0; padding: 0; } li { border-bottom: 1px solid var(--line); }
  #list button { width: 100%; justify-content: space-between; gap: 12px; background: none; border-radius: 8px;
    font-weight: 400; min-height: 48px; padding: 4px 10px; text-align: left; white-space: normal; }
  #list button:hover, #list button[aria-current=true] { background: var(--soft); }
  #list span:first-child { overflow-wrap: anywhere; } #list span:last-child { flex: none; }
  .item { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px; padding: 10px 0; }
  .item > :first-child { min-width: 0; flex: 1 1 260px; overflow-wrap: anywhere; }
  #detail { display: flex; flex-direction: column; gap: 12px; min-width: 0; } #back { align-self: flex-start; }
  #preview img { max-width: 100%; border-radius: 12px; } #preview textarea { min-height: 45dvh; resize: vertical;
    font: 14px/1.5 ui-monospace, monospace; }
  .card { border: 1px solid var(--line); border-radius: 12px; padding: 14px; margin: 12px 0; }
  pre { font: 14px/1.5 ui-monospace, monospace; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 50dvh;
    overflow: auto; background: var(--soft); border-radius: 8px; padding: 10px; margin: 8px 0; }
  .warn { border: 2px solid var(--go); border-radius: 12px; padding: 12px 14px; }
  #note { position: sticky; bottom: 0; margin: 0; padding: 6px 16px calc(8px + env(safe-area-inset-bottom)); min-height: 36px;
    font-size: 14px; color: var(--dim); background: var(--bg); } #note.bad { color: var(--go); }
  dialog { width: min(440px, calc(100vw - 32px)); color: var(--fg); background: var(--bg); border: 1px solid var(--line);
    border-radius: 16px; padding: 20px; } dialog::backdrop { background: rgb(0 0 0 / .4); }
  dialog p { margin: 0 0 16px; overflow-wrap: anywhere; } dialog .row { justify-content: flex-end; margin-top: 16px; }
  body.drop main { outline: 3px dashed var(--go); outline-offset: -4px; }
  @media (max-width: 760px) {
    #files .panes { display: block; } #files.reading #browser { display: none; }
  }
  @media (min-width: 761px) { #back { display: none; } }
`;

// String.raw keeps the page's own backslashes. Apart from MAX_FILE, the script has no backticks or template holes.
const SCRIPT = String.raw`
  const MAX_FILE = ${MAX_FILE}, MAX_TEXT = 1024 * 1024;
  const IMAGE = /\.(png|jpe?g|gif|webp|avif|svg)$/i;
  const $ = (id) => document.getElementById(id);
  const el = (tag, props, ...kids) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...kids);
    return node;
  };
  const q = encodeURIComponent;
  const when = (at) => new Date(at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
  const bytes = (n) => n < 1024 ? n + " B" : n < 1048576 ? (n / 1024).toFixed(1) + " KB" : (n / 1048576).toFixed(1) + " MB";
  const who = (by) => by === "zorro" ? "Zorro" : "You";
  const note = (text, bad) => { $("note").textContent = text; $("note").className = bad ? "bad" : ""; };
  const nameOf = (path) => path.slice(path.lastIndexOf("/") + 1);
  const parentOf = (path) => path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";

  let tab = "files", folder = "", selected, base, crlf = false, dirty = false, ticket = 0, opening = 0;

  async function call(path, options) {
    let response;
    try {
      response = await fetch("/workspace/" + path, options);
    } catch {
      throw new Error("Couldn’t reach Zorro. Try again.");
    }
    if (response.ok) return response;
    const body = await response.json().catch(() => ({}));
    throw Object.assign(new Error(body.error || "Something went wrong."), { code: response.status });
  }
  const get = async (path) => (await call(path)).json();
  const post = async (path, body) =>
    (await call(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json();
  const send = async (path, body, guard) =>
    (await call("upload?path=" + q(path) + (guard ? "&base=" + q(guard) : ""), { method: "POST", body })).json();

  // One action at a time per button, with failures shown at the bottom of the page.
  const run = (task) => async (event) => {
    event?.preventDefault?.();
    const target = event?.submitter ?? event?.currentTarget;
    const lock = target instanceof HTMLButtonElement ? target : undefined;
    if (lock) lock.disabled = true;
    try { await task(event); } catch (error) { note(error.message, true); }
    if (lock) lock.disabled = false;
  };
  const button = (text, task, style) => el("button", { type: "button", textContent: text, className: style || "", onclick: run(task) });

  // Resolves to the entered text, or true when nothing was asked for; undefined when cancelled.
  function ask(message, action, value) {
    const box = $("ask"), field = $("askText");
    $("askMessage").textContent = message;
    $("askOk").textContent = action;
    field.hidden = value === undefined;
    field.value = value ?? "";
    box.returnValue = "";
    return new Promise((done) => {
      box.onclose = () => done(box.returnValue !== "ok" ? undefined : value === undefined ? true : field.value.trim());
      box.showModal();
      if (value !== undefined) field.select();
    });
  }
  $("askForm").onsubmit = (event) => { event.preventDefault(); $("ask").close("ok"); };
  $("askCancel").onclick = () => $("ask").close("");
  async function leave() {
    if (dirty && !(await ask("Discard your unsaved changes?", "Discard"))) return false;
    dirty = false;
    return true;
  }

  function closeFile() {
    opening++;
    selected = undefined;
    dirty = false;
    $("detail").hidden = true;
    $("files").classList.remove("reading");
    for (const node of $("list").querySelectorAll("[aria-current]")) node.removeAttribute("aria-current");
  }
  const openFolder = async (path) => { if (await leave()) location.hash = q(path); };

  async function loadFiles() {
    const mine = ++ticket;
    let data;
    try {
      data = await get("list?path=" + q(folder));
    } catch (error) {
      if (error.code === 404 && folder) { location.hash = q(parentOf(folder)); return; }
      throw error;
    }
    if (mine !== ticket) return;
    const parts = folder ? folder.split("/") : [];
    $("crumbs").replaceChildren(button("Workspace", () => openFolder("")),
      ...parts.flatMap((part, i) => ["/", button(part, () => openFolder(parts.slice(0, i + 1).join("/")))]));
    $("folderActions").hidden = !folder;
    $("list").replaceChildren(...data.entries.map((entry) => {
      const about = entry.kind === "file" ? bytes(entry.size) : entry.kind === "folder" ? "Folder" : "Not supported";
      const row = el("button", { type: "button", disabled: entry.kind === "other" },
        el("span", { textContent: (entry.kind === "folder" ? "📁 " : "") + entry.name }),
        el("span", { className: "dim", textContent: about }));
      row.onclick = run(async () => {
        if (entry.kind === "folder") return openFolder(entry.path);
        if (await leave()) await openFile(entry.path);
      });
      if (entry.path === selected) row.setAttribute("aria-current", "true");
      return el("li", {}, row);
    }));
    $("empty").hidden = data.entries.length > 0;
    $("more").hidden = !data.truncated;
  }

  async function openFile(path) {
    const mine = ++opening;
    const entry = (await get("list?path=" + q(parentOf(path)))).entries.find((item) => item.path === path);
    if (!entry) throw new Error("That file is no longer there.");
    const { versions } = await get("versions?path=" + q(path));
    let view, tag;
    if (IMAGE.test(entry.name)) view = el("img", { alt: entry.name, src: "/workspace/open?path=" + q(path) + "&at=" + q(entry.tag) });
    else if (entry.size <= MAX_TEXT) {
      const response = await call("file?path=" + q(path));
      tag = response.headers.get("x-workspace-tag");
      try {
        const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await response.arrayBuffer());
        if (!text.includes("\0")) {
          view = el("textarea", { value: text, spellcheck: false, oninput: () => { dirty = true; $("save").disabled = false; } });
          view.setAttribute("aria-label", "Content of " + entry.name);
          crlf = text.includes("\r\n");
        }
      } catch {}
    }
    if (mine !== opening) return;
    const editable = view?.tagName === "TEXTAREA";
    selected = path;
    base = tag;
    dirty = false;
    $("title").textContent = entry.name;
    $("meta").textContent = bytes(entry.size) + " · changed " + when(entry.at);
    $("open").href = "/workspace/open?path=" + q(path);
    $("download").href = "/workspace/file?path=" + q(path);
    $("save").hidden = !editable;
    $("save").disabled = true;
    $("preview").replaceChildren(view ?? el("p", { className: "dim", textContent: "No preview. Open or download it instead." }));
    $("history").hidden = !versions.length;
    $("versions").replaceChildren(...versions.map((version) => el("li", { className: "item" },
      el("span", {}, when(version.at) + " · " + bytes(version.size),
        el("div", { className: "dim", textContent: "Replaced by " + who(version.replacedBy) + " " + when(version.replacedAt) })),
      el("span", { className: "row" },
        el("a", { className: "button", textContent: "Download", href: "/workspace/file?version=" + q(version.id) }),
        button("Restore", async () => {
          if (!(await leave())) return;
          await post("revert", { id: version.id });
          await loadFiles();
          await openFile(path);
          note("Restored. The content it replaced is now an earlier version.");
        })))));
    $("detail").hidden = false;
    $("files").classList.add("reading");
    await loadFiles();
  }

  $("save").onclick = run(async () => {
    const path = selected;
    const text = $("preview").querySelector("textarea").value;
    await send(path, new Blob([crlf ? text.replace(/\n/g, "\r\n") : text]), base);
    dirty = false;
    await openFile(path);
    note("Saved.");
  });
  $("back").onclick = run(async () => { if (await leave()) closeFile(); });

  async function relocate(path) {
    const to = await ask("New name or place, from the top of the workspace", "Move", path);
    if (!to || to === path) return undefined;
    await post("move", { from: path, to });
    note("Moved to " + to + ".");
    return to;
  }
  $("move").onclick = run(async () => {
    if (!(await leave())) return;
    const to = await relocate(selected);
    if (!to) return;
    closeFile();
    if (parentOf(to) === folder) await openFile(to);
    else await loadFiles();
  });
  $("trash").onclick = run(async () => {
    const path = selected;
    if (!(await ask("Move “" + nameOf(path) + "” to the trash?", "Move to trash"))) return;
    await post("trash", { path });
    closeFile();
    await loadFiles();
    note("Moved to the trash.");
  });
  $("moveFolder").onclick = run(async () => {
    if (!(await leave())) return;
    const to = await relocate(folder);
    if (to) location.hash = q(to);
  });
  $("trashFolder").onclick = run(async () => {
    if (!(await leave())) return;
    const path = folder;
    if (!(await ask("Move the folder “" + nameOf(path) + "” and everything in it to the trash?", "Move to trash"))) return;
    await post("trash", { path });
    location.hash = q(parentOf(path));
    note("Moved to the trash.");
  });
  const inFolder = (name) => folder ? folder + "/" + name : name;
  $("newFolder").onclick = run(async () => {
    const name = await ask("Name of the new folder", "Create", "");
    if (!name) return;
    await post("folder", { path: inFolder(name) });
    await loadFiles();
    note("Created.");
  });
  $("newFile").onclick = run(async () => {
    if (!(await leave())) return;
    const name = await ask("Name of the new file", "Create", "notes.md");
    if (!name) return;
    const path = inFolder(name);
    await send(path, new Blob([]), "new");
    await openFile(path);
    note("Created.");
  });

  async function upload(files) {
    if (!files.length || !(await leave())) return;
    const failed = [];
    const target = folder;
    for (const file of files) {
      note("Uploading " + file.name + "…");
      const path = target ? target + "/" + file.name : file.name;
      try {
        if (file.size > MAX_FILE) throw new Error("it is over " + bytes(MAX_FILE));
        try {
          await send(path, file, "new");
        } catch (error) {
          if (error.code !== 409) throw error;
          if (!(await ask("“" + file.name + "” is already here. Replace it? The current content stays as an earlier version.", "Replace")))
            throw new Error("kept the one already here");
          await send(path, file);
        }
      } catch (error) {
        failed.push(file.name + ": " + error.message);
      }
    }
    closeFile();
    await loadFiles();
    note(failed.length ? "Not uploaded. " + failed.join("; ") : "Uploaded.", failed.length > 0);
  }
  $("upload").onclick = () => $("picker").click();
  $("picker").onchange = run(async () => {
    const files = [...$("picker").files];
    $("picker").value = "";
    await upload(files);
  });
  const dropping = (event) => tab === "files" && event.dataTransfer?.types.includes("Files");
  addEventListener("dragover", (event) => {
    if (!dropping(event)) return;
    event.preventDefault();
    document.body.classList.add("drop");
  });
  addEventListener("dragleave", (event) => { if (!event.relatedTarget) document.body.classList.remove("drop"); });
  addEventListener("drop", (event) => {
    if (!dropping(event)) return;
    document.body.classList.remove("drop");
    run(() => upload([...event.dataTransfer.files]))(event);
  });

  const nothing = (text) => el("li", { className: "item dim", textContent: text });
  async function loadTrash() {
    const { trash } = await get("activity");
    $("emptyTrash").hidden = !trash.length;
    $("trashed").replaceChildren(...(trash.length ? trash.map((item) => el("li", { className: "item" },
      el("span", {}, item.path, el("div", { className: "dim",
        textContent: (item.kind === "folder" ? "Folder" : bytes(item.size)) + " · " + who(item.by) + ", " + when(item.at) })),
      el("span", { className: "row" },
        button("Restore", async () => {
          const { entry } = await post("restore", { id: item.id });
          await loadTrash();
          note("Restored to " + entry.path + ".");
        }),
        button("Delete forever", async () => {
          if (!(await ask("Delete “" + item.path + "” and its earlier versions? This can’t be undone.", "Delete forever"))) return;
          await post("delete", { id: item.id });
          await loadTrash();
          note("Deleted.");
        }, "bad")))) : [nothing("The trash is empty.")]));
  }
  $("emptyTrash").onclick = run(async () => {
    if (!(await ask("Delete everything in the trash? This can’t be undone.", "Empty trash"))) return;
    await post("delete", { all: true });
    await loadTrash();
    note("The trash is empty.");
  });

  const DID = { created: "created", updated: "changed", folder: "created the folder", moved: "moved", trashed: "trashed",
    restored: "restored", deleted: "deleted for good" };
  async function loadLog() {
    const { events } = await get("activity");
    $("events").replaceChildren(...(events.length ? events.map((event) => el("li", { className: "item" },
      el("span", { textContent: who(event.by) + " " + DID[event.action] + " " + event.path + (event.to ? " → " + event.to : "") }),
      el("span", { className: "dim", textContent: when(event.at) }))) : [nothing("Nothing has happened yet.")]));
  }

  let drawn = "";
  async function loadCommands() {
    const { commands } = await get("activity");
    const state = JSON.stringify(commands);
    if (state === drawn) return commands;
    drawn = state;
    const boxed = commands.isolation === "bubblewrap";
    const computer = commands.isolation === "computer";
    $("off").hidden = commands.enabled;
    $("raw").hidden = boxed || computer;
    $("computer").hidden = !computer;
    $("boxed").hidden = !boxed;
    $("trouble").hidden = !commands.unavailable;
    $("trouble").textContent = commands.unavailable || "";
    $("limit").textContent = commands.enabled ? "Each command is stopped after " + commands.timeoutSeconds + " seconds." : "";
    const decide = (id, decision) => async () => { await post("commands/decide", { id, decision }); await loadCommands(); };
    $("runs").replaceChildren(...commands.runs.map((item) => {
      const card = el("div", { className: "card" }, el("strong", { textContent: item.reason }),
        el("div", { className: "dim", textContent: item.status + " · " + when(item.updatedAt)
          + (item.isolation === "bubblewrap" ? " · sandbox" : item.isolation === "computer" ? " · dedicated computer" : " · no sandbox")
          + (item.exitCode === undefined ? "" : " · exit code " + item.exitCode) }),
        el("pre", { textContent: item.command }));
      if (item.error) card.append(el("p", { textContent: item.error }));
      if (item.output) card.append(el("div", { className: "dim", textContent: item.truncated ? "Output (end only)" : "Output" }),
        el("pre", { textContent: item.output }));
      if (commands.enabled && item.status === "pending") card.append(el("div", { className: "row" },
        button(boxed ? "Run once in the sandbox" : computer ? "Run once in the dedicated computer" : "Run once as my user", decide(item.id, "approve"), "main"), button("Deny", decide(item.id, "deny"))));
      if (item.status === "running") card.append(button("Stop", async () => {
        await post("commands/stop", { id: item.id });
        await loadCommands();
      }, "bad"));
      return card;
    }));
    $("noRuns").hidden = commands.runs.length > 0;
    return commands;
  }

  const LOAD = { files: loadFiles, trashTab: loadTrash, log: loadLog, commands: loadCommands };
  async function show(next) {
    if (next !== tab && !(await leave())) return;
    if (next !== tab) { closeFile(); note(""); }
    tab = next;
    for (const id of Object.keys(LOAD)) $(id).hidden = id !== tab;
    for (const item of $("tabs").children) {
      if (item.dataset.tab === tab) item.setAttribute("aria-current", "page");
      else item.removeAttribute("aria-current");
    }
    await LOAD[tab]();
  }
  for (const item of $("tabs").children) item.onclick = run(() => show(item.dataset.tab));

  const follow = run(async () => {
    let path = "";
    try { path = decodeURIComponent(location.hash.slice(1)); } catch {}
    if (path !== folder) {
      if (!(await leave())) return;
      closeFile();
    }
    folder = path;
    await show("files");
  });
  addEventListener("hashchange", follow);
  addEventListener("beforeunload", (event) => { if (dirty) event.preventDefault(); });
  setInterval(() => { if (!document.hidden && tab === "commands") loadCommands().catch(() => {}); }, 3000);
  follow();
`;

export const PAGE = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Workspace · Zorro</title>
<style>${STYLE}</style>
<header>
  <a href="/">← Chat</a>
  <h1>Workspace</h1>
  <nav id="tabs" aria-label="Sections">
    <button type="button" data-tab="files">Files</button>
    <button type="button" data-tab="trashTab">Trash</button>
    <button type="button" data-tab="log">History</button>
    <button type="button" data-tab="commands">Commands</button>
  </nav>
</header>
<main>
  <section id="files">
    <div class="panes">
      <div id="browser">
        <div class="row">
          <button id="upload" type="button" class="main">Upload</button>
          <button id="newFile" type="button">New file</button>
          <button id="newFolder" type="button">New folder</button>
          <input id="picker" type="file" multiple hidden aria-label="Files to upload">
        </div>
        <div id="crumbs"></div>
        <ul id="list"></ul>
        <p id="empty" class="dim" hidden>Nothing here yet. Drop files here or upload them.</p>
        <p id="more" class="dim" hidden>This folder has more items than can be listed.</p>
        <div id="folderActions" class="row" hidden>
          <button id="moveFolder" type="button">Move or rename folder</button>
          <button id="trashFolder" type="button" class="bad">Trash folder</button>
        </div>
      </div>
      <article id="detail" hidden>
        <button id="back" type="button">← Files</button>
        <h2 id="title"></h2>
        <div id="meta" class="dim"></div>
        <div class="row">
          <button id="save" type="button" class="main" hidden>Save</button>
          <a id="open" class="button" target="_blank" rel="noopener">Open</a>
          <a id="download" class="button">Download</a>
          <button id="move" type="button">Move or rename</button>
          <button id="trash" type="button" class="bad">Trash</button>
        </div>
        <div id="preview"></div>
        <div id="history" hidden><h2>Earlier versions</h2><ul id="versions"></ul></div>
      </article>
    </div>
  </section>
  <section id="trashTab" hidden>
    <div class="row"><h2>Trash</h2><button id="emptyTrash" type="button" class="bad" hidden>Empty trash</button></div>
    <ul id="trashed"></ul>
  </section>
  <section id="log" hidden><h2>History</h2><ul id="events"></ul></section>
  <section id="commands" hidden>
    <h2>Commands</h2>
    <p id="raw" class="warn"><strong>This is not a sandbox.</strong> An approved command runs as your own system user. It
      starts in the workspace folder, but it can read, change and send anything your user can, anywhere on this computer.
      Approve only what you understand.</p>
    <p id="boxed" hidden>An approved command runs in a sandbox, without network, your other files or Zorro’s keys. It can
      still read, change and delete everything in the workspace, and those changes have no earlier versions. Files cannot
      be opened or changed here while it runs.</p>
    <p id="computer" hidden>An approved command runs in the separate offline computer container. It can change anything inside that computer, including its persistent files. The shared workspace, Zorro’s data and host are not mounted there. Do not put secrets in computer files.</p>
    <p id="trouble" class="warn" hidden></p>
    <p id="off" hidden>Commands are switched off. To allow requests, set <code>commands: { enabled: true, isolation:
      bubblewrap }</code> on Linux, or <code>commands: { enabled: true, isolation: none }</code> to run them without any
      protection, or <code>isolation: computer</code> with the dedicated Compose computer, for the workspace plugin in config.yaml. Then restart Zorro.</p>
    <p id="limit" class="dim"></p>
    <p id="noRuns" class="dim" hidden>No commands yet.</p>
    <div id="runs"></div>
  </section>
</main>
<p id="note" role="status"></p>
<dialog id="ask" aria-labelledby="askMessage">
  <form id="askForm">
    <p id="askMessage"></p>
    <input id="askText" aria-labelledby="askMessage" autocomplete="off">
    <div class="row">
      <button id="askCancel" type="button">Cancel</button>
      <button id="askOk" class="main"></button>
    </div>
  </form>
</dialog>
<script>${SCRIPT}</script>
</html>`;

export const PAGE_POLICY = [
  "default-src 'none'",
  `script-src 'sha256-${createHash("sha256").update(SCRIPT).digest("base64")}'`,
  "style-src 'unsafe-inline'",
  "connect-src 'self'",
  "img-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");
