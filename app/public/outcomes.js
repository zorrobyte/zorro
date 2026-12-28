/**
 * The goals on the desk. `await zorroGoals(root)` puts them in `root`, which may still be a fragment, and rejects when
 * they cannot be loaded. "/desk#goals?goal=<id>" also opens that goal.
 */
(() => {
  const DRAFT = "zorro:draft";
  const SORT = "zorro:goals:sort";
  const CSS = `
.outcomes,.outcome-dialog{--blue:#6ea8fe;--blue-fill:#2563eb}
.outcomes [hidden],.outcome-dialog [hidden]{display:none!important}
.outcomes .bar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px 16px;margin:28px 0 8px}
.outcomes .bar h2:focus{outline:none}
.outcomes .bar label{display:flex;align-items:center;gap:8px;margin:0}
.outcomes .bar select{margin:0}
.outcomes article{margin:10px 0}
.outcomes .line,.outcome-dialog .line{display:flex;align-items:flex-start;gap:12px}
.outcomes .line>:last-child,.outcome-dialog .line>:last-child{flex:1;min-width:0}
.outcomes .tick,.outcome-dialog .tick{appearance:none;flex:none;width:24px;height:24px;margin:0;padding:0;border:2px solid var(--dim,#8b8f98);border-radius:50%;background:none;cursor:pointer;display:grid;place-items:center}
.outcomes .tick:checked,.outcome-dialog .tick:checked{background:var(--blue-fill);border-color:var(--blue-fill)}
.outcomes .tick:checked::after,.outcome-dialog .tick:checked::after{content:"";width:5px;height:10px;margin-top:-3px;border:solid #fff;border-width:0 2px 2px 0;transform:rotate(45deg)}
.outcomes .tick:disabled,.outcome-dialog .tick:disabled{opacity:.5}
.outcomes button.open,.outcome-dialog button.open{all:unset;box-sizing:border-box;cursor:pointer;font:inherit;color:inherit;max-width:100%;overflow-wrap:anywhere}
.outcomes button.open:hover,.outcome-dialog button.open:hover{color:var(--blue)}
.outcomes button.open:focus-visible,.outcome-dialog button.open:focus-visible{outline:2px solid var(--blue);outline-offset:3px;border-radius:4px}
.outcomes ul,.outcome-dialog ul,.outcome-dialog ol{list-style:none;margin:10px 0 0;padding:0}
.outcomes li,.outcome-dialog li{padding:6px 0;overflow-wrap:anywhere}
.outcomes button.finished,.outcome-dialog button.finished{color:var(--dim,#8b8f98);text-decoration:line-through}
.outcomes button.primary,.outcome-dialog button.primary{background:var(--blue-fill);border-color:var(--blue-fill);color:#fff}
.outcomes .problem:not(:empty),.outcome-dialog .problem:not(:empty){color:var(--blue);margin:10px 0}
.outcome-dialog{width:min(720px,calc(100vw - 24px));max-width:none;max-height:calc(100dvh - 24px);padding:0 24px 24px;overflow:auto;border:1px solid var(--line,#2e3036);border-radius:20px;background:var(--paper,#1c1d21);color:var(--fg,#ececf1)}
.outcome-dialog::backdrop{background:#000a}
.outcome-dialog header{position:sticky;top:0;z-index:1;display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:20px 0 12px;background:inherit}
.outcome-dialog header h2:focus{outline:none}
.outcome-dialog header button{margin:0;flex:none}
.outcome-dialog h2{overflow-wrap:anywhere}
.outcome-dialog h3{margin-top:26px}
.outcome-dialog form{margin:10px 0;padding:0;border:0;background:none}
.outcome-dialog .activity li{border-left:2px solid var(--line,#2e3036);padding:4px 0 10px 14px}
.outcome-dialog .activity p{margin:2px 0}
.outcome-dialog .activity small{margin:0}
.outcome-dialog a{color:var(--blue)}
@media(max-width:720px){.outcome-dialog{padding:0 16px 16px}}
`;
  const SORTS = {
    updated: ["Recently updated", (a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)],
    created: ["Newest first", (a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0)],
    title: ["Title", (a, b) => a.title.localeCompare(b.title)],
  };
  const STATUS = { active: "Active", done: "Completed", dropped: "Archived" };
  const LINKS = {
    task: { name: "Task", group: "Tasks", href: () => "/tasks", path: "/tasks/data", list: "tasks" },
    doc: {
      name: "Document",
      group: "Documents",
      href: (id) => "/files#" + encodeURIComponent(id),
      path: "/library",
      list: "items",
    },
    space: {
      name: "Space",
      group: "Spaces",
      href: (id) => "/spaces?id=" + encodeURIComponent(id),
      path: "/spaces/list",
      list: "spaces",
    },
  };
  const EVENTS = {
    created: () => "Goal added",
    note: (text) => text,
    renamed: (text) => "Renamed from “" + text + "”",
    summary: () => "Summary updated",
    completed: () => "Completed",
    archived: () => "Archived",
    reopened: () => "Reopened",
    linked: (text) => "Linked “" + text + "”",
    unlinked: (text) => "Removed the link to “" + text + "”",
  };
  const AUTHORS = { owner: "You", zorro: "Zorro", unknown: "Earlier note" };

  /** Names with a dash and `role` are attributes, all others are properties. */
  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [name, value] of Object.entries(props)) {
      if (value === undefined) continue;
      if (name.includes("-") || name === "role") node.setAttribute(name, value);
      else node[name] = value;
    }
    node.append(...children.flat(Infinity).filter((child) => child !== undefined && child !== null && child !== false));
    return node;
  }
  const date = (at) =>
    el("time", { dateTime: new Date(at).toISOString(), textContent: new Date(at).toLocaleString() });

  async function call(path, body) {
    const response = await fetch(
      path,
      body === undefined
        ? { cache: "no-store" }
        : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
    );
    if (response.ok) return response.json();
    const text = await response.text();
    let message = response.status === 404 ? "This plugin is disabled." : text;
    try {
      message = JSON.parse(text).error;
    } catch {}
    throw Error(String(message || "Request failed.").slice(0, 250));
  }

  /** Puts text in the chat box without sending it. */
  function draft(text) {
    if (typeof window.zorroDraft === "function") return window.zorroDraft(text);
    sessionStorage.setItem(DRAFT, text);
    location.assign("/");
  }
  const setupPrompt = (title) =>
    (title ? "Help me set up this goal: " + title + ". " : "Help me set up a new goal. ") +
    "Ask me one question at a time: what I want to achieve and why, how I will know it is done, the first step, and whether it has parts worth tracking as subgoals. " +
    "Then save it with a short summary. Don’t schedule anything unless I ask.";
  const talkPrompt = (goal) => "Let’s work on my goal “" + goal.title + "” (id " + goal.id + "). ";

  const linkedGoal = () => {
    const [tab, query] = location.hash.slice(1).split("?");
    return tab === "goals" ? new URLSearchParams(query ?? "").get("goal") : null;
  };
  /** Unlike a change of the hash, this does not make the desk load the tab again. */
  const setAddress = (id) =>
    history.replaceState(null, "", "#goals" + (id ? "?goal=" + encodeURIComponent(id) : ""));

  function savedSort() {
    try {
      const name = localStorage.getItem(SORT);
      return Object.hasOwn(SORTS, name) ? name : "updated";
    } catch {
      return "updated";
    }
  }

  function addStyle() {
    if (document.getElementById("outcomes-style")) return;
    document.head.append(el("style", { id: "outcomes-style", textContent: CSS }));
  }

  /**
   * Remembers the controls of one part of the page by a key, so that drawing it again keeps the focus, folded parts
   * and what was typed but not saved.
   */
  function memory() {
    let controls = new Map();
    let before = new Map();
    return {
      add(key, node) {
        const old = before.get(key);
        controls.set(key, { node, initial: node.value });
        if (old && node.tagName === "DETAILS") node.open = old.node.open;
        else if (old && old.node.value !== old.initial) node.value = old.node.value;
        return node;
      },
      /** The saved form starts afresh; its keys start with `saved`. */
      redraw(draw, saved) {
        before = new Map([...controls].filter(([key]) => !saved || !key.startsWith(saved)));
        controls = new Map();
        draw();
        before = new Map();
      },
      focus(key, otherwise) {
        const node = controls.get(key)?.node;
        node?.focus();
        // A control in a folded part does not take the focus.
        if (!node || document.activeElement !== node) otherwise.focus();
      },
    };
  }

  /** Runs what a control does. While it works the control is off, and a problem is told in `status`. */
  async function run(control, status, work) {
    control.disabled = true;
    status.textContent = "";
    try {
      await work();
      return true;
    } catch (error) {
      status.textContent = error.message;
      return false;
    } finally {
      control.disabled = false;
    }
  }

  /** `fields` are [name, label, value, kind], with the kind "area", "required" or nothing. */
  function buildForm({ key, fields, submit, status, save, keep }) {
    const inputs = fields.map(([name, , value = "", kind]) => {
      const input = el(kind === "area" ? "textarea" : "input", { name, value, required: kind === "required" });
      keep?.add(key + ":" + name, input);
      return input;
    });
    const read = () => Object.fromEntries(inputs.map((input) => [input.name, input.value.trim()]));
    const button = el("button", { type: "submit", className: "primary", textContent: submit });
    const labels = fields.map(([, label], index) => el("label", {}, label, inputs[index]));
    const form = el("form", {}, labels, button);
    form.onsubmit = (event) => {
      event.preventDefault();
      return run(button, status, () => save(read()));
    };
    return { form, read };
  }

  let closeOpened;

  window.zorroGoals = async (root) => {
    addStyle();
    closeOpened?.();
    let goals = [];
    let opened;
    const load = async () => {
      ({ goals } = await call("/goals"));
    };
    const byId = (id) => goals.find((goal) => goal.id === id);
    const partsOf = (goal) => goals.filter((other) => other.parent === goal.id);
    /** An active part of a goal that is over stands on its own, so it stays in view. */
    const isMain = (goal) => {
      const parent = goal.parent && byId(goal.parent);
      return !parent || (goal.status === "active" && parent.status !== "active");
    };

    const status = el("div", { className: "problem", role: "status" });
    const listTitle = el("h2", { textContent: "Your goals", tabIndex: -1 });
    const list = el("div");
    const listMemory = memory();

    /** Loads the goals again and draws whatever shows them. */
    const refresh = async (saved) => {
      await load();
      drawList();
      opened?.draw(saved);
    };

    /** Completes or reopens. It is apart from the title, which opens the goal. */
    function tick(goal, keep, key, problem, after) {
      const box = el("input", {
        type: "checkbox",
        className: "tick",
        checked: goal.status === "done",
        "aria-label": (goal.status === "done" ? "Reopen " : "Complete ") + goal.title,
      });
      box.onchange = async () => {
        const next = box.checked ? "done" : "active";
        const done = await run(box, problem, async () => {
          await call("/goals", { id: goal.id, status: next });
          await refresh();
        });
        if (done) after(key);
        else box.checked = goal.status === "done";
      };
      return keep.add(key, box);
    }
    const opener = (goal, keep, key) =>
      keep.add(
        key,
        el("button", {
          type: "button",
          className: "open" + (goal.status === "active" ? "" : " finished"),
          textContent: goal.title,
          "aria-haspopup": "dialog",
          onclick: () => openGoal(goal.id),
        }),
      );
    const partRow = (goal, keep, prefix, problem, after) =>
      el(
        "li",
        { className: "line" },
        goal.status === "dropped"
          ? undefined
          : tick(goal, keep, prefix + "tick:" + goal.id, problem, after),
        el(
          "div",
          {},
          opener(goal, keep, prefix + "open:" + goal.id),
          goal.status === "dropped" && el("small", { textContent: "Archived" }),
        ),
      );
    const afterTick = (key) => listMemory.focus(key, listTitle);

    function card(goal) {
      const parts = partsOf(goal).filter((part) => part.status !== "dropped");
      const finished = parts.filter((part) => part.status === "done").length;
      // An active part of a finished goal has a card of its own.
      const shown = parts.filter((part) => !isMain(part));
      const facts = [
        goal.status !== "active" && STATUS[goal.status],
        goal.completedAt && new Date(goal.completedAt).toLocaleDateString(),
        goal.parent && byId(goal.parent) && "Part of " + byId(goal.parent).title,
        parts.length && finished + " of " + parts.length + " subgoals done",
        goal.links.length && goal.links.length + (goal.links.length === 1 ? " linked item" : " linked items"),
      ].filter(Boolean);
      const about = goal.summary?.text ?? goal.why;
      return el(
        "article",
        { className: "line" },
        goal.status !== "dropped" && tick(goal, listMemory, "tick:" + goal.id, status, afterTick),
        el(
          "div",
          {},
          el("h2", {}, opener(goal, listMemory, "open:" + goal.id)),
          facts.length > 0 && el("small", { textContent: facts.join(" · ") }),
          about && el("p", { textContent: about }),
          goal.status === "active" && goal.next && el("p", { textContent: "Next · " + goal.next }),
          shown.length > 0 &&
            el(
              "ul",
              { "aria-label": "Subgoals of " + goal.title },
              shown.map((part) => partRow(part, listMemory, "", status, afterTick)),
            ),
        ),
      );
    }

    /** Completed goals by month, the latest first. Nobody knows when the oldest ones were completed. */
    function months(completed) {
      const groups = new Map();
      for (const goal of completed.toSorted((a, b) => (b.completedAt ?? 0) - (a.completedAt ?? 0))) {
        const name = goal.completedAt
          ? new Date(goal.completedAt).toLocaleDateString(undefined, { month: "long", year: "numeric" })
          : "Earlier";
        groups.set(name, [...(groups.get(name) ?? []), goal]);
      }
      return groups;
    }
    const fold = (key, title, content) =>
      listMemory.add(key, el("details", {}, el("summary", { textContent: title }), content));

    const sort = el(
      "select",
      {},
      Object.entries(SORTS).map(([value, [label]]) => el("option", { value, textContent: label })),
    );
    sort.value = savedSort();
    sort.onchange = () => {
      try {
        localStorage.setItem(SORT, sort.value);
      } catch {}
      drawList();
    };

    function drawList() {
      listMemory.redraw(() => {
        const main = goals.filter(isMain).sort(SORTS[sort.value][1]);
        const having = (wanted) => main.filter((goal) => goal.status === wanted);
        const active = having("active");
        const completed = having("done");
        const archived = having("dropped");
        list.replaceChildren(
          ...(active.length
            ? active.map(card)
            : [el("p", { textContent: goals.length ? "No active goals." : "No goals yet." })]),
          ...(completed.length ? [el("h2", { textContent: "Completed" })] : []),
          ...[...months(completed)].map(([month, group]) =>
            fold("month:" + month, month + " · " + group.length, group.map(card)),
          ),
          ...(archived.length ? [fold("archived", "Archived · " + archived.length, archived.map(card))] : []),
        );
      });
    }

    function openGoal(id) {
      closeOpened?.();
      const keep = memory();
      const problem = el("div", { className: "problem", role: "status" });
      const title = el("h2", { id: "outcome-title", tabIndex: -1 });
      const body = el("div");
      const dialog = el("dialog", { className: "outcome-dialog", "aria-labelledby": "outcome-title" });
      /** What can be linked, by kind. A plugin that is off offers nothing. */
      let choices = {};
      const picker = el("select");

      const after = (key) => keep.focus(key, title);
      /** Changes this goal. `key` is the control that has the focus afterwards, `saved` the form that was sent. */
      const change = async (values, key, saved, path = "/goals") => {
        await call(path, { id, ...values });
        await refresh(saved);
        after(key);
      };
      const button = (key, label, work, className = "") => {
        const node = el("button", { type: "button", className, textContent: label });
        node.onclick = () => run(node, problem, work);
        return keep.add(key, node);
      };
      const form = (key, submit, fields, save) =>
        buildForm({ key, submit, fields, status: problem, keep, save }).form;

      function fillPicker() {
        const { links = [] } = byId(id) ?? {};
        const isLinked = (kind, ref) => links.some((link) => link.kind === kind && link.ref === ref);
        const groups = Object.entries(LINKS).flatMap(([kind, { group }]) => {
          const free = (choices[kind] ?? []).filter((item) => !isLinked(kind, item.id));
          return free.length
            ? [
                el(
                  "optgroup",
                  { label: group },
                  free.map((item) =>
                    el("option", { value: kind + ":" + item.id, textContent: item.title || item.id }),
                  ),
                ),
              ]
            : [];
        });
        const hint = groups.length ? "Choose…" : "Nothing to link";
        picker.replaceChildren(el("option", { value: "", textContent: hint }), ...groups);
        picker.value = "";
        picker.disabled = !groups.length;
      }
      const link = async () => {
        const at = picker.value.indexOf(":");
        if (at < 0) return;
        const kind = picker.value.slice(0, at);
        const ref = picker.value.slice(at + 1);
        const item = choices[kind].find((other) => other.id === ref);
        await change({ kind, ref, title: item.title || ref }, "link", undefined, "/goals/link");
      };
      const linkRow = ({ kind, ref, title: saved }) => {
        const { name, href } = LINKS[kind];
        const label = choices[kind]?.find((item) => item.id === ref)?.title || saved;
        const remove = button("unlink:" + kind + ":" + ref, "Remove link", () =>
          change({ kind, ref }, "link", undefined, "/goals/unlink"),
        );
        remove.setAttribute("aria-label", "Remove link to " + label);
        return el(
          "li",
          {},
          el("small", { textContent: name }),
          el("a", { href: href(ref), textContent: label }),
          " ",
          remove,
        );
      };
      const event = (update) =>
        el(
          "li",
          {},
          el("p", { textContent: EVENTS[update.kind]?.(update.text) ?? update.text }),
          el("small", {}, AUTHORS[update.by] ?? update.by, update.at && " · ", update.at && date(update.at)),
        );

      const summaryPart = (goal) => [
        el("h3", { textContent: "Summary" }),
        goal.summary
          ? el("p", { textContent: goal.summary.text })
          : el("p", { textContent: "No summary yet." }),
        goal.summary && el("small", {}, AUTHORS[goal.summary.by], " · ", date(goal.summary.at)),
        keep.add(
          "edit-summary",
          el(
            "details",
            {},
            el("summary", { textContent: goal.summary ? "Edit summary" : "Write a summary" }),
            form(
              "summary",
              "Save summary",
              [["summary", "Where this goal stands", goal.summary?.text, "area"]],
              (values) => change(values, undefined, "summary:"),
            ),
          ),
        ),
        goal.summaries.length > 0 &&
          keep.add(
            "summaries",
            el(
              "details",
              {},
              el("summary", { textContent: "Earlier summaries · " + goal.summaries.length }),
              goal.summaries
                .toReversed()
                .map((old) => [
                  el("small", {}, AUTHORS[old.by], " · ", date(old.at)),
                  el("p", { textContent: old.text }),
                ]),
            ),
          ),
      ];
      const partsPart = (goal, parts) => [
        el("h3", { textContent: "Subgoals" }),
        parts.length > 0 && el("ul", {}, parts.map((part) => partRow(part, keep, "part:", problem, after))),
        form("part", "Add subgoal", [["title", "New subgoal", "", "required"]], async (values) => {
          await call("/goals", { ...values, parent: goal.id, create: true });
          await refresh("part:title");
          after("part:title");
        }),
      ];
      const linksPart = (goal) => [
        el("h3", { textContent: "Linked items" }),
        goal.links.length > 0 && el("ul", {}, goal.links.map(linkRow)),
        el("label", {}, "Link a task, document or space", picker),
        button("link", "Add link", link),
      ];
      const activityPart = (goal) => [
        el("h3", { textContent: "Activity" }),
        form("note", "Add note", [["note", "What happened?", "", "area"]], (values) => {
          if (!values.note) throw Error("Write a note first.");
          return change(values, "note:note", "note:");
        }),
        el("ol", { className: "activity" }, goal.updates.toReversed().map(event)),
      ];
      const detailsPart = (goal, parts) => {
        const mains = goals.filter(
          (other) =>
            other.id !== goal.id && !other.parent && (other.status === "active" || other.id === goal.parent),
        );
        const parent = el(
          "select",
          {},
          el("option", { value: "", textContent: "None" }),
          mains.map((other) => el("option", { value: other.id, textContent: other.title })),
        );
        parent.value = goal.parent ?? "";
        keep.add("details:parent", parent);
        const edit = form(
          "details",
          "Save details",
          [
            ["title", "Title", goal.title, "required"],
            ["why", "Why it matters", goal.why],
            ["next", "Next step", goal.next],
          ],
          (values) =>
            change(
              parts.length ? values : { ...values, parent: parent.value || null },
              undefined,
              "details:",
            ),
        );
        // Subgoals have no subgoals, so a goal that has some stays a main goal.
        if (!parts.length) edit.prepend(el("label", {}, "Part of", parent));
        return keep.add(
          "edit-details",
          el("details", {}, el("summary", { textContent: "Edit details" }), edit),
        );
      };

      function draw(saved) {
        const goal = byId(id);
        if (!goal) return dialog.close();
        const parts = partsOf(goal);
        const parent = goal.parent && byId(goal.parent);
        keep.redraw(() => {
          title.textContent = goal.title;
          fillPicker();
          body.replaceChildren(
            ...[
              el(
                "small",
                {},
                STATUS[goal.status],
                goal.completedAt && " · ",
                goal.completedAt && date(goal.completedAt),
              ),
              parent && el("p", {}, "Part of ", opener(parent, keep, "parent")),
              goal.why && el("p", { textContent: goal.why }),
              goal.next && el("p", { textContent: "Next · " + goal.next }),
              button("talk", "Work on this in chat", () => draft(talkPrompt(goal)), "primary"),
              ...["active", "done", "dropped"]
                .filter((next) => next !== goal.status)
                .map((next) =>
                  button(
                    "status:" + next,
                    { active: "Reopen", done: "Complete", dropped: "Archive" }[next],
                    () => change({ status: next }),
                  ),
                ),
              detailsPart(goal, parts),
              ...summaryPart(goal),
              ...(goal.parent ? [] : partsPart(goal, parts)),
              ...linksPart(goal),
              ...activityPart(goal),
            ].filter(Boolean),
          );
        }, saved);
      }

      const follow = () => {
        if (linkedGoal() !== id) dialog.close();
      };
      /** `leave` when the owner closed it, and not when something else takes its place. */
      const finish = (leave) => {
        if (opened?.draw !== draw) return;
        opened = undefined;
        closeOpened = undefined;
        removeEventListener("hashchange", follow);
        dialog.remove();
        if (!leave || linkedGoal() !== id) return;
        setAddress();
        listMemory.focus("open:" + id, listTitle);
      };
      const close = el("button", { type: "button", textContent: "Close", onclick: () => dialog.close() });
      dialog.append(el("header", {}, title, close), problem, body);
      dialog.addEventListener("close", () => finish(true));
      addEventListener("hashchange", follow);
      opened = { draw };
      closeOpened = () => {
        // The event comes later, and by then another goal can be open.
        finish(false);
        dialog.close();
      };
      document.body.append(dialog);
      draw();
      setAddress(id);
      dialog.showModal();
      title.focus();

      const offers = Object.entries(LINKS).map(async ([kind, { path, list: name }]) => {
        const items = await call(path).then(
          (answer) => answer[name] ?? [],
          () => [],
        );
        choices = { ...choices, [kind]: items };
      });
      Promise.all(offers).then(() => {
        // Only the picker: drawing everything would move the cursor of someone who is already typing.
        if (opened?.draw === draw) fillPicker();
      });
    }

    await load();
    drawList();

    /** The form is not drawn again with the list, so a half-typed goal stays. */
    const newGoal = el("div");
    const drawNew = () => {
      const { form, read } = buildForm({
        key: "new",
        submit: "Save",
        fields: [
          ["title", "Title", "", "required"],
          ["why", "Why it matters"],
          ["next", "Next step"],
        ],
        status,
        save: async (values) => {
          const { goal } = await call("/goals", { ...values, create: true });
          drawNew();
          await refresh();
          listMemory.focus("open:" + goal.id, listTitle);
        },
      });
      form.prepend(el("h2", { textContent: "New goal" }));
      form.append(
        el("button", {
          type: "button",
          textContent: "Set up in chat",
          onclick: () => draft(setupPrompt(read().title)),
        }),
      );
      newGoal.replaceChildren(form);
    };
    drawNew();
    root.append(
      el(
        "div",
        { className: "outcomes" },
        newGoal,
        status,
        el("div", { className: "bar" }, listTitle, el("label", {}, "Sort by", sort)),
        list,
      ),
    );

    const wanted = linkedGoal();
    if (!wanted) return;
    if (byId(wanted)) openGoal(wanted);
    else status.textContent = "That goal does not exist any more.";
  };
})();
