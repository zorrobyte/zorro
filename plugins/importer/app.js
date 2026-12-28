/** The page at /import-memory. What is pasted or found in a file lives in this page only; a reload drops it. */
(() => {
  const $ = (id) => document.getElementById(id);
  const el = (tag, props, ...kids) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...kids);
    return node;
  };

  /** Checks running at once. Each one compares a statement with everything in memory. */
  const CHECKS = 4;
  const MAX_FILE = 100 * 1024 * 1024;
  const BLOCKED = "It cannot be imported. Change it to import it.";
  const LABELS = {
    new: "",
    checking: "Checking what Zorro knows…",
    unchecked: "Not checked yet.",
    known: "Zorro already knows this.",
    similar: "Zorro knows something similar.",
    repeat: "Repeats a fact above.",
    secret: `This looks like a password, code or account number. ${BLOCKED}`,
    private: `This asks not to be remembered. ${BLOCKED}`,
    long: `This is too long for one fact. ${BLOCKED}`,
    blocked: BLOCKED,
    empty: "Nothing to import.",
    saving: "Importing…",
    stored: "Imported.",
    unrecorded: "Nothing new was recorded. A fuller sentence may help.",
    failed: "Not confirmed. Importing it again is safe.",
  };
  const CHOOSABLE = new Set(["new", "similar", "repeat", "unrecorded", "failed"]);
  const BAD = new Set(["secret", "private", "long", "blocked", "failed"]);

  let items = [];
  /** Counts lists, so checks for an earlier one stop. */
  let round = 0;
  let busy = false;
  let importing = false;
  let stopping = false;
  let online = false;
  /** The parts of the owner's messages from a file that no model was asked about yet. */
  let parts = [];
  let model;

  const note = (text, bad) => {
    $("note").textContent = text;
    $("note").className = bad ? "bad" : "";
  };
  const counted = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
  const facts = (count) => counted(count, "fact");
  const sentences = (list) => list.filter(Boolean).join(" ");
  /** The server refused this statement itself, so others can still go through. */
  const refused = (error) => [400, 413, 422].includes(error.status);

  const FALLBACKS = {
    401: "You are signed out. Sign in again in another tab.",
    404: "Long-term memory is switched off, so nothing can be imported.",
    413: "This is too large.",
  };

  async function send(path, type, body) {
    let response;
    try {
      response = await fetch(path, { method: "POST", headers: { "content-type": type }, body });
    } catch {
      throw new Error("Couldn’t reach Zorro.");
    }
    const data = await response.json().catch(() => ({}));
    if (response.ok) return data;
    const message = data.error || FALLBACKS[response.status] || "Something went wrong.";
    throw Object.assign(new Error(message), { status: response.status, data });
  }
  const call = (path, body) => send(path, "application/json", JSON.stringify(body));

  function refresh() {
    const chosen = items.filter((item) => item.chosen).length;
    const checking = items.some((item) => item.status === "checking");
    $("import").textContent = chosen ? `Import ${facts(chosen)}` : "Import";
    $("import").disabled = busy || checking || !online || !chosen;
    $("stop").hidden = !importing;
    for (const id of ["all", "none", "preview", "retry", "read"]) $(id).disabled = busy;
    $("summarize").disabled = busy || !model;
    for (const item of items) {
      item.box.checked = item.chosen;
      item.box.disabled = busy || !CHOOSABLE.has(item.status);
      item.field.disabled = busy || item.status === "stored";
    }
  }

  /** Runs one request with the page held still. Undefined when it failed, which the page then says. */
  async function working(text, action) {
    busy = true;
    refresh();
    note(text);
    try {
      const result = await action();
      note("");
      return result;
    } catch (error) {
      note(error.message, true);
      return undefined;
    } finally {
      busy = false;
      refresh();
    }
  }

  function mark(item, status, detail = "") {
    item.status = status;
    if (!CHOOSABLE.has(status)) item.chosen = false;
    item.about.textContent = [LABELS[status], detail].filter(Boolean).join(" ");
    item.about.className = status === "stored" ? "good" : BAD.has(status) ? "bad" : "";
  }

  const quoted = (found) => found.map((fact) => `“${fact.text}”`).join(" ");
  const place = ({ chat, at }) => (at ? `${chat}, ${new Date(at).toISOString().slice(0, 10)}` : chat);

  function offline(error) {
    online = false;
    $("offlineText").textContent = `${error.message} Your list stays here until you leave this page.`;
    $("offline").hidden = false;
  }

  /** Whether memory has the statement already. Changes nothing. Throws when memory cannot answer. */
  async function check(item) {
    const turn = ++item.turn;
    const text = item.field.value.trim();
    if (!text) {
      mark(item, "empty");
      return;
    }
    mark(item, "checking");
    refresh();
    try {
      const { status, facts: found } = await call("/knowledge/check", { text });
      if (turn !== item.turn) return;
      item.chosen = status === "new";
      mark(item, status, quoted(found));
    } catch (error) {
      if (turn !== item.turn) return;
      if (!refused(error)) {
        mark(item, "unchecked");
        throw error;
      }
      mark(item, "blocked", error.message);
    }
  }

  async function checkAll() {
    const mine = round;
    const waiting = items.filter((item) => item.status === "unchecked");
    $("offline").hidden = true;
    online = true;
    const worker = async () => {
      while (online && mine === round && waiting.length) {
        try {
          await check(waiting.shift());
        } catch (error) {
          if (mine === round) offline(error);
        }
        if (mine === round) refresh();
      }
    };
    refresh();
    await Promise.all(Array.from({ length: CHECKS }, worker));
    if (mine === round) refresh();
  }

  /** An edited statement is a different one, so it is screened and compared again. */
  async function recheck(item) {
    try {
      await check(item);
      // Memory answers again, so the rest can follow.
      if (!online && items.includes(item)) await checkAll();
    } catch (error) {
      if (items.includes(item)) offline(error);
    }
    refresh();
  }

  function row(found, index) {
    const item = { status: found.status, chosen: false, turn: 0 };
    item.box = el("input", { type: "checkbox" });
    item.box.setAttribute("aria-label", `Import fact ${index + 1}`);
    item.field = el("textarea", { value: found.text, rows: 2 });
    item.field.setAttribute("aria-label", `Fact ${index + 1}`);
    item.about = el("p", {});
    item.box.onchange = () => {
      item.chosen = item.box.checked;
      refresh();
    };
    item.field.oninput = () => {
      // Nothing that was not checked in this wording can be imported.
      item.turn++;
      mark(item, "unchecked");
      refresh();
    };
    // On leaving the field, not on "change": that stays silent when an edit is typed back.
    item.field.onblur = () => {
      if (item.status === "unchecked" && !busy) return recheck(item);
    };
    mark(item, found.status === "new" ? "unchecked" : found.status);
    const node = el("li", {}, el("label", {}, item.box), item.field);
    if (found.category) node.append(el("p", { textContent: found.category }));
    if (found.source)
      node.append(el("p", { textContent: `You wrote: “${found.source.quote}” (${place(found.source)})` }));
    node.append(item.about);
    return { item, node };
  }

  /** Puts facts on the list, in place of what is there or after it. */
  async function show(found, more, add) {
    if (!add) {
      round++;
      items = [];
      $("items").replaceChildren();
    }
    const rows = found.map((fact, index) => row(fact, items.length + index));
    items = [...items, ...rows.map(({ item }) => item)];
    $("items").append(...rows.map(({ node }) => node));
    $("about").textContent = sentences([
      `Found ${facts(items.length)}. Edit the wording or untick what Zorro should not keep.`,
      ...more,
    ]);
    $("review").hidden = false;
    $("done").hidden = true;
    $("reviewTitle").focus();
    await checkAll();
  }
  const showStatements = ({ items: found, skipped, left }) =>
    show(found, [
      skipped && `${counted(skipped, "other line was", "other lines were")} not read as facts.`,
      left && `${facts(left)} more did not fit. Paste only the end of the list after this round.`,
    ]);

  $("pasteForm").onsubmit = async (event) => {
    event.preventDefault();
    if (busy) return;
    const result = await working("Reading…", () =>
      call("/import-memory/preview", { text: $("pasted").value }),
    );
    if (result) await showStatements(result);
  };

  /** Shows what the next request would send, before the owner asks for it. */
  function offer() {
    const [next] = parts;
    $("part").hidden = !next;
    if (!next) return;
    const size = next.reduce((sum, { text }) => sum + text.length, 0);
    $("partAbout").textContent = sentences([
      model
        ? `This sends ${counted(next.length, "message")} of yours (${size} characters) to ${model}, the model of your main chat. It takes a few requests to find facts and check them against your words.`
        : "No model is configured, so Zorro cannot look for facts.",
      "Nothing is sent until you press the button, and nothing is saved until you confirm.",
      parts.length > 1 && `${counted(parts.length - 1, "more part follows", "more parts follow")} after this one.`,
    ]);
    $("messages").replaceChildren(
      ...next.map((message) =>
        el("li", {}, el("p", { textContent: message.text }), el("p", { className: "dim", textContent: place(message) })),
      ),
    );
    $("summarize").textContent = model ? `Find facts with ${model}` : "Find facts";
    refresh();
  }

  $("fileForm").onsubmit = async (event) => {
    event.preventDefault();
    const [file] = $("file").files;
    if (busy || !file) return;
    if (file.size > MAX_FILE) {
      note("This file is larger than 100 MB.", true);
      return;
    }
    const result = await working("Reading the file…", () =>
      send("/import-memory/upload", "application/octet-stream", file),
    );
    if (!result) return;
    parts = result.parts ?? [];
    model = result.model;
    offer();
    $("source").textContent = "";
    if (result.kind === "facts") {
      await showStatements(result);
      return;
    }
    const { source, skipped, left } = result;
    const messages = (count) => counted(count, "message");
    $("source").textContent = sentences([
      `${file.name}: ${counted(source.chats, "chat")} from ${source.formats.join(" and ")}.`,
      !parts.length && "None of your messages in it can be used.",
      skipped.secret && `${messages(skipped.secret)} left out because of a possible password, code or number.`,
      skipped.private && `${messages(skipped.private)} left out because you asked not to keep them.`,
      skipped.long && `${messages(skipped.long)} left out because of their length.`,
      skipped.quoted && `${messages(skipped.quoted)} left out without words of your own.`,
      source.unread && `${counted(source.unread, "entry", "entries")} could not be read as a chat.`,
      left && `${messages(left)} past the limit. The newest chats come first.`,
    ]);
    if (parts.length) $("partTitle").focus();
  };

  $("summarize").onclick = async () => {
    const [messages] = parts;
    if (busy || !messages || !model) return;
    const result = await working(`Asking ${model}…`, async () => {
      try {
        return await call("/import-memory/summarize", { messages, model });
      } catch (error) {
        // The owner sees the new name first, and then decides again.
        if (error.data?.model) {
          model = error.data.model;
          offer();
        }
        throw error;
      }
    });
    if (!result) return;
    parts = parts.slice(1);
    offer();
    const dropped =
      result.dropped && `${facts(result.dropped)} left out as outdated or with a date you did not write.`;
    if (result.items.length) await show(result.items, [dropped], true);
    else note(sentences(["No lasting facts found in these messages.", dropped]));
  };

  $("retry").onclick = () => checkAll();
  const choose = (wanted) => () => {
    for (const item of items) item.chosen = wanted && CHOOSABLE.has(item.status);
    refresh();
  };
  $("all").onclick = choose(true);
  $("none").onclick = choose(false);

  $("copy").onclick = async () => {
    try {
      await navigator.clipboard.writeText($("prompt").value);
      $("copied").textContent = "Copied.";
    } catch {
      // Browsers only offer the clipboard on secure pages.
      $("prompt").focus();
      $("prompt").select();
      $("copied").textContent = "The message is selected. Copy it from there.";
    }
  };

  function confirmed(count) {
    $("askTitle").textContent = `Import ${facts(count)} into Zorro’s memory?`;
    return new Promise((done) => {
      $("ask").returnValue = "";
      $("ask").onclose = () => done($("ask").returnValue === "ok");
      $("ask").showModal();
      $("no").focus();
    });
  }
  $("askForm").onsubmit = (event) => {
    event.preventDefault();
    $("ask").close("ok");
  };
  $("no").onclick = () => $("ask").close("");
  $("stop").onclick = () => {
    stopping = true;
    note("Stopping after this fact…");
  };

  $("import").onclick = async () => {
    const chosen = items.filter((item) => item.chosen);
    if (busy || !chosen.length) return;
    // Set before asking, so nothing in the list can change under the question.
    busy = true;
    stopping = false;
    refresh();
    if (!(await confirmed(chosen.length))) {
      busy = false;
      refresh();
      return;
    }
    importing = true;
    refresh();
    const count = { stored: 0, known: 0, unrecorded: 0, blocked: 0 };
    let failure;
    for (const [index, item] of chosen.entries()) {
      if (stopping) break;
      note(`Importing ${index + 1} of ${chosen.length}…`);
      const text = item.field.value.trim();
      mark(item, "saving");
      try {
        const { status, facts: found } = await call("/knowledge/import", { text, confirm: true });
        mark(item, status, quoted(found));
        item.chosen = false;
        count[status]++;
      } catch (error) {
        if (refused(error)) {
          mark(item, "blocked", error.message);
          count.blocked++;
          continue;
        }
        mark(item, "failed");
        item.chosen = true;
        failure = error;
        break;
      }
    }
    busy = false;
    importing = false;
    const open = chosen.filter((item) => item.chosen).length;
    note(
      sentences([
        failure && `${failure.message} The import stopped.`,
        `${facts(count.stored)} imported.`,
        count.known && `${facts(count.known)} already known.`,
        count.unrecorded && `${facts(count.unrecorded)} not recorded.`,
        count.blocked && `${facts(count.blocked)} refused.`,
        open && `${facts(open)} still selected. Import again to go on.`,
      ]),
      Boolean(failure),
    );
    $("done").hidden = !count.stored;
    refresh();
  };
})();
