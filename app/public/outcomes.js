/**
 * The goals on the desk. `await zorroGoals(root, tools)` puts them in `root`, which may still be a fragment, and rejects
 * when they cannot be loaded. Buttons for all goals go in `tools`, or above the goals without it. The desk has the styles
 * for `.tools` and `.menu`, and closes the menus. "/desk#goals?goal=<id>" also opens that goal.
 */
(() => {
  const DRAFT = "zorro:draft";
  const SORT = "zorro:goals:sort";
  const CSS = `
.outcomes,.outcome-dialog{--blue:#6ea8fe;--blue-fill:#2563eb}
.outcomes [hidden],.outcome-dialog [hidden]{display:none!important}
.outcomes .bar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px 16px;margin:20px 0 4px}
.outcomes .bar h2{font-size:15px}
.outcomes .bar h2:focus{outline:none}
.outcomes .bar label{display:flex;align-items:center;gap:8px;margin:0}
.outcomes .bar select{margin:0;min-height:36px;padding:4px 10px;font-size:14px}
.outcomes .part{margin:24px 0 4px;font-size:15px}
.outcomes article{position:relative;margin:0;padding:14px 10px;border:0;border-radius:14px;background:none}
.outcomes article:hover{background:var(--paper,#1c1d21)}
.outcomes article h2{font-size:16px;line-height:1.4}
.outcomes article p{margin:4px 0}
.outcomes article small{margin:2px 0}
.outcomes article h2 .open::after{content:"";position:absolute;inset:0;border-radius:14px}
.outcomes article .tick,.outcomes article ul{position:relative;z-index:1}
.outcomes article ul{width:fit-content;max-width:100%}
.outcomes .menu{margin:-6px -4px 0 0}
.outcomes .about{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:3;overflow:hidden}
.outcomes .dot,.outcome-dialog .dot{display:inline-block;width:8px;height:8px;margin-right:8px;border-radius:50%;background:var(--dim,#8b8f98);vertical-align:1px}
.outcomes .dot.tracked,.outcome-dialog .dot.tracked{background:#4fd08a;box-shadow:0 0 0 3px #4fd08a33}
.outcomes .line>.dot{flex:none;margin:8px 0 0}
.outcomes form{margin:12px 0 24px;padding:18px}
.outcomes form label{margin:14px 0 0;color:var(--fg,#ececf1)}
.outcomes form small{margin:4px 0 0}
.outcomes .line,.outcome-dialog .line{display:flex;align-items:flex-start;gap:12px}
.outcomes .line>.words,.outcome-dialog .line>.words{flex:1;min-width:0}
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
.outcome-dialog{width:min(580px,calc(100vw - 24px));max-width:none;max-height:calc(100dvh - 24px);padding:0 24px 24px;overflow:auto;border:1px solid var(--line,#2e3036);border-radius:20px;background:var(--paper,#1c1d21);color:var(--fg,#ececf1)}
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
  const byUpdate = (a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
  /** `share` tells how much of a goal is done, from 0 to 1. */
  const SORTS = {
    updated: ["Recently updated", byUpdate],
    created: ["Newest first", (a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0)],
    progress: ["Closest to done", (a, b, share) => share(b) - share(a) || byUpdate(a, b)],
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
    muted: () => "Muted",
    unmuted: () => "Unmuted",
    linked: (text) => "Linked “" + text + "”",
    unlinked: (text) => "Removed the link to “" + text + "”",
  };
  const AUTHORS = { owner: "You", zorro: "Zorro", unknown: "Earlier note" };
  const CADENCES = {
    "0 9 * * 1": "Weekly on Monday at 9:00 am",
    "0 9 * * 1-5": "Weekdays at 9:00 am",
    "0 9 * * *": "Daily at 9:00 am",
    custom: "Custom cron schedule",
  };
  const RUN_OUTCOMES = {
    running: "Running",
    retrying: "Waiting to retry",
    done: "Finished",
    submitted: "Action submitted",
    blocked: "Action blocked",
    failed: "Failed",
    uncertain: "Outcome uncertain",
    exhausted: "Retries exhausted",
    stopped: "Stopped",
    cancelled: "Cancelled",
  };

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

  /** `fields` are [name, label, value, kind, hint], with the kind "area", "required" or nothing. */
  function buildForm({ key, fields, submit, status, save, keep }) {
    const hintId = (name) => "outcome-" + key + "-" + name + "-hint";
    const inputs = fields.map(([name, , value = "", kind, hint]) => {
      const input = el(kind === "area" ? "textarea" : "input", {
        name,
        value,
        required: kind === "required",
        "aria-describedby": hint && hintId(name),
      });
      keep?.add(key + ":" + name, input);
      return input;
    });
    const read = () => Object.fromEntries(inputs.map((input) => [input.name, input.value.trim()]));
    const button = el("button", { type: "submit", className: "primary", textContent: submit });
    const labels = fields.map(([name, label, , , hint], index) => [
      el("label", {}, label, inputs[index]),
      hint && el("small", { id: hintId(name), textContent: hint }),
    ]);
    const form = el("form", {}, labels, button);
    form.onsubmit = (event) => {
      event.preventDefault();
      return run(button, status, () => save(read()));
    };
    return { form, read, first: inputs[0] };
  }

  let closeOpened;

  window.zorroGoals = async (root, place) => {
    addStyle();
    closeOpened?.();
    let goals = [];
    let opened;
    const load = async () => {
      ({ goals } = await call("/goals"));
    };
    const byId = (id) => goals.find((goal) => goal.id === id);
    const partsOf = (goal) => goals.filter((other) => other.parent === goal.id);
    /** The parts that count, and how many of them are done. */
    const progressOf = (goal) => {
      const parts = partsOf(goal).filter((part) => part.status !== "dropped");
      return { parts, finished: parts.filter((part) => part.status === "done").length };
    };
    const shareDone = (goal) => {
      const { parts, finished } = progressOf(goal);
      return parts.length ? finished / parts.length : 0;
    };
    const mutedBy = (goal) =>
      goal.muted ? "Muted" : goal.parent && byId(goal.parent)?.muted ? "Muted with its main goal" : "";
    /** Whether Zorro keeps the goal in mind: it does so for active goals that are not muted. */
    const dot = (goal) => {
      const tracked = goal.status === "active" && !mutedBy(goal);
      const label = tracked ? "Tracked by Zorro" : "Not tracked by Zorro";
      return el("span", { className: tracked ? "dot tracked" : "dot", role: "img", "aria-label": label, title: label });
    };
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
      await opened?.draw(saved);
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
          { className: "words" },
          opener(goal, keep, prefix + "open:" + goal.id),
          goal.status === "dropped" && el("small", { textContent: "Archived" }),
        ),
      );
    const afterTick = (key) => listMemory.focus(key, listTitle);

    /** What can be done without opening the goal. Completing it has the checkbox. */
    function overflow(goal) {
      const choice = (label, work) => {
        const node = el("button", { type: "button", textContent: label });
        node.onclick = () => run(node, status, work);
        return node;
      };
      const change = async (path, values) => {
        await call(path, { id: goal.id, ...values });
        await refresh();
        listMemory.focus("open:" + goal.id, listTitle);
      };
      return el(
        "details",
        { className: "menu" },
        el("summary", { textContent: "⋯", "aria-label": "More for " + goal.title }),
        el(
          "div",
          {},
          choice("Work on this in chat", () => draft(talkPrompt(goal))),
          choice(goal.muted ? "Unmute" : "Mute", () => change("/goals/mute", { muted: !goal.muted })),
          goal.status === "dropped"
            ? choice("Reopen", () => change("/goals", { status: "active" }))
            : choice("Archive", () => change("/goals", { status: "dropped" })),
        ),
      );
    }

    function card(goal) {
      const { parts, finished } = progressOf(goal);
      // An active part of a finished goal has a card of its own.
      const shown = parts.filter((part) => !isMain(part));
      const facts = [
        goal.status !== "active" && STATUS[goal.status],
        goal.completedAt && new Date(goal.completedAt).toLocaleDateString(),
        mutedBy(goal),
        goal.parent && byId(goal.parent) && "Part of " + byId(goal.parent).title,
        parts.length && finished + " of " + parts.length + " subgoals done",
        goal.links.length && goal.links.length + (goal.links.length === 1 ? " linked item" : " linked items"),
      ].filter(Boolean);
      const about = goal.summary?.text ?? goal.why;
      return el(
        "article",
        { className: "line" },
        dot(goal),
        goal.status !== "dropped" && tick(goal, listMemory, "tick:" + goal.id, status, afterTick),
        el(
          "div",
          { className: "words" },
          el("h2", {}, opener(goal, listMemory, "open:" + goal.id)),
          facts.length > 0 && el("small", { textContent: facts.join(" · ") }),
          about && el("p", { className: "about", textContent: about }),
          goal.status === "active" && goal.next && el("p", { textContent: "Next · " + goal.next }),
          shown.length > 0 &&
            el(
              "ul",
              { "aria-label": "Subgoals of " + goal.title },
              shown.map((part) => partRow(part, listMemory, "", status, afterTick)),
            ),
        ),
        overflow(goal),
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
    const sorting = el("label", {}, "Sort by", sort);

    const tools = place ?? el("div", { className: "tools" });
    /** Not drawn again with the list, so a half-typed goal stays. */
    const newGoal = el("div", { id: "outcome-new" });
    let adding = false;
    let firstField;
    const add = el("button", {
      type: "button",
      className: "main",
      textContent: "New goal",
      "aria-controls": "outcome-new",
      onclick: () => {
        adding = !adding;
        showNew();
        if (adding) firstField.focus();
      },
    });
    const cancel = el("button", {
      type: "button",
      textContent: "Cancel",
      onclick: () => {
        adding = false;
        drawNew();
        add.focus();
      },
    });
    /** Without any goal the form is what there is to do, so it needs no button that opens it. */
    function showNew() {
      newGoal.hidden = !adding && goals.length > 0;
      cancel.hidden = !goals.length;
      add.setAttribute("aria-expanded", String(adding));
      if (!goals.length) add.remove();
      // Moving it to where it already is would take the focus from it.
      else if (add.parentNode !== tools) tools.append(add);
    }
    function drawNew() {
      const { form, read, first } = buildForm({
        key: "new",
        submit: "Save",
        fields: [
          ["title", "Title", "", "required", "What do you want to achieve? A few words are enough."],
          ["why", "Why it matters", "", undefined, "Optional. What will be different once you are there?"],
          ["next", "Next step", "", undefined, "Optional. The smallest thing that gets you going."],
        ],
        status,
        save: async (values) => {
          const { goal } = await call("/goals", { ...values, create: true });
          adding = false;
          drawNew();
          await refresh();
          listMemory.focus("open:" + goal.id, listTitle);
        },
      });
      firstField = first;
      form.prepend(
        el("h2", { textContent: "New goal" }),
        el("p", { textContent: "Fill it in here, or let Zorro ask you one question at a time in the chat." }),
      );
      form.append(
        el("button", {
          type: "button",
          textContent: "Set up in chat",
          onclick: () => draft(setupPrompt(read().title)),
        }),
        cancel,
      );
      newGoal.replaceChildren(form);
      showNew();
    }

    function drawList() {
      showNew();
      sorting.hidden = goals.length < 2;
      listMemory.redraw(() => {
        const compare = SORTS[sort.value][1];
        const main = goals.filter(isMain).sort((a, b) => compare(a, b, shareDone));
        const having = (wanted) => main.filter((goal) => goal.status === wanted);
        const active = having("active");
        const completed = having("done");
        const archived = having("dropped");
        list.replaceChildren(
          ...(active.length
            ? active.map(card)
            : [el("p", { textContent: goals.length ? "No active goals." : "No goals yet." })]),
          ...(completed.length ? [el("h2", { className: "part", textContent: "Completed" })] : []),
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
      /** What can be linked, by kind. A kind that could not be loaded is missing. */
      let choices = {};
      const picker = el("select");
      /** The line below each linked task, by the task's id. */
      let taskNotes = new Map();
      // These two are filled on their own, and stay when the rest is drawn again.
      const briefings = el("div");
      const execution = el("div");
      const removal = el("div");
      let asked = 0;
      let askedExecution = 0;
      const executionMemory = memory();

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
          const free = (choices[kind] ?? []).filter((item) => !item.goalId && !isLinked(kind, item.id));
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
      /** Only what the task's own history has on record. Nothing until the tasks are loaded. */
      function describeTask(ref) {
        if (!choices.task) return [];
        const task = choices.task.find((item) => item.id === ref);
        if (!task) return ["No longer among your tasks. It finished or was deleted."];
        const run = task.runs?.[0];
        if (!run) return ["No run on record."];
        return ["Last run on record: " + run.outcome + " · ", date(run.endedAt ?? run.startedAt)];
      }

      const saveExecution = async (action, values = {}) => {
        await call("/goals/execution", { id, action, ...values });
        await refresh(action === "save" ? "execution-form" : undefined);
        executionMemory.focus("execution-heading", title);
      };

      function executionEditor(goal, state) {
        const { task } = state;
        const cron = task?.cron ?? state.defaultCron;
        const schedule = Object.hasOwn(CADENCES, cron) ? cron : "custom";
        const cadence = el("select", { name: "cadence" }, Object.entries(CADENCES).map(([value, textContent]) =>
          el("option", { value, textContent }),
        ));
        cadence.value = schedule;
        executionMemory.add("execution-form:cadence", cadence);
        const rule = executionMemory.add("execution-form:cron", el("input", {
          name: "cron",
          value: schedule === "custom" ? cron : "",
          maxLength: 200,
          placeholder: "0 9 * * 1",
          "aria-describedby": "goal-cron-help",
        }));
        const custom = el("div", {},
          el("label", {}, "Cron expression", rule),
          el("small", { id: "goal-cron-help", textContent: "Five fields for minute, hour, day, month and weekday." }),
        );
        const showRule = () => {
          custom.hidden = cadence.value !== "custom";
          rule.required = !custom.hidden;
        };
        cadence.onchange = showRule;
        showRule();
        const instruction = executionMemory.add("execution-form:task", el("textarea", {
          name: "task",
          value: task?.task ?? goal.next ?? "",
          required: true,
          maxLength: 20000,
          placeholder: "Describe the specific work Zorro should do each time.",
        }));
        const submit = el("button", {
          type: "submit",
          className: "primary",
          textContent: task ? "Save execution settings" : "Enable goal execution",
        });
        const editor = el("form", {},
          el("label", {}, "What should Zorro do?", instruction),
          el("label", {}, "Schedule", cadence),
          el("small", { textContent: "Times use " + state.timezone + "." }),
          custom,
          submit,
        );
        editor.onsubmit = (event) => {
          event.preventDefault();
          return run(submit, problem, () => saveExecution("save", {
            task: instruction.value.trim(),
            cron: cadence.value === "custom" ? rule.value.trim() : cadence.value,
          }));
        };
        return executionMemory.add("execution-form:open", el("details", {},
          el("summary", { textContent: task ? "Edit execution settings" : "Schedule goal execution" }),
          editor,
        ));
      }

      async function loadExecution(saved) {
        const turn = ++askedExecution;
        const state = await call("/goals/execution?id=" + encodeURIComponent(id)).catch((error) => ({ error }));
        const goal = byId(id);
        if (turn !== askedExecution || !goal || opened?.draw !== draw) return;
        if (!state.available && !goal.execution && !state.error) {
          execution.replaceChildren();
          return;
        }
        executionMemory.redraw(() => {
          const heading = executionMemory.add("execution-heading", el("h3", {
            textContent: "Goal execution",
            tabIndex: -1,
          }));
          if (state.error || !state.available) {
            execution.replaceChildren(heading, el("p", {
              textContent: state.error ? "Could not load goal execution. " + state.error.message : "Goal execution needs the schedule plugin.",
            }));
            return;
          }
          const { task, runs = [], blocked, suspended } = state;
          const act = (key, label, work, disabled = false) => {
            const control = el("button", { type: "button", textContent: label, disabled });
            control.onclick = () => run(control, problem, work ?? (() => saveExecution(key)));
            return executionMemory.add("execution:" + key, control);
          };
          const paused = suspended || task?.paused || task?.held;
          const status = task && (
            task.busy ? (paused ? "Finishing current run. Future runs are paused." : "Running now.") :
            suspended || task.paused ? "Paused." :
            task.held ? "Waiting for you to resume after a run problem." :
            task.waiting ? "Run requested." :
            task.retryAt ? "Waiting to retry." :
            "Scheduled."
          );
          const next = task && !paused && !blocked && !task.busy && !task.waiting &&
            (task.retryAt || task.nextAt);
          const items = runs.map((entry) => el("li", {},
            el("strong", { textContent: RUN_OUTCOMES[entry.outcome] ?? entry.outcome }),
            " · ", date(entry.endedAt ?? entry.startedAt),
            entry.failedCalls > 0 && el("small", { textContent: " · " + entry.failedCalls + (entry.failedCalls === 1 ? " failed step" : " failed steps") }),
            (entry.reply || entry.error) && el("p", { textContent: entry.error || entry.reply }),
            ...(entry.requests ?? [])
              .map(({ href, id: requestId }) => {
                const targets = { "/desk#actions": "/", "/connections": "#request-", "/machines": "#run-", "/workspace": "", "/computer": "" };
                if (!Object.hasOwn(targets, href)) return false;
                const url = requestId && targets[href] ? href + targets[href] + encodeURIComponent(requestId) : href;
                return el("p", {}, el("a", { href: url, textContent: "View action request" }));
              }),
          ));
          execution.replaceChildren(...[
            heading,
            !task && !blocked && el("p", { textContent: "Choose a concrete step for Zorro to take on a schedule. Normal action approvals apply." }),
            !task && goal.execution && el("p", { textContent: "The prior execution task was deleted." }),
            blocked && el("p", { textContent: blocked }),
            status && el("p", { textContent: status, role: "status" }),
            next && el("p", {}, task.retryAt ? "Retry · " : "Next run · ", el("time", {
              dateTime: new Date(next).toISOString(),
              textContent: new Date(next).toLocaleString(undefined, { timeZone: state.timezone, timeZoneName: "short" }),
            })),
            !blocked && executionEditor(goal, state),
            task && !blocked && (paused ? act("resume", "Resume execution") : act("pause", "Pause execution")),
            task && !blocked && !paused && act("run", "Run now", undefined, task.busy || task.waiting),
            task && el("p", {}, el("a", { href: "/tasks", textContent: "Manage runs in Tasks" })),
            (task || items.length > 0) && executionMemory.add("execution-history", el("details", {},
              el("summary", { textContent: "Recent execution runs" }),
              act("refresh", "Refresh runs", async () => {
                await loadExecution();
                executionMemory.focus("execution:refresh", title);
              }),
              items.length ? el("ol", { className: "activity" }, items) : el("p", { textContent: "No execution runs yet." }),
            )),
          ].filter(Boolean));
        }, saved);
      }
      const linkRow = ({ kind, ref, title: saved, owned }) => {
        const { name, href } = LINKS[kind];
        const label = choices[kind]?.find((item) => item.id === ref)?.title || saved;
        const remove = button("unlink:" + kind + ":" + ref, "Remove link", () =>
          change({ kind, ref }, "link", undefined, "/goals/unlink"),
        );
        remove.setAttribute("aria-label", "Remove link to " + label);
        let own;
        let note;
        if (kind === "task") {
          const key = "own:" + ref;
          own = button(key, owned ? "Keep when goal is deleted" : "Delete with this goal", () =>
            change({ kind, ref, owned: !owned }, key, undefined, "/goals/link"),
          );
          note = el("small", {}, describeTask(ref));
          taskNotes.set(ref, note);
        }
        return el(
          "li",
          {},
          el("small", { textContent: owned ? "This goal’s own task, deleted with it" : name }),
          el("a", { href: href(ref), textContent: label }),
          " ",
          remove,
          own,
          note,
        );
      };
      /** Keys that start with `entry:<id>:` are forgotten once the note is saved, so its form folds again. */
      const noteEditor = ({ id: note, text }) =>
        keep.add(
          "entry:" + note + ":fold",
          el(
            "details",
            {},
            el("summary", { textContent: "Edit note" }),
            form("entry:" + note + ":form", "Save note", [["text", "Note text", text, "area"]], (values) =>
              change({ note, ...values }, undefined, "entry:" + note + ":", "/goals/note"),
            ),
            button("entry:" + note + ":delete", "Delete note", () =>
              change({ note }, undefined, "entry:" + note + ":", "/goals/note/delete"),
            ),
          ),
        );
      const event = (update) =>
        el(
          "li",
          {},
          el("p", { textContent: EVENTS[update.kind]?.(update.text) ?? update.text }),
          el(
            "small",
            {},
            AUTHORS[update.by] ?? update.by,
            update.at && [" · ", date(update.at)],
            update.editedAt && [" · Edited ", date(update.editedAt)],
          ),
          update.kind === "note" && noteEditor(update),
        );

      const briefing = ({ at, text, sources = [] }) => [
        el("small", {}, date(at)),
        el("p", { textContent: text }),
        sources
          .filter(({ url }) => url?.startsWith("https://"))
          .map(({ url }) => el("p", {}, el("a", { href: url, textContent: url, rel: "noreferrer" }))),
      ];
      /** `/intelligence` leaves out a briefing once its goal has changed, so one that is stale does not show. */
      async function loadBriefings() {
        const turn = ++asked;
        const { items = [], workflows = [], error } = await call("/intelligence").catch((error) => ({ error }));
        const goal = byId(id);
        if (turn !== asked || !goal) return;
        const current = items.find((item) => item.kind === "briefing" && item.title === goal.title);
        const studied = workflows.find(({ name }) => name === "study")?.lastRunAt;
        const earlier = current?.previous ?? [];
        const parts = [
          el("h3", { textContent: "Briefings" }),
          error && el("p", { textContent: "Briefings could not be loaded. " + error.message }),
          !error && !current && el("p", { textContent: "No briefing on the goal as it is now." }),
          current && briefing(current),
          earlier.length > 0 &&
            el(
              "details",
              {},
              el("summary", { textContent: "Earlier briefings · " + earlier.length }),
              earlier.map(briefing),
            ),
          studied && el("small", {}, "Last goal study on record · ", date(studied)),
        ];
        briefings.replaceChildren(el("div", {}, parts));
      }

      const names = (title, items) =>
        items.length > 0 && [
          el("p", { textContent: title }),
          el(
            "ul",
            {},
            items.map((item) => el("li", { textContent: item.title })),
          ),
        ];
      async function confirmDeletion() {
        const plan = await call("/goals/delete/preview", { id });
        const [goal, ...subgoals] = plan.goals;
        const heading = el("h3", { textContent: "Delete “" + goal.title + "” for good?", tabIndex: -1 });
        const erase = button("erase", "Delete for good", async () => {
          try {
            await call("/goals/delete", { id, confirm: plan.token });
          } catch (error) {
            // What was shown may no longer be right, so it has to be looked at again.
            removal.replaceChildren();
            throw error;
          }
          await refresh();
          status.textContent = "Deleted “" + goal.title + "”.";
        });
        const cancel = button("cancel-delete", "Cancel", () => {
          removal.replaceChildren();
          after("delete");
        });
        const parts = [
          heading,
          el("p", { textContent: "Its history and briefings will no longer be shown. This cannot be undone." }),
          names("Subgoals that are deleted too", subgoals),
          names("Tasks that are deleted too", plan.jobs),
          names("Kept, only the links go", plan.kept),
          names("Its own tasks that are gone already", plan.gone),
          names("Tasks preventing deletion", plan.blocked),
          !plan.blocked.length && erase,
          cancel,
        ];
        removal.replaceChildren(el("div", {}, parts));
        heading.focus();
      }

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
        goal.links.length > 0 &&
          el("ul", {}, goal.links.filter(({ kind, ref }) => kind !== "task" || ref !== goal.execution?.id).map(linkRow)),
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
        removal.replaceChildren();
        loadBriefings();
        keep.redraw(() => {
          title.textContent = goal.title;
          taskNotes = new Map();
          fillPicker();
          body.replaceChildren(
            ...[
              el(
                "small",
                {},
                dot(goal),
                STATUS[goal.status],
                goal.completedAt && " · ",
                goal.completedAt && date(goal.completedAt),
                mutedBy(goal) && " · " + mutedBy(goal),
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
              button("mute", goal.muted ? "Unmute" : "Mute", () =>
                change({ muted: !goal.muted }, "mute", undefined, "/goals/mute"),
              ),
              execution,
              detailsPart(goal, parts),
              ...summaryPart(goal),
              ...(goal.parent ? [] : partsPart(goal, parts)),
              ...linksPart(goal),
              briefings,
              ...activityPart(goal),
              button("delete", "Delete goal…", confirmDeletion),
              removal,
            ].filter(Boolean),
          );
        }, saved);
        return loadExecution(saved);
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
          () => undefined,
        );
        choices = { ...choices, [kind]: items };
      });
      Promise.all(offers).then(() => {
        // Only these: drawing everything would move the cursor of someone who is already typing.
        if (opened?.draw !== draw) return;
        fillPicker();
        for (const [ref, note] of taskNotes) note.replaceChildren(...describeTask(ref));
      });
    }

    await load();
    drawNew();
    drawList();
    root.append(
      el(
        "div",
        { className: "outcomes" },
        !place && tools,
        newGoal,
        status,
        el("div", { className: "bar" }, listTitle, sorting),
        list,
      ),
    );

    const wanted = linkedGoal();
    if (!wanted) return;
    if (byId(wanted)) openGoal(wanted);
    else status.textContent = "That goal does not exist any more.";
  };
})();
