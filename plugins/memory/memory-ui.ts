/** The part of /knowledge about memory as a whole: pausing what it learns, and editing its two standing files. */

export const CONTROLS_STYLE = `
  section { margin: 16px 0 24px; } section > p, details p { margin: 8px 0; overflow-wrap: anywhere; }
  .card { margin: 8px 0; padding: 8px 16px; border: 1px solid var(--line); border-radius: 12px; }
  summary { min-height: 44px; align-content: center; cursor: pointer; font-weight: 600; overflow-wrap: anywhere; }
  summary .dim { font-weight: 400; }
  .list { list-style: none; margin: 0; padding: 0; }
  .list li { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 8px 0;
    border-top: 1px solid var(--line); overflow-wrap: anywhere; }
  .list p { margin: 0; }
  textarea.file { min-height: 240px; font: 14px/1.5 ui-monospace, monospace; }
`;

export const CONTROLS_HTML = `
  <section aria-labelledby="learningTitle">
    <h2 id="learningTitle">Learning</h2>
    <p id="learning">Loading…</p>
    <p id="status" class="dim"></p>
    <p id="problem" class="bad"></p>
    <div class="row">
      <button id="pause" type="button" hidden></button>
      <button id="recheck" type="button" hidden>Check again</button>
    </div>
    <p id="controlNote" role="status"></p>
    <details id="chats" class="card" hidden>
      <summary>Pause single chats</summary>
      <ul id="chatList" class="list"></ul>
    </details>
    <p class="dim">Pausing stops Zorro from learning from chats by itself. It still uses what it knows, and you can still add, correct and forget facts here.</p>
  </section>
  <section aria-labelledby="filesTitle">
    <h2 id="filesTitle">Memory files</h2>
    <p class="dim">What Zorro learns is added to a log with one file per day, memory/YYYY-MM-DD.md. The log is only ever added to, so it cannot be edited here. The facts below come from it.</p>
    <p class="dim">USER.md and MEMORY.md are short summaries for everyday use. You can edit them, and Zorro may update them as it learns. Removing a line there does not forget the fact, which can come back from the log. Use Forget for that.</p>
    <p id="filesNote" role="status">Loading…</p>
    <div id="files"></div>
  </section>
`;

// Joined to the script of the page, whose helpers it uses. The same characters are off limits.
export const CONTROLS_SCRIPT = `
  const when = (at) => new Date(at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
  const controlNote = teller($("controlNote")), filesNote = teller($("filesNote"));
  const toggles = new Map();
  let controlTicket = 0;

  function chatRow(chat, all) {
    const name = chat.title || "Unnamed chat";
    const due = all && chat.enabled && chat.dueAt;
    const state = [
      !chat.enabled ? "Paused" : all ? "Learning" : "Paused with all chats",
      due && (due > Date.now() ? "next around " + when(due) : "due now"),
      chat.reason,
    ].filter(Boolean).join(" · ");
    const toggle = el("button", { type: "button", textContent: chat.enabled ? "Pause" : "Resume" });
    toggle.setAttribute("aria-label", toggle.textContent + " learning from " + name);
    toggle.onclick = run(() => setCapture({ id: chat.id, enabled: !chat.enabled }), controlNote);
    toggles.set(chat.id, toggle);
    return el("li", {}, el("div", {}, el("p", { textContent: name }), el("p", { textContent: state, className: "dim" })), toggle);
  }

  /** Never fails: what could not be read is said in its place. */
  async function loadControls() {
    const mine = ++controlTicket;
    const [status, capture] = await Promise.allSettled([call("/memory/status"), call("/memory/capture")]);
    if (mine !== controlTicket) return;
    const { ready, claims, mode, lastCaptureAt, lastError } = status.value ?? {};
    $("status").textContent = status.reason ? status.reason.message : [
      ready ? claims + (claims === 1 ? " fact" : " facts") + " in memory" : "Memory is not ready yet",
      mode && "mode: " + mode,
      lastCaptureAt && "last learned " + when(lastCaptureAt),
    ].filter(Boolean).join(" · ");
    $("problem").textContent = lastError ? "Last problem: " + lastError : "";
    const known = capture.value;
    $("recheck").hidden = !status.reason && !capture.reason;
    $("pause").hidden = !known;
    $("chats").hidden = !known?.threads.length;
    toggles.clear();
    $("chatList").replaceChildren(...(known?.threads ?? []).map((chat) => chatRow(chat, known.enabled)));
    if (!known) {
      $("learning").textContent = "Whether learning is on could not be read.";
      return;
    }
    $("learning").textContent = known.enabled ? "Zorro learns from your chats." : "Learning is paused for all chats.";
    $("pause").textContent = known.enabled ? "Pause learning" : "Resume learning";
    $("pause").onclick = run(() => setCapture({ enabled: !known.enabled }), controlNote);
  }

  async function setCapture(change) {
    controlNote("Saving…");
    try {
      await call("/memory/capture", change);
    } finally {
      // Also after a failure: the change can have arrived when its answer did not.
      await loadControls();
    }
    controlNote(change.enabled ? "Resumed." : "Paused.");
    toggles.get(change.id)?.focus();
  }

  const editors = new Map();
  let filesTicket = 0;

  /** One standing file. A save names the version it was made from, and unsaved text is only dropped when asked. */
  function editor(page) {
    const { file } = page;
    const mark = el("span", { className: "dim" });
    const field = el("textarea", { className: "file", spellcheck: false });
    field.setAttribute("aria-label", file);
    const save = el("button", { type: "button", className: "main", textContent: "Save" });
    const undo = el("button", { type: "button", textContent: "Discard changes" });
    const theirs = el("textarea", { className: "file", readOnly: true });
    theirs.setAttribute("aria-label", "New version of " + file);
    const replace = el("button", { type: "button", className: "bad", textContent: "Replace it with mine" });
    const take = el("button", { type: "button", textContent: "Use the new version" });
    const clash = el("div", {},
      el("p", { textContent: "This file has changed since you opened it. Your text above is not saved. The new version is:" }),
      theirs, el("div", { className: "row" }, replace, take));
    const said = el("p", {});
    said.setAttribute("role", "status");
    const say = teller(said);
    const node = el("details", { className: "card" }, el("summary", {}, file, mark), field,
      el("div", { className: "row" }, save, undo), said, clash);

    // "shown" is the text as the field gives it back, which can differ from the file in its line ends.
    let base, shown, newer, busy = false;
    const dirty = () => field.value !== shown;
    const draw = () => {
      mark.textContent = newer ? " · changed elsewhere, yours is not saved" : dirty() ? " · unsaved changes" : "";
      field.readOnly = busy;
      save.disabled = undo.disabled = busy || !dirty();
      save.hidden = undo.hidden = clash.hidden = false;
      if (newer) save.hidden = undo.hidden = true;
      else clash.hidden = true;
      replace.disabled = take.disabled = busy;
    };
    const adopt = (next) => {
      base = next;
      newer = undefined;
      field.value = next.text;
      shown = field.value;
    };
    const collide = (next) => {
      newer = next;
      theirs.value = next.text;
    };
    const act = (task) => async () => {
      if (busy) return;
      busy = true;
      draw();
      try { await task(); } catch (error) { say(error.message, true); }
      busy = false;
      draw();
    };
    const store = async (digest) => {
      const text = field.value;
      let failure;
      say("Saving…");
      try { await call("/memory/pages", { file, digest, text }); } catch (error) { failure = error; }
      // Read again either way: for the next digest, and because a save can arrive when its answer does not.
      const next = (await readPages().catch(() => [])).find((other) => other.file === file);
      const same = next && (failure ? next.text === text : next.text.trim() === text.trim());
      const moved = next && next.digest !== digest;
      if (same || (!failure && moved)) {
        adopt(next);
        say("Saved.");
      } else if (!failure && !next) {
        shown = text;
        say("Saved, but the file could not be read again. Reload the page before you edit it further.");
      } else if (moved) {
        collide(next);
        say("Not saved.", true);
      } else say((failure?.message ?? "The file did not change.") + " Your text is still here.", true);
    };
    const discard = (next) => act(async () => {
      if (!(await ask({ title: "Discard your changes?", text: "Your unsaved text in " + file + " will be gone.", ok: "Discard", no: "Keep editing" }))) return;
      adopt(next());
      say("");
    });
    field.oninput = draw;
    save.onclick = act(() => store(base.digest));
    replace.onclick = act(() => store(newer.digest));
    undo.onclick = discard(() => base);
    take.onclick = discard(() => newer);
    adopt(page);
    draw();
    return {
      node, dirty,
      /** The file as it is now. It replaces the text only when there is nothing unsaved. */
      offer(next) {
        if (busy) return;
        if (next.digest === base.digest) newer = undefined;
        else if (dirty() && field.value !== next.text) collide(next);
        else adopt(next);
        draw();
      },
    };
  }

  async function readPages() {
    const mine = ++filesTicket;
    const { pages } = await call("/memory/pages");
    if (mine === filesTicket) for (const page of pages) {
      const known = editors.get(page.file);
      if (known) known.offer(page);
      else {
        const made = editor(page);
        editors.set(page.file, made);
        $("files").append(made.node);
      }
    }
    return pages;
  }
  const loadPages = run(async () => { await readPages(); filesNote(""); }, filesNote);

  /** After a change to the facts, which can change the files too. */
  function refreshMemory() {
    void loadControls();
    void loadPages();
  }
  $("recheck").onclick = refreshMemory;
  window.addEventListener("beforeunload", (event) => {
    if ($("text").value.trim() || [...editors.values()].some(({ dirty }) => dirty())) event.preventDefault();
  });
  refreshMemory();
`;
