/**
 * Two parts of /knowledge: memory as a whole, which is pausing what it learns and editing its two standing files, and
 * the dialog that forgets facts by a plan the owner sees first.
 */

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

export const FORGET_STYLE = `
  #forgetting { width: min(560px, calc(100vw - 32px)); } h3 { font-size: 15px; margin: 16px 0 0; }
  #plan p { margin: 8px 0; } #plan .list p { margin: 0; }
  .check { display: flex; align-items: center; gap: 12px; min-height: 44px; font-weight: 600; cursor: pointer; }
  .check input { flex: none; width: 20px; min-height: 20px; margin: 0; }
`;

export const FORGET_HTML = `
<dialog id="forgetting" aria-labelledby="planTitle">
  <h2 id="planTitle"></h2>
  <div id="plan"></div>
</dialog>`;

// Joined to the script of the page as well.
export const FORGET_SCRIPT = `
  const ENTRIES = { feed: "Feed", briefing: "Briefing", idea: "Idea", reflection: "Reflection" };
  const TRACES = {
    message: "Original message", fact: "Another fact", skill: "Skill", "old-note": "Older note",
    "started-idea": "Idea already started", commitment: "Commitment", "old-memory": "Earlier memory",
  };
  const line = (text, className = "") => el("p", { textContent: text, className });
  const quoted = ({ text }) => line("“" + text + "”");
  const entriesIn = (list) => list.length + (list.length === 1 ? " entry" : " entries");
  const group = (title, items) => items.length
    ? [el("h3", { textContent: title }), el("ul", { className: "list" }, ...items)] : [];
  const linked = (label, { title, href }, ...more) => el("li", {}, line(label + ": " + title),
    ...(href && local(href) ? [el("a", { href, textContent: "Open" })] : []), ...more);
  const entryRow = (entry) => linked(ENTRIES[entry.kind] ?? entry.kind, entry);

  // "looks" drops the answer to an earlier look, and "showing" is the plan in the open dialog.
  let looks = 0, showing;
  $("forgetting").onclose = () => {
    looks++;
    showing = undefined;
    $("plan").replaceChildren();
  };

  /** Asks what would go and shows it. Only the owner starts this, and it changes nothing. */
  async function planForget(ids) {
    const mine = ++looks;
    const plan = await call("/knowledge/forget/plan", { ids });
    if (mine === looks) showPlan(ids, plan);
  }

  function showPlan(ids, plan) {
    const me = showing = {};
    const { checked, items, option } = plan.derived;
    const facts = [...plan.facts, ...plan.repeats];
    // "unanswered" is a confirmation whose answer was lost, and "over" a plan that cannot be confirmed any more.
    let busy = false, unanswered = false, over = false, next = ids;

    const said = line("");
    said.setAttribute("role", "status");
    const say = teller(said);
    const effect = line(""), remains = line("", "dim");
    const also = el("input", { type: "checkbox" });
    const yes = el("button", { type: "button", className: "main" });
    const again = el("button", { type: "button", textContent: "Look again" });
    const close = el("button", { type: "button" });
    const changes = [];

    const draw = () => {
      const choice = also.checked ? option : plan;
      effect.textContent = choice.effect;
      remains.textContent = choice.remains;
      yes.textContent = unanswered ? "Ask again" : "Forget" + (also.checked ? " and remove " + entriesIn(items) : "");
      close.textContent = unanswered || over ? "Close" : facts.length === 1 ? "Keep it" : "Keep them";
      yes.hidden = over;
      again.hidden = !over || !next.length;
      yes.disabled = again.disabled = busy;
      for (const control of [also, ...changes]) control.disabled = busy || unanswered || over;
    };
    const act = (task) => async () => {
      if (busy) return;
      busy = true;
      draw();
      try { await task(); } catch (error) { say(error.message, true); }
      busy = false;
      draw();
    };
    /** Another choice of facts is another plan, which is shown and confirmed anew. */
    const change = (label, name, chosen) => {
      const button = el("button", { type: "button", textContent: label });
      button.setAttribute("aria-label", label + ": " + name);
      button.onclick = act(() => planForget(chosen));
      changes.push(button);
      return button;
    };

    const body = el("div", {},
      ...group("Facts to forget", [
        ...plan.facts.map((fact) => el("li", {}, quoted(fact), ...(ids.length > 1
          ? [change("Leave out", fact.text, ids.filter((id) => id !== fact.id))] : []))),
        ...plan.repeats.map((fact) => el("li", {}, quoted(fact), line("The same words, written down again", "dim"))),
      ]),
      ...group("Made from the same messages", items.map(entryRow)),
      ...(option ? [el("label", { className: "check" }, also, "Also remove " + entriesIn(items) + " listed here")]
        : [line(checked ? "Nothing in Feed, Ideas or Reflections cites the same messages."
          : "Zorro could not look for entries made from the same messages, so only the facts can be forgotten now.", "dim")]),
      line("This cannot be undone.", "bad"), effect,
      ...group("What stays", plan.reachable.map((trace) => linked(TRACES[trace.kind] ?? trace.kind, trace,
        ...(trace.id ? [change("Forget it too", trace.title, [...ids, trace.id])] : [])))),
      ...(plan.moreReachable ? [line("And " + plan.moreReachable + " more.", "dim")] : []),
      remains, ...plan.limits.map((text) => line(text, "dim")),
      line("Nothing is removed until you confirm. This plan is good until " + when(plan.expiresAt) + ".", "dim"));

    /** What a forgetting cut short did and did not do, as far as Zorro could tell. */
    const outcome = ({ forgotten = [], left, derivedRemoved }) => {
      const named = (list) => facts.filter(({ id }) => list.includes(id)).map((fact) => el("li", {}, quoted(fact)));
      return [
        ...group("Forgotten", named(forgotten)),
        ...group("Entries removed", items.filter(({ id }) => derivedRemoved.includes(id)).map(entryRow)),
        ...(left ? group("Not forgotten", named(left)) : [line("Which facts are gone could not be read.")]),
        remains,
      ];
    };

    also.onchange = draw;
    close.onclick = () => $("forgetting").close("");
    again.onclick = act(() => planForget(next));
    yes.onclick = act(async () => {
      const { plan: key } = also.checked ? option : plan;
      say("Forgetting…");
      let result, failure;
      try { result = await call("/knowledge/forget/confirm", { plan: key, confirm: true }); } catch (error) { failure = error; }
      // Also after a failure, which can come when some of it is done.
      refreshMemory();
      await load().catch(() => {});
      if (result?.forgotten) {
        if (showing === me) $("forgetting").close("");
        const removed = result.derivedRemoved;
        note("Forgotten" + (removed.length ? ", and " + entriesIn(removed) + " removed" : "") + ". " + result.remains);
        return;
      }
      // Without words of Zorro's own, such as from a gateway in between, it is no answer.
      const data = failure?.data?.error ? failure.data : undefined;
      if (!data) {
        unanswered = true;
        say("No answer came back, so it is not known whether anything was removed. You can ask again: this plan is never carried out twice.", true);
      } else {
        let text = failure.message;
        if (failure.status === 410 && unanswered) text += " What the first try did is not known. Look again to see what is there.";
        over = true;
        if (data.derivedRemoved) {
          body.replaceChildren(...outcome(data));
          next = data.left ?? ids;
          if (!next.length) text = "The facts are gone from memory, but something went wrong after that. Check the memory files on this page.";
        }
        say(text, true);
      }
      if (showing !== me) note(said.textContent, true);
    });

    draw();
    $("planTitle").textContent = facts.length === 1 ? "Forget this fact?" : "Forget these " + facts.length + " facts?";
    $("plan").replaceChildren(body, said, el("div", { className: "row" }, close, again, yes));
    if (!$("forgetting").open) $("forgetting").showModal();
    close.focus();
  }
`;
