/** The owner's page for files: one self-contained document that runs only its own script. */
import { createHash } from "node:crypto";

const STYLE = `
  :root { color-scheme: light dark; --bg: light-dark(#fbfaf8, #161514); --fg: light-dark(#1d1b19, #ece8e3);
    --dim: light-dark(#6f6963, #a19a92); --soft: light-dark(#ebe6df, #2c2926); --line: light-dark(#ddd6cd, #35312d);
    --go: light-dark(#b3361f, #f0785f); }
  * { box-sizing: border-box; } [hidden] { display: none !important; }
  body { margin: 0; height: 100dvh; display: flex; flex-direction: column; background: var(--bg); color: var(--fg);
    font: 16px/1.5 system-ui, sans-serif; }
  a { color: var(--go); text-decoration: none; }
  header { display: flex; align-items: center; gap: 12px; padding: 12px 16px; border-bottom: 1px solid var(--line); }
  header a { display: inline-flex; align-items: center; min-height: 44px; }
  h1 { font-size: 18px; margin: 0; flex: 1; } h2 { font-size: 22px; line-height: 1.25; margin: 0; overflow-wrap: anywhere; }
  button, .button { display: inline-flex; align-items: center; justify-content: center; font: inherit; font-size: 15px;
    font-weight: 600; color: var(--fg); background: var(--soft); border: 0; border-radius: 12px; padding: 0 14px;
    min-height: 44px; cursor: pointer; }
  button.main { color: var(--bg); background: var(--go); } button.bad { color: var(--go); }
  button:disabled { opacity: .5; cursor: default; }
  button[aria-pressed=true] { outline: 2px solid var(--go); outline-offset: -2px; }
  input, select, textarea { width: 100%; font: inherit; color: inherit; background: transparent;
    border: 1px solid var(--line); border-radius: 12px; padding: 8px 12px; min-height: 44px; }
  option { background: var(--bg); color: var(--fg); }
  :focus-visible { outline: 2px solid var(--go); outline-offset: 1px; }
  main { flex: 1; min-height: 0; display: grid; grid-template-columns: 340px 1fr; }
  #side { display: flex; flex-direction: column; min-height: 0; border-right: 1px solid var(--line); }
  #filters { display: grid; grid-template-columns: 1fr auto; gap: 8px; padding: 12px; }
  #filters label:first-child { grid-column: 1 / -1; }
  #list { list-style: none; margin: 0; padding: 0 8px 16px; overflow-y: auto; flex: 1; }
  #list .open { width: 100%; display: block; text-align: left; background: none; font-weight: 400; padding: 10px 12px; }
  #list .open:hover, #list .open[aria-current=true] { background: var(--soft); }
  #list strong { display: block; font-weight: 600; overflow-wrap: anywhere; }
  #list .gone { padding: 10px 12px; border-bottom: 1px solid var(--line); }
  .dim, #list span { color: var(--dim); font-size: 13px; } #list span { display: block; overflow-wrap: anywhere; }
  #none { padding: 8px 20px; color: var(--dim); }
  #pane { min-width: 0; min-height: 0; display: flex; flex-direction: column; }
  #empty { margin: auto; padding: 24px; text-align: center; color: var(--dim); max-width: 440px; }
  #detail, #editor { flex: 1; min-height: 0; display: flex; flex-direction: column; gap: 12px; padding: 16px; margin: 0;
    overflow-y: auto; }
  .row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  .row select { width: auto; max-width: 100%; }
  #frame { flex: 1 0 auto; min-height: 50vh; display: flex; flex-direction: column; gap: 12px; align-items: center; }
  iframe { flex: 1; width: 100%; border: 1px solid var(--line); border-radius: 12px; background: Canvas; }
  #frame img { max-width: 100%; border: 1px solid var(--line); border-radius: 8px; background: #fff; }
  #frame img.page { width: min(100%, 900px); min-height: 200px; }
  #body { flex: 1; min-height: 240px; resize: none; font: 14px/1.5 ui-monospace, monospace; }
  #hint { margin: 0; }
  #note { min-height: 21px; margin: 0; padding: 4px 16px calc(8px + env(safe-area-inset-bottom)); font-size: 14px;
    color: var(--dim); } #note.bad { color: var(--go); }
  dialog { width: min(420px, calc(100vw - 32px)); color: var(--fg); background: var(--bg); border: 1px solid var(--line);
    border-radius: 16px; padding: 20px; } dialog::backdrop { background: rgb(0 0 0 / .4); }
  dialog p { margin: 0 0 16px; overflow-wrap: anywhere; } dialog .row { justify-content: flex-end; margin-top: 16px; }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  #back { display: none; }
  body.drop main { outline: 3px dashed var(--go); outline-offset: -8px; }
  @media (max-width: 760px) {
    main { display: block; } #side, #pane { height: 100%; } #side { border: 0; } #pane { display: none; }
    body.reading #side { display: none; } body.reading #pane { display: flex; } #back { display: inline-flex; }
  }
`;

// String.raw keeps the page's own backslashes. The page must not contain backticks or a dollar sign before a brace.
const SCRIPT = String.raw`
  const $ = (id) => document.getElementById(id);
  const el = (tag, props, ...kids) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...kids);
    return node;
  };
  const MB = 1024 * 1024, LIMIT = 50 * MB;
  const NAMES = { text: "Text", markdown: "Markdown", html: "Web page", pdf: "PDF", docx: "Word", xlsx: "Spreadsheet",
    pptx: "Slides", image: "Image", file: "File" };
  const HINTS = {
    text: "Plain text, kept exactly as you write it.",
    markdown: "Headings, lists, tables and links in Markdown.",
    html: "One self-contained page. Scripts do not run in the preview.",
    pdf: "Write Markdown; it becomes a PDF.",
    docx: "Write Markdown; it becomes a Word document.",
    xlsx: "Write Markdown tables; each becomes a sheet named after the heading above it. A cell such as =SUM(B2:B9) is a formula.",
    pptx: "Write Markdown; each # or ## heading starts a slide.",
    image: "Write SVG; it becomes a PNG image.",
  };
  let items, trash = [], current, versions = [], shown, editing, dirty = false, ticket = 0;
  let inTrash = false, hits = new Map(), searching;

  const when = (at) => new Date(at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
  const day = (at) => new Date(at).toLocaleDateString([], { dateStyle: "medium" });
  const bytes = (n) => n < 1024 ? n + " B" : n < MB ? (n / 1024).toFixed(1) + " KB" : (n / MB).toFixed(1) + " MB";
  const who = (by) => by === "zorro" ? "Zorro" : "You";
  const link = (kind, id, version) => "/library/" + kind + "?id=" + encodeURIComponent(id) + "&version=" + version;
  const note = (text, bad) => { $("note").textContent = text; $("note").className = bad ? "bad" : ""; };
  const wordsOf = (text) => text.toLowerCase().split(/\s+/).filter(Boolean);

  async function send(path, options) {
    let response;
    try {
      response = await fetch(path, options);
    } catch {
      throw new Error("Couldn’t reach Zorro. Try again.");
    }
    if (response.ok) return response;
    const problem = await response.json().catch(() => ({}));
    throw Object.assign(new Error(problem.error || "Something went wrong."), { code: response.status });
  }
  const call = (path, body) =>
    send(path, body && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  // One action at a time, with its button off while it runs.
  const run = (task) => async (event) => {
    event?.preventDefault?.();
    const button = event?.submitter ?? event?.currentTarget;
    const lock = button instanceof HTMLButtonElement ? button : undefined;
    if (lock) lock.disabled = true;
    try { await task(event); } catch (error) { note(error.message, true); }
    if (lock) lock.disabled = false;
  };

  // Resolves to the entered text, or true when nothing was asked for; undefined when cancelled.
  function ask(message, action, value) {
    const box = $("ask"), field = $("askText");
    $("askMessage").textContent = message;
    $("askOk").textContent = action;
    field.hidden = value === undefined;
    field.value = value ?? "";
    box.returnValue = "";
    return new Promise((done) => {
      box.onclose = () => done(box.returnValue !== "ok" ? undefined : value === undefined ? true : field.value);
      box.showModal();
      if (value !== undefined) field.select();
    });
  }
  $("askForm").onsubmit = (event) => { event.preventDefault(); $("ask").close("ok"); };
  $("askCancel").onclick = () => $("ask").close("");

  function panel(which) {
    for (const id of ["empty", "detail", "editor"]) $(id).hidden = id !== which;
    document.body.classList.toggle("reading", which !== "empty");
  }
  async function leave() {
    if (dirty && !(await ask("Discard your unsaved changes?", "Discard"))) return false;
    dirty = false;
    return true;
  }

  function openRow(item) {
    const button = el("button", { type: "button", className: "open", onclick: run(async () => { if (await leave()) await show(item.id); }) },
      el("strong", { textContent: item.title }),
      el("span", { textContent: NAMES[item.type] + " · " + when(item.at) + " · " + who(item.by) }));
    if (hits.get(item.id)) button.append(el("span", { textContent: hits.get(item.id) }));
    if (item.id === current?.id) button.setAttribute("aria-current", "true");
    return el("li", {}, button);
  }
  function trashRow(item) {
    const restore = el("button", { type: "button", textContent: "Restore", onclick: run(async () => {
      await call("/library/restore", { id: item.id });
      await refresh();
      if (!(await leave())) return;
      inTrash = false;
      await show(item.id);
      note("Restored.");
    }) });
    const purge = el("button", { type: "button", className: "bad", textContent: "Delete forever", onclick: run(async () => {
      if (!(await ask("Delete “" + item.title + "” forever? This can’t be undone.", "Delete forever"))) return;
      await call("/library/purge", { id: item.id });
      await refresh();
      note("Deleted forever.");
    }) });
    restore.setAttribute("aria-label", "Restore " + item.title);
    purge.setAttribute("aria-label", "Delete " + item.title + " forever");
    return el("li", { className: "gone" },
      el("strong", { textContent: item.title }),
      el("span", { textContent: NAMES[item.type] + " · deleted " + day(item.deletedAt) + " · kept until " + day(item.until) }),
      el("div", { className: "row" }, restore, purge));
  }
  function drawList() {
    if (!items) return;
    const words = wordsOf($("find").value), kind = $("kind").value, all = inTrash ? trash : items;
    const found = all.filter((item) => (!kind || item.type === kind) &&
      (words.every((word) => item.title.toLowerCase().includes(word)) || (!inTrash && hits.has(item.id))));
    const focused = $("list").contains(document.activeElement);
    $("list").replaceChildren(...found.map(inTrash ? trashRow : openRow));
    if (focused) $("list").querySelector("[aria-current]")?.focus();
    $("bin").setAttribute("aria-pressed", String(inTrash));
    $("bin").textContent = "Trash" + (trash.length ? " (" + trash.length + ")" : "");
    $("none").hidden = found.length > 0;
    $("none").textContent = all.length ? "Nothing matches." : inTrash ? "The trash is empty." : "Nothing here yet.";
  }
  async function refresh() {
    const [live, gone] = await Promise.all([call("/library"), call("/library/trash")]);
    const next = [(await live.json()).items, (await gone.json()).items];
    // Redrawing an unchanged list could swallow the click that brought the window back.
    if (items && JSON.stringify(next) === JSON.stringify([items, trash])) return;
    [items, trash] = next;
    drawList();
  }
  // Titles match at once; what is written inside the files follows from the server.
  $("find").oninput = () => {
    clearTimeout(searching);
    hits = new Map();
    drawList();
    const query = $("find").value.trim();
    if (query.length < 2 || inTrash) return;
    searching = setTimeout(async () => {
      try {
        const found = (await (await call("/library/search?q=" + encodeURIComponent(query))).json()).items;
        if ($("find").value.trim() !== query) return;
        hits = new Map(found.map((item) => [item.id, item.snippet]));
        drawList();
      } catch (error) { note(error.message, true); }
    }, 250);
  };
  $("kind").onchange = drawList;
  $("bin").onclick = () => { inTrash = !inTrash; drawList(); };

  const message = (text) => el("p", { className: "dim", textContent: text });
  function picture(source, alt, page) {
    const image = el("img", { alt, loading: "lazy", src: source, className: page ? "page" : "" });
    image.onerror = () => image.replaceWith(message(page ? "This page could not be shown. Open the file in a tab instead." : "This image could not be shown."));
    return image;
  }
  function preview(version) {
    if (version.type === "image") return [picture(link("view", current.id, shown), current.title)];
    if (version.type === "file") return [message("There is no preview for this kind of file. Download it to open it.")];
    if (version.type === "pdf") {
      if (!version.pages) return [message("This PDF could not be read. Open it in a tab instead.")];
      const count = Math.min(version.pages, 200);
      const pages = Array.from({ length: count }, (_, i) =>
        picture(link("page", current.id, shown) + "&page=" + (i + 1), "Page " + (i + 1) + " of " + version.pages, true));
      if (count < version.pages) pages.push(message("The first " + count + " pages are shown. Open the file in a tab for the rest."));
      return pages;
    }
    const frame = el("iframe", { title: "Preview of " + current.title });
    frame.setAttribute("sandbox", version.type === "markdown" ? "allow-popups allow-popups-to-escape-sandbox" : "");
    frame.src = link("view", current.id, shown);
    return [frame];
  }
  function drawVersion() {
    const version = versions.find((entry) => entry.version === shown);
    $("title").textContent = current.title;
    $("meta").textContent = NAMES[version.type] + (version.pages ? " · " + version.pages + (version.type === "pptx" ? " slides" : " pages") : "") +
      " · " + bytes(version.size) + " · saved by " + who(version.by) + " " + when(version.at);
    $("versions").replaceChildren(...versions.map((entry) => el("option", {
      value: entry.version,
      textContent: "Version " + entry.version + (entry.version === current.version ? " (latest)" : "") + " · " + when(entry.at) + " · " + who(entry.by),
    })));
    $("versions").value = shown;
    $("revert").hidden = shown === current.version;
    $("edit").hidden = shown !== current.version || !version.editable;
    $("download").href = link("file", current.id, shown);
    $("full").href = link("view", current.id, shown);
    $("full").hidden = version.type === "file";
    $("frame").replaceChildren(...preview(version));
  }
  async function show(id) {
    const mine = ++ticket;
    let data;
    try {
      data = await (await call("/library/history?id=" + encodeURIComponent(id))).json();
    } catch (error) {
      if (mine === ticket && error.code === 404) { close(); await refresh(); }
      throw error;
    }
    if (mine !== ticket) return;
    current = data.item;
    versions = data.versions;
    shown = current.version;
    history.replaceState(null, "", "#" + current.id);
    note("");
    drawVersion();
    drawList();
    panel("detail");
  }
  function close() {
    ticket++;
    current = editing = undefined;
    history.replaceState(null, "", location.pathname);
    drawList();
    panel("empty");
  }

  const hint = () => { $("hint").textContent = HINTS[$("type").value]; };
  function compose(draft) {
    editing = draft;
    dirty = false;
    $("heading").textContent = draft.id ? "Edit" : "New file";
    $("name").value = draft.title;
    $("type").value = draft.type;
    $("body").value = draft.content;
    hint();
    note("");
    panel("editor");
    $(draft.id ? "body" : "name").focus();
  }
  $("name").oninput = $("body").oninput = () => { dirty = true; };
  $("type").onchange = () => { dirty = true; hint(); };
  $("editor").onsubmit = run(async () => {
    const draft = { title: $("name").value, type: $("type").value, content: $("body").value };
    const target = editing.id ? { id: editing.id } : { requestId: editing.requestId };
    note("Saving…");
    const { item, notes = [] } = await (await call("/library/save", { ...draft, ...target })).json();
    dirty = false;
    await refresh();
    await show(item.id);
    note(["Saved.", ...notes].join(" "));
  });
  $("cancel").onclick = run(async () => {
    if (!(await leave())) return;
    if (editing?.id) await show(editing.id);
    else close();
  });
  $("new").onclick = run(async () => {
    if (await leave()) compose({ title: "", type: "markdown", content: "", requestId: crypto.randomUUID() });
  });
  $("back").onclick = run(async () => { if (await leave()) close(); });

  $("versions").onchange = () => { shown = Number($("versions").value); drawVersion(); };
  $("edit").onclick = run(async () => {
    const { id, title, type, version } = current;
    const content = await (await call(link("source", id, version))).text();
    if (current?.id === id) compose({ id, title, type, content });
  });
  $("revert").onclick = run(async () => {
    const { id } = current, version = shown;
    await call("/library/revert", { id, version });
    await refresh();
    await show(id);
    note("Restored version " + version + " as the latest.");
  });
  $("rename").onclick = run(async () => {
    const { id } = current;
    const title = await ask("Rename this file", "Rename", current.title);
    if (title === undefined) return;
    await call("/library/rename", { id, title });
    await refresh();
    await show(id);
    note("Renamed.");
  });
  $("delete").onclick = run(async () => {
    const { id, title } = current;
    if (!(await ask("Move “" + title + "” to the trash? You can restore it for 30 days.", "Move to trash"))) return;
    await call("/library/delete", { id }).catch((error) => { if (error.code !== 404) throw error; });
    close();
    await refresh();
    note("Moved to the trash.");
  });

  // With an id, the file becomes the next version of that one.
  async function upload(files, id) {
    if (!files.length || !(await leave())) return;
    const failed = [], notes = [];
    let last;
    for (const file of files) {
      note("Uploading " + file.name + "…");
      try {
        if (file.size > LIMIT) throw new Error("it is over 50 MB");
        const target = id ? "&id=" + encodeURIComponent(id) : "&requestId=" + crypto.randomUUID();
        const saved = await (await send("/library/upload?name=" + encodeURIComponent(file.name) + target,
          { method: "POST", headers: { "content-type": "application/octet-stream" }, body: file })).json();
        last = saved.item;
        notes.push(...(saved.notes ?? []));
      } catch (error) {
        failed.push(file.name + ": " + error.message);
      }
    }
    await refresh();
    if (last) { inTrash = false; await show(last.id); }
    note(failed.length ? "Not uploaded. " + failed.join("; ") : ["Uploaded.", ...notes].join(" "), failed.length > 0);
  }
  $("upload").onclick = () => $("file").click();
  $("file").onchange = run(async () => {
    const files = [...$("file").files];
    $("file").value = "";
    await upload(files);
  });
  $("replace").onclick = () => $("other").click();
  $("other").onchange = run(async () => {
    const files = [...$("other").files];
    $("other").value = "";
    if (current) await upload(files, current.id);
  });
  const dropping = (event) => event.dataTransfer?.types.includes("Files");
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

  addEventListener("beforeunload", (event) => { if (dirty) event.preventDefault(); });
  addEventListener("focus", () => { refresh().catch(() => {}); });
  const follow = run(async () => {
    const id = location.hash.slice(1);
    if (id && id !== current?.id && (await leave())) await show(id);
  });
  addEventListener("hashchange", follow);
  run(async () => { await refresh(); await follow(); })();
`;

export const pageHtml = (maxTitle: number) => `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Files · Zorro</title>
<style>${STYLE}</style>
<header>
  <a href="/">← Chat</a>
  <h1>Files</h1>
  <button id="upload" type="button">Upload</button>
  <button id="new" type="button" class="main">New</button>
  <input id="file" type="file" multiple hidden aria-label="Files to upload">
  <input id="other" type="file" hidden aria-label="New version to upload">
</header>
<main>
  <nav id="side" aria-label="Files">
    <div id="filters">
      <label><span class="sr">Search titles and contents</span><input id="find" type="search" placeholder="Search files"></label>
      <label><span class="sr">Kind of file</span><select id="kind">
        <option value="">All kinds</option><option value="pdf">PDF</option><option value="docx">Word</option>
        <option value="xlsx">Spreadsheets</option><option value="pptx">Slides</option><option value="image">Images</option>
        <option value="markdown">Markdown</option><option value="text">Text</option><option value="html">Web pages</option>
        <option value="file">Other files</option>
      </select></label>
      <button id="bin" type="button" aria-pressed="false">Trash</button>
    </div>
    <p id="none" hidden></p>
    <ul id="list"></ul>
  </nav>
  <section id="pane" aria-label="Selected file">
    <div id="empty">
      <p>Pick a file, drop some here, or ask Zorro to make a document, spreadsheet, slide deck or image for you.</p>
    </div>
    <article id="detail" hidden>
      <div class="row"><button id="back" type="button">← Files</button></div>
      <h2 id="title"></h2>
      <div id="meta" class="dim"></div>
      <div class="row">
        <a id="download" class="button" download>Download</a>
        <button id="edit" type="button">Edit</button>
        <button id="rename" type="button">Rename</button>
        <button id="replace" type="button">Upload new version</button>
        <a id="full" class="button" target="_blank" rel="noopener">Open in a tab</a>
        <button id="delete" type="button" class="bad">Delete</button>
      </div>
      <div class="row">
        <label><span class="sr">Version history</span><select id="versions"></select></label>
        <button id="revert" type="button" class="main" hidden>Restore this version</button>
      </div>
      <div id="frame"></div>
    </article>
    <form id="editor" hidden>
      <h2 id="heading"></h2>
      <label><span class="sr">Title</span><input id="name" maxlength="${maxTitle}" placeholder="Title" required></label>
      <label><span class="sr">Kind of file</span><select id="type" aria-describedby="hint">
        <option value="markdown">Markdown</option><option value="text">Text</option><option value="html">Web page (HTML)</option>
        <option value="pdf">PDF</option><option value="docx">Word document</option><option value="xlsx">Spreadsheet</option>
        <option value="pptx">Slides</option><option value="image">Image (from SVG)</option>
      </select></label>
      <p id="hint" class="dim"></p>
      <textarea id="body" aria-label="Content" placeholder="Write or paste here" required></textarea>
      <div class="row">
        <button class="main">Save</button>
        <button id="cancel" type="button">Cancel</button>
      </div>
    </form>
  </section>
</main>
<p id="note" role="status"></p>
<dialog id="ask" aria-labelledby="askMessage">
  <form id="askForm">
    <p id="askMessage"></p>
    <input id="askText" aria-label="Title" maxlength="${maxTitle}">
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
  "img-src 'self'",
  "connect-src 'self'",
  "frame-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");
