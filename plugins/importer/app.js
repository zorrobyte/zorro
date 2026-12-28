/** The page at /import-memory. The pasted text lives in this page only; a reload drops it. */
(() => {
  const $ = (id) => document.getElementById(id);
  const el = (tag, props, ...kids) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...kids);
    return node;
  };

  /** Checks running at once. Each one is a search in Hindsight. */
  const CHECKS = 4;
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
    unrecorded: "Nothing new was recorded. Zorro may know it already, or a fuller sentence may help.",
    failed: "Not confirmed. Importing it again is safe.",
  };
  const CHOOSABLE = new Set(["new", "similar", "repeat", "unrecorded", "failed"]);
  const BAD = new Set(["secret", "private", "long", "blocked", "failed"]);

  let items = [];
  /** Counts previews, so answers for an earlier one are dropped. */
  let round = 0;
  let busy = false;
  let stopping = false;
  let online = false;

  const note = (text, bad) => {
    $("note").textContent = text;
    $("note").className = bad ? "bad" : "";
  };
  const facts = (count) => `${count} ${count === 1 ? "fact" : "facts"}`;
  /** The server refused this statement itself, so others can still go through. */
  const refused = (error) => [400, 413, 422].includes(error.status);

  async function call(path, body) {
    let response;
    try {
      response = await fetch(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch {
      throw new Error("Couldn’t reach Zorro.");
    }
    const data = await response.json().catch(() => ({}));
    if (response.ok) return data;
    const fallback =
      response.status === 404
        ? "Long-term memory is switched off, so nothing can be imported."
        : response.status === 401
          ? "You are signed out. Sign in again in another tab."
          : "Something went wrong.";
    throw Object.assign(new Error(data.error || fallback), { status: response.status });
  }

  function refresh() {
    const chosen = items.filter((item) => item.chosen).length;
    const checking = items.some((item) => item.status === "checking");
    $("import").textContent = chosen ? `Import ${facts(chosen)}` : "Import";
    $("import").disabled = busy || checking || !online || !chosen;
    $("stop").hidden = !busy;
    for (const id of ["all", "none", "preview", "retry"]) $(id).disabled = busy;
    for (const item of items) {
      item.box.checked = item.chosen;
      item.box.disabled = busy || !CHOOSABLE.has(item.status);
      item.field.disabled = busy || item.status === "stored";
    }
  }

  function mark(item, status, detail = "") {
    item.status = status;
    if (!CHOOSABLE.has(status)) item.chosen = false;
    item.about.textContent = [LABELS[status], detail].filter(Boolean).join(" ");
    item.about.className = status === "stored" ? "good" : BAD.has(status) ? "bad" : "";
  }

  const quoted = (found) => found.map((fact) => `“${fact.text}”`).join(" ");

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
    node.append(item.about);
    return { item, node };
  }

  $("pasteForm").onsubmit = async (event) => {
    event.preventDefault();
    if (busy) return;
    const mine = ++round;
    note("Reading…");
    let result;
    try {
      result = await call("/import-memory/preview", { text: $("pasted").value });
    } catch (error) {
      if (mine === round) note(error.message, true);
      return;
    }
    if (mine !== round) return;
    const rows = result.items.map(row);
    items = rows.map(({ item }) => item);
    $("items").replaceChildren(...rows.map(({ node }) => node));
    $("about").textContent = [
      `Found ${facts(items.length)}. Edit the wording or untick what Zorro should not keep.`,
      result.skipped && `${result.skipped} other ${result.skipped === 1 ? "line was" : "lines were"} not read as facts.`,
      result.left && `${facts(result.left)} more did not fit. Paste only the end of the list after this round.`,
    ]
      .filter(Boolean)
      .join(" ");
    $("review").hidden = false;
    $("done").hidden = true;
    note("");
    $("reviewTitle").focus();
    await checkAll();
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
    $("stop").hidden = true;
    if (!(await confirmed(chosen.length))) {
      busy = false;
      refresh();
      return;
    }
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
    const open = chosen.filter((item) => item.chosen).length;
    note(
      [
        failure && `${failure.message} The import stopped.`,
        `${facts(count.stored)} imported.`,
        count.known && `${facts(count.known)} already known.`,
        count.unrecorded && `${facts(count.unrecorded)} not recorded.`,
        count.blocked && `${facts(count.blocked)} refused.`,
        open && `${facts(open)} still selected. Import again to go on.`,
      ]
        .filter(Boolean)
        .join(" "),
      Boolean(failure),
    );
    $("done").hidden = !count.stored;
    refresh();
  };
})();
