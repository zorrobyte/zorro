/**
 * Zorro's side panel: what it did, what is scheduled, what was approved, who it is, and the inbox.
 *
 * `window.zorroPanel(tab)` opens it at "activity", "schedule", "approvals", "identity" or "inbox"; without a tab it opens
 * where it was left. The panel reads, with one exception: the inbox can check a draft and ask for it to be sent, each
 * only when the owner presses a button. Decisions, approvals included, happen on their own pages or in the chat. All
 * text from the server is shown as text, never as markup.
 */
(() => {
  "use strict";
  const TAB_KEY = "zorro:panel";
  const DRAFT_KEY = "zorro:draft";
  const ACTIVITY_PAGE = 50;
  const ACTIVITY_MOST = 500;
  const WORDS = {
    done: "Done", succeeded: "Done", failed: "Failed", stopped: "Stopped", cancelled: "Cancelled", running: "Running",
    retrying: "Retrying", unfinished: "No result", proposed: "Awaiting review", pending: "Awaiting review",
    approved: "Approved", uncertain: "Unconfirmed", denied: "Declined", expired: "Expired", blocked: "Refused by your rules",
    waiting: "Waiting", scheduled: "Scheduled", paused: "Paused",
    draft: "Draft", accepted: "Approved", sent: "Sent", withdrawn: "Withdrawn", unknown: "Not known",
  };
  const FIELDS = { to: "To", subject: "Subject", body: "Message", calendar: "Calendar", list: "List", title: "Title",
    start: "Starts", end: "Ends", due: "Due", notes: "Notes", url: "Address", app: "App" };
  const word = (status) => (Object.hasOwn(WORDS, status) ? WORDS[status] : String(status ?? ""));

  // ---- Elements, times and requests ----

  /** `key` names a control, so that it keeps the focus when its view is drawn again. */
  function el(tag, props = {}, ...kids) {
    const node = document.createElement(tag);
    for (const [name, value] of Object.entries(props)) {
      if (value === undefined) continue;
      if (name === "key") node.dataset.key = value;
      else if (name === "scroll") node.dataset.scroll = value;
      else if (name === "role" || name.startsWith("aria-")) node.setAttribute(name, String(value));
      else node[name] = value;
    }
    node.append(...kids.flat(Infinity).filter((kid) => kid !== undefined && kid !== null && kid !== false && kid !== ""));
    return node;
  }
  const button = (key, text, onclick, props = {}) => el("button", { type: "button", key, onclick, ...props }, text);
  /** Only addresses on this server become links. */
  const link = (href, text) => (/^\/(?![/\\])/.test(href ?? "") ? el("a", { href }, text) : undefined);
  const tag = (status) => (status ? el("span", { className: `agent-tag ${status}` }, word(status)) : undefined);
  const dim = (...kids) => el("p", { className: "agent-dim" }, ...kids);
  const pre = (text) => (text ? el("p", { className: "agent-pre" }, String(text)) : undefined);
  const facts = (rows) => {
    const shown = rows.filter(([, value]) => value !== undefined && value !== null && value !== "");
    return shown.length
      ? el("dl", {}, shown.map(([name, value]) => [el("dt", {}, name), el("dd", {}, String(value))]))
      : undefined;
  };

  const format = (at, options, timeZone) => {
    try {
      return new Intl.DateTimeFormat([], { ...options, timeZone }).format(at);
    } catch {
      return "";
    }
  };
  const when = (at, zone) => (at === undefined || at === null ? "" : format(at, { dateStyle: "medium", timeStyle: "short" }, zone));
  const clock = (at, zone) => format(at, { timeStyle: "short" }, zone);
  const dayKey = (at, zone) => format(at, { year: "numeric", month: "2-digit", day: "2-digit" }, zone);
  function dayName(at, zone) {
    const day = dayKey(at, zone), now = Date.now();
    if (day === dayKey(now, zone)) return "Today";
    if (day === dayKey(now - 864e5, zone)) return "Yesterday";
    return format(at, { weekday: "long", month: "long", day: "numeric", year: "numeric" }, zone);
  }

  const problem = (message, status) => Object.assign(new Error(message), { status });
  /** With a `body` it is a POST, which only the inbox uses. */
  async function api(path, body) {
    let response;
    try {
      response = await fetch(path, { cache: "no-store", ...(body && {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      }) });
    } catch {
      throw problem("Couldn’t reach Zorro. Check the connection and try again.");
    }
    const answer = await response.json().catch(() => undefined);
    if (response.ok && answer && typeof answer === "object") return answer;
    if (response.status === 401) throw problem("You are signed out. Reload the page to sign in again.", 401);
    if (response.status === 404) throw problem("This part of Zorro is turned off.", 404);
    const reason = typeof answer?.error === "string" ? answer.error.slice(0, 300) : "";
    throw problem(reason || "Zorro sent an answer that could not be read. Try again.", response.status);
  }
  /** Undefined when the plugin behind the path is off. */
  const optional = (path) => api(path).catch((error) => {
    if (error.status !== 404) throw error;
    return undefined;
  });

  /** Something loaded from the server. What was loaded stays while it is read again, and when that fails. */
  function resource(load, changed) {
    let latest = 0;
    const self = {
      data: undefined, error: undefined, loading: false,
      async run() {
        const mine = ++latest;
        self.loading = true;
        self.error = undefined;
        changed();
        let data, error;
        try {
          data = await load();
        } catch (caught) {
          error = caught;
        }
        if (mine !== latest) return;
        if (error) self.error = error;
        else self.data = data;
        self.loading = false;
        changed();
      },
    };
    return self;
  }
  /** What to say above the data, or in its place. `off` replaces the message when nothing serves it. */
  function status(source, key, off) {
    if (source.error)
      return [el("div", { className: "agent-note", role: "alert" },
        el("p", {}, source.error.status === 404 && off ? off : source.error.message),
        source.data ? dim("Showing what was loaded before.") : undefined,
        button(`${key}:retry`, "Try again", () => source.run()))];
    return source.loading && !source.data ? [el("p", { className: "agent-dim", role: "status" }, "Loading…")] : [];
  }

  const session = {
    read(key) {
      try {
        return sessionStorage.getItem(key);
      } catch {
        return null;
      }
    },
    write(key, value) {
      try {
        sessionStorage.setItem(key, value);
        return true;
      } catch {
        return false;
      }
    },
  };

  // ---- Runs: anything Zorro did, as steps made only from what was recorded ----

  const isRun = (item) => item.id.startsWith("run:");
  const itemStep = (item) => ({ id: item.id, title: item.what, at: item.at, status: item.outcome, text: item.detail, more: item.result });

  /** One occurrence of a scheduled task. `items` is what the chat recorded, or undefined when that is unknown. */
  function scheduledRun(run, items) {
    const until = run.endedAt ?? (run.outcome === "running" ? Date.now() : undefined);
    const during = (items ?? [])
      .filter((item) => item.chat === "main" && item.id.startsWith("entry:") && until !== undefined && item.at >= run.startedAt && item.at <= until)
      .sort((a, b) => a.at - b.at);
    return {
      key: `run:${run.id}`, at: run.startedAt, status: run.outcome, about: run.title,
      title: run.trigger === "manual" ? "Ran a task you asked for" : "Ran a scheduled task",
      note: !items ? "What the chat recorded during this run could not be loaded."
        : during.length ? "Includes what the chat recorded while this ran." : undefined,
      steps: [
        ...(run.dueAt ? [{ id: "due", title: run.trigger === "manual" ? "Requested" : "Due", at: run.dueAt }] : []),
        { id: "start", title: "Started", at: run.startedAt, text: run.attempts > 1 ? `${run.attempts} attempts` : "" },
        ...during.map(itemStep),
        { id: "end", title: run.endedAt ? "Ended" : "Latest state", at: run.endedAt, status: run.outcome, text: run.reply ?? run.error ?? "" },
      ],
    };
  }
  function computerRun(task, log) {
    const steps = log.filter((entry) => entry.taskId === task.id).sort((a, b) => a.at - b.at);
    return {
      key: `computer:${task.id}`, at: task.at, status: task.status, title: "Worked in the browser", about: task.text,
      note: "Only the most recent browser steps are kept.",
      steps: [
        { id: "start", title: "Started", at: task.at, text: task.text },
        ...steps.map((entry) => ({
          id: entry.id, title: entry.summary, at: entry.at, status: entry.status,
          fields: [["Site", entry.site], ["Address or text", entry.detail], ["Reason", entry.reason], ["Allowed by", entry.allowed], ["Outcome", entry.outcome]],
          links: entry.shot ? [[`/computer/shot?id=${encodeURIComponent(entry.id)}`, "Open the picture"]] : [],
        })),
        { id: "end", title: task.endedAt ? "Ended" : "Latest state", at: task.endedAt, status: task.status, text: task.result ?? "" },
      ],
    };
  }
  const specialistRun = (job) => ({
    key: `specialist:${job.id}`, at: job.at, status: job.status, title: `Used a specialist · ${job.role}`, about: job.task,
    steps: [
      { id: "start", title: "Asked", at: job.at, text: job.task },
      { id: "end", title: job.status === "running" ? "Latest state" : "Result", status: job.status, text: job.result ?? "" },
    ],
  });
  function chatRun(item, action) {
    const outcome = action?.status ?? item.outcome;
    const result = action ? (action.error ?? action.result) : item.result;
    return {
      key: item.id, at: item.at, status: outcome, title: item.what, about: item.detail,
      note: item.chat === "background" ? "Private background work." : undefined,
      steps: [
        { id: "call", title: item.what, at: item.at, text: item.detail },
        ...(action?.events ?? []).map((event, index) => ({ id: `event:${index}`, title: event.what, at: event.at })),
        ...(item.id.startsWith("change:") ? [] : [{
          id: "end", title: "Result", status: outcome, text: result ?? "",
          links: item.actionId ? [["/desk#actions", "Open in Actions"]] : [],
        }]),
      ],
    };
  }

  /** The chat also records that it handed work over. The fuller record of that work replaces that line. */
  function withoutHandovers(items, jobs, label) {
    const left = new Set(items);
    for (const job of jobs) {
      const text = (job.task ?? job.text ?? "").trim().slice(0, 200);
      const near = [...left].filter((item) => item.what === label && item.detail === text && Math.abs(item.at - job.at) < 10 * 60e3)
        .sort((a, b) => Math.abs(a.at - job.at) - Math.abs(b.at - job.at))[0];
      if (near) left.delete(near);
    }
    return [...left];
  }

  // ---- The tabs ----

  const views = {};

  /** Changes what a view shows, then moves the focus to a control in it. */
  function go(name, changes, focus, top) {
    const view = views[name];
    Object.assign(view, changes);
    paint(name);
    if (focus) find(view.section, focus)?.focus({ preventScroll: top !== undefined });
    if (top !== undefined) view.section.scrollTop = top;
  }
  const openRun = (name, key) => go(name, { run: key, step: undefined, from: views[name].section.scrollTop }, "run:back", 0);
  const runButton = (name, entry, time, about) =>
    el("li", {}, button(entry.key, [
      el("span", { className: "agent-top" }, el("strong", {}, entry.title), tag(entry.status)),
      about && el("span", { className: "agent-about" }, about),
      el("small", {}, time),
    ], () => openRun(name, entry.key), { className: "agent-row" }));

  function runView(name, entry, zone) {
    const view = views[name];
    const chosen = entry.steps.find((step) => step.id === view.step) ?? entry.steps[0];
    const text = [pre(chosen.text), chosen.more ? pre(chosen.more) : undefined, facts(chosen.fields ?? [])].filter(Boolean);
    return [
      button("run:back", "← Back", () => go(name, { run: undefined, step: undefined }, entry.key, view.from ?? 0)),
      el("div", { className: "agent-top" }, el("h3", {}, entry.title), tag(entry.status)),
      pre(entry.about),
      dim(when(entry.at, zone)),
      entry.note && dim(entry.note),
      el("ol", { className: "agent-steps", "aria-label": "Steps" }, entry.steps.map((step) =>
        el("li", {}, button(`step:${step.id}`, [
          el("span", { className: "agent-top" }, el("span", {}, step.title), tag(step.status)),
          step.at && el("small", {}, when(step.at, zone)),
        ], () => go(name, { step: step.id }), { className: "agent-row", "aria-current": step === chosen ? "step" : undefined })))),
      el("section", { className: "agent-card", "aria-label": "Step details", "aria-live": "polite" },
        el("h4", {}, chosen.title), text.length ? text : dim("Nothing more was recorded for this step."),
        (chosen.links ?? []).map(([href, title]) => link(href, title))),
    ];
  }
  /** The open run, or undefined once it is no longer listed. */
  function openedRun(name, entries, zone) {
    const entry = entries.find(({ key }) => key === views[name].run);
    return entry && runView(name, entry, zone);
  }
  /** A part that opens, and stays open when the view is drawn again. */
  function fold(name, key, title, ...kids) {
    const { unfolded } = views[name];
    const node = el("details", { open: unfolded.has(key), className: "agent-card" }, el("summary", { key }, title), ...kids);
    node.ontoggle = () => void (node.open ? unfolded.add(key) : unfolded.delete(key));
    return node;
  }
  function define(name, label, load, draw, more = {}) {
    const view = { label, draw, unfolded: new Set(), ...more };
    view.source = resource(() => load(view), () => paint(name));
    views[name] = view;
  }

  // Activity

  async function loadActivity(view) {
    const names = { chat: "chat activity", tasks: "scheduled tasks", computer: "browser work", jobs: "specialists", actions: "approvals" };
    const paths = { chat: `/tasks/activity?limit=${view.limit}`, tasks: "/tasks/data", computer: "/computer/state", jobs: "/specialists", actions: "/actions" };
    const got = {}, errors = {};
    await Promise.all(Object.entries(paths).map(async ([name, path]) => {
      try {
        got[name] = await optional(path);
      } catch (error) {
        errors[name] = error;
      }
    }));
    if (!got.chat && !got.computer && !got.jobs)
      throw errors.chat ?? errors.computer ?? errors.jobs ?? problem("Activity is turned off.", 404);
    const browser = got.computer?.tasks ?? [], jobs = got.jobs?.items ?? [];
    const actions = new Map((got.actions?.actions ?? []).map((action) => [action.id, action]));
    const runs = new Map((got.tasks?.tasks ?? []).flatMap((task) => task.runs ?? []).map((run) => [run.id, run]));
    const all = got.chat?.items ?? [];
    const items = withoutHandovers(withoutHandovers(all, jobs, "Used a specialist"), browser, "browser task");
    const entries = [
      ...items.map((item) => {
        if (!isRun(item)) return chatRun(item, actions.get(item.actionId));
        const id = item.id.slice(4);
        // A reminder that was given once is no longer among the tasks, but its line in the activity remains.
        return scheduledRun(runs.get(id) ?? { id, title: item.detail, startedAt: item.at, outcome: item.outcome, reply: item.result,
          trigger: item.what === "Ran a task you asked for" ? "manual" : "schedule" }, all);
      }),
      ...browser.map((task) => computerRun(task, got.computer.log ?? [])),
      ...jobs.map(specialistRun),
    ].sort((a, b) => b.at - a.at);
    return { entries, zone: got.tasks?.timezone, more: got.chat?.more === true, missing: Object.keys(errors).map((name) => names[name]) };
  }
  define("activity", "Activity", loadActivity, (view) => {
    const { data } = view.source;
    const notes = status(view.source, "activity", "Activity is turned off. It comes from the schedule, computer and specialists plugins.");
    if (!data) return notes;
    const opened = openedRun("activity", data.entries, data.zone);
    if (opened) return [notes, opened];
    const days = Map.groupBy(data.entries, (entry) => dayKey(entry.at, data.zone));
    return [
      notes,
      data.missing.length && el("div", { className: "agent-note", role: "alert" }, el("p", {}, `Could not load: ${data.missing.join(", ")}.`),
        button("activity:partial", "Try again", () => view.source.run())),
      data.entries.length ? undefined : dim("Nothing yet. What Zorro does appears here."),
      [...days.values()].map((entries) => [
        el("h3", {}, dayName(entries[0].at, data.zone)),
        el("ul", {}, entries.map((entry) => runButton("activity", entry, clock(entry.at, data.zone), entry.about))),
      ]),
      data.more && view.limit < ACTIVITY_MOST && button("activity:more", "Show more", () => {
        view.limit = Math.min(ACTIVITY_MOST, view.limit + ACTIVITY_PAGE);
        void view.source.run();
      }, { disabled: view.source.loading }),
    ];
  }, { limit: ACTIVITY_PAGE });

  // Schedule

  async function loadSchedule() {
    const [data, chat] = await Promise.all([api("/tasks/data"), api("/tasks/activity?limit=200").catch(() => undefined)]);
    const tasks = data.tasks ?? [];
    return { tasks, zone: data.timezone, entries: tasks.flatMap((task) => (task.runs ?? []).map((run) => scheduledRun(run, chat?.items))) };
  }
  function taskCard(task, { entries, zone }) {
    const next = task.state === "retrying" && task.retryAt ? `Next try ${when(task.retryAt, zone)}`
      : task.state === "waiting" ? "Due now. Starts when the chat is free."
      : task.paused && task.state === "running" ? "Pauses after this run."
      : task.nextAt ? `${task.paused ? "Next run if resumed" : "Next run"} ${when(task.nextAt, zone)}` : "";
    const runs = (task.runs ?? []).map((run) => entries.find((entry) => entry.key === `run:${run.id}`)).filter(Boolean);
    return el("li", { className: "agent-card" },
      el("div", { className: "agent-top" }, el("h4", {}, task.title), tag(task.state)),
      next && el("p", {}, next),
      dim(task.cron ? `Repeats · ${task.cron}` : "Once"),
      task.error && pre(task.error),
      fold("schedule", `task:${task.id}`, "What Zorro does", pre(task.task)),
      runs.length ? fold("schedule", `runs:${task.id}`, `Past runs · ${runs.length}`,
        el("ul", {}, runs.map((entry) => runButton("schedule", entry, when(entry.at, zone))))) : dim("It has not run yet."));
  }
  define("schedule", "Schedule", loadSchedule, (view) => {
    const { data } = view.source;
    const notes = status(view.source, "schedule", "The schedule is turned off.");
    if (!data) return notes;
    const opened = openedRun("schedule", data.entries, data.zone);
    if (opened) return [notes, opened];
    const soonest = (a, b) => (a.nextAt ?? 0) - (b.nextAt ?? 0);
    const part = (title, tasks, empty) => [el("h3", {}, title),
      tasks.length ? el("ul", {}, tasks.sort(soonest).map((task) => taskCard(task, data))) : dim(empty)];
    return [
      notes,
      part("Upcoming", data.tasks.filter((task) => !task.paused), "Nothing is scheduled. Ask Zorro in the chat to remind you of something."),
      part("Paused", data.tasks.filter((task) => task.paused), "Nothing is paused."),
      dim(data.zone ? `Times are ${data.zone}. ` : "", link("/tasks", "Edit, pause or run tasks →")),
    ];
  });

  // Approvals

  const settled = (action) => !["pending", "approved", "running"].includes(action.status);
  async function loadApprovals() {
    const [own, apps] = await Promise.all([optional("/actions"), optional("/connections/requests")]);
    if (!own && !apps) throw problem("Approvals are turned off.", 404);
    const actions = own?.actions ?? [];
    const history = actions.filter((action) => action.status !== "pending").sort((a, b) => b.updatedAt - a.updatedAt);
    const offset = history.filter(settled).length;
    return {
      own: !!own, apps: !!apps, history, offset, more: (own?.settled ?? 0) > offset,
      waiting: [
        ...actions.filter((action) => action.status === "pending").map((action) => ({ ...action, href: `/desk#actions/${encodeURIComponent(action.id)}` })),
        ...(apps?.requests ?? []).map((request) => ({ ...request, summary: `${request.name} · ${request.toolkit}` })),
      ].sort((a, b) => b.createdAt - a.createdAt),
    };
  }
  async function olderApprovals(view) {
    const { data } = view.source;
    view.paging = true;
    view.pagingError = "";
    paint("approvals");
    try {
      const page = await api(`/actions/history?offset=${data.offset}`);
      const known = new Set(data.history.map(({ id }) => id));
      data.history.push(...page.actions.filter(({ id }) => !known.has(id)));
      data.offset += page.actions.length;
      data.more = page.actions.length > 0 && data.offset < page.total;
    } catch (error) {
      view.pagingError = error.message;
    }
    view.paging = false;
    paint("approvals");
  }
  function approval(action) {
    const { origin, events = [] } = action;
    const args = Object.entries(action.args ?? {}).map(([name, value]) => [FIELDS[name] ?? name,
      ["start", "end", "due"].includes(name) && !Number.isNaN(Date.parse(value)) ? when(Date.parse(value)) : value]);
    return fold("approvals", `approval:${action.id}`,
      [el("span", { className: "agent-top" }, el("strong", {}, action.summary), tag(action.status)), el("small", {}, when(action.updatedAt))],
      facts([["Result", action.error ?? action.result], ["Zorro’s reason", action.why],
        ["Came from", origin && `${origin.attended ? "Your request" : `Unattended work · ${origin.source}`}${origin.at ? ` · ${when(origin.at)}` : ""}`],
        ["Through", action.connector === "local" ? "This computer" : action.connector], ...args]),
      origin?.text && el("blockquote", {}, origin.text),
      events.length ? el("ol", { "aria-label": "What happened" }, events.map((event) => el("li", {}, `${when(event.at)} · ${event.what}`))) : undefined);
  }
  define("approvals", "Approvals", loadApprovals, (view) => {
    const { data } = view.source;
    const notes = status(view.source, "approvals", "Approvals are turned off.");
    if (!data) return notes;
    return [
      notes,
      el("h3", {}, "Waiting for you"),
      data.waiting.length ? el("ul", {}, data.waiting.map((request) => el("li", { className: "agent-card" },
        el("strong", {}, request.summary), dim(`Asked ${when(request.createdAt)}${request.expiresAt ? ` · expires ${when(request.expiresAt)}` : ""}`),
        link(request.href, "Review and decide →")))) : dim("No approvals waiting."),
      el("h3", {}, "History"),
      !data.own ? dim("Actions on this computer are turned off.")
        : data.history.length ? data.history.map(approval) : dim("Nothing has been decided yet."),
      view.pagingError && el("p", { className: "agent-note", role: "alert" }, view.pagingError),
      data.more && button("approvals:more", view.paging ? "Loading…" : "Show older", () => void olderApprovals(view), { disabled: !!view.paging }),
      data.apps && dim(link("/connections", "Decisions about connected apps →")),
    ];
  });

  // Identity and memory

  const memory = resource(async () => {
    const { facts: found = [] } = await api(`/knowledge/facts${memory.query ? `?q=${encodeURIComponent(memory.query)}` : ""}`);
    return { query: memory.query, facts: [...new Map(found.map((fact) => [fact.id, fact])).values()] };
  }, () => paint("identity"));
  memory.query = "";
  /** What memory says about itself. Empty when nothing serves it, since the facts already say that memory is off. */
  const learning = resource(async () => {
    const [state, capture] = await Promise.all([optional("/memory/status"), optional("/memory/capture")]);
    return { ...state, capture };
  }, () => paint("identity"));
  function learningFacts({ ready, claims, lastCaptureAt, lastError, capture }) {
    const paused = (capture?.threads ?? []).filter((chat) => !chat.enabled).length;
    return facts([
      ["Learning", capture && (!capture.enabled ? "Paused for all chats"
        : paused ? `On, paused in ${paused} ${paused === 1 ? "chat" : "chats"}` : "On")],
      ["In memory", ready ? `${claims} ${claims === 1 ? "fact" : "facts"}` : ""],
      ["Last learned", when(lastCaptureAt)],
      ["Last problem", lastError],
    ]);
  }
  // Made once, so that drawing the view again does not lose what is being typed.
  const words = el("input", { type: "search", key: "memory:words", placeholder: "Search memory", "aria-label": "Search memory", maxLength: 500 });
  const search = el("form", { role: "search", className: "agent-search" }, words, el("button", { type: "submit", key: "memory:search" }, "Search"));
  search.onsubmit = (event) => {
    event.preventDefault();
    memory.query = words.value.trim();
    void memory.run();
  };
  const factCard = (fact) => el("li", { className: "agent-card" },
    fact.secret ? el("p", {}, "Hidden: this looks like a password, code or account number.") : pre(fact.text),
    dim([fact.source === "owner" ? "You added this" : fact.source === "chat" ? "From a chat" : "", fact.at ? when(Date.parse(fact.at)) : ""].filter(Boolean).join(" · ")),
    fact.origin && link(fact.origin.href, fact.origin.label));
  define("identity", "Identity", () => api("/preferences/state"), (view) => {
    const { data } = view.source;
    return [
      status(view.source, "identity", "Preferences are turned off."),
      data && [
        el("h3", {}, data.name),
        (data.warnings ?? []).map((warning) => el("p", { className: "agent-note" }, warning)),
        facts([["Model", data.model], ["Thinking", data.thinking]]),
        fold("identity", "persona", "Persona", data.persona ? pre(data.persona) : dim("No persona is set.")),
        dim(link("/preferences", "Change name, persona or model →")),
      ],
      el("h3", {}, "Memory"),
      learning.error && status(learning, "learning"),
      learning.data && learningFacts(learning.data),
      search,
      status(memory, "memory", "Long-term memory is turned off."),
      memory.data && [
        memory.data.query ? dim(`Results for “${memory.data.query}”`) : undefined,
        memory.data.facts.length ? el("ul", {}, memory.data.facts.map(factCard)) : dim(memory.data.query ? "Nothing found." : "Zorro has not remembered anything yet."),
        dim(link("/knowledge", "Change facts, edit memory files or pause learning →")),
      ],
    ];
  }, { also: {
    get loading() {
      return memory.loading || learning.loading;
    },
    run() {
      void learning.run();
      void memory.run();
    },
  } });
  // The persona is what this tab is about, so it starts open.
  views.identity.unfolded.add("persona");

  // Inbox

  async function loadInbox() {
    for (const draft of mailDrafts.values()) if (draft.asked && stateOf(draft).open) void check(draft);
    const { messages, account } = await api("/mail/inbox");
    if (!Array.isArray(messages)) throw problem("The inbox sent an answer that could not be read. Try again.");
    const seen = new Set();
    // Without an account nothing can be submitted, so no draft is offered.
    return { account: typeof account === "string" ? account : "", messages: messages.filter((mail) => {
      if (!mail?.id || seen.has(String(mail.id))) return false;
      seen.add(String(mail.id));
      return true;
    }) };
  }
  function mailTime(date) {
    const at = typeof date === "number" || /^\d{12,}$/.test(date ?? "") ? Number(date) : Date.parse(date);
    return Number.isNaN(at) ? String(date ?? "") : when(at);
  }
  /** Mail is written by others: only a short line of it goes into the draft, and Zorro looks up the rest by its id. */
  const line = (value) => String(value ?? "").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ").trim().slice(0, 160);
  const draftFor = (mail, forward) =>
    `${forward ? "Draft a forward of" : "Draft a reply to"} the email “${line(mail.subject) || "(no subject)"}” from ${line(mail.from) || "an unknown sender"} (message id ${line(mail.id)}). Show it to me before anything is sent.\n\n${forward ? "Forward it to: " : "What I want to say: "}`;
  function draft(mail, forward) {
    const text = draftFor(mail, forward);
    if (typeof window.zorroDraft === "function") {
      close(false);
      window.zorroDraft(text);
    } else if (session.write(DRAFT_KEY, text)) location.assign("/");
    else go("inbox", { failed: "This browser did not keep the draft. Write to Zorro in the chat instead." });
  }
  function choose(id) {
    go("inbox", { mail: id, failed: "", discarding: "" });
    // On a narrow panel the list gives way to the message, and would take the focus with it.
    const { section } = views.inbox;
    if (find(section, `mail:${id}`)?.offsetParent === null) find(section, "mail:back")?.focus();
  }

  // Drafts of replies and forwards. Each belongs to one message of one account, and stays in this browser tab until it
  // is submitted or discarded. Its key makes one request at most, however often it is submitted.

  const MAIL_DRAFTS = "zorro:mail-drafts";
  const MAIL_FIELDS = { to: "To", cc: "Cc", bcc: "Bcc", body: "Message" };
  /** What each state of a submitted draft means. `open` may still change; after `again` it can be edited anew. */
  const SUBMITTED = {
    unknown: { text: "It is not known whether your request arrived. Nothing is sent without your approval.", open: true },
    pending: { text: "Waiting for your approval. Nothing has been sent.", open: true },
    accepted: { text: "You approved it. Gmail has not confirmed yet that it was sent.", open: true },
    uncertain: { text: "It may have been sent. Look in Sent in Gmail before you write again. Zorro does not try again.",
      open: true, again: "It was not sent, edit again" },
    sent: { text: "Gmail confirmed that it was sent." },
    denied: { text: "You declined it. Nothing was sent.", again: "Edit again" },
    expired: { text: "It was not approved in time. Nothing was sent.", again: "Edit again" },
    withdrawn: { text: "It was withdrawn because you changed the permissions. Nothing was sent.", again: "Edit again" },
    failed: { text: "Gmail or Composio reported a failure. See the details in Connections.", again: "Edit again" },
  };
  const known = (state) => (Object.hasOwn(SUBMITTED, state ?? "") ? state : "uncertain");
  const stateOf = (draft) => SUBMITTED[known(draft.status)];

  /** By message id. What was kept may come from an older version, so anything odd is left out. */
  const mailDrafts = new Map((() => {
    try {
      return JSON.parse(session.read(MAIL_DRAFTS) ?? "[]").filter((draft) => ["reply", "forward"].includes(draft?.kind)
        && ["key", "messageId", "account", "about", ...Object.keys(MAIL_FIELDS)].every((name) => typeof draft[name] === "string"));
    } catch {
      return [];
    }
  })().map((draft) => [draft.messageId, draft]));
  const editors = new Map();
  /** Keys of the drafts that wait for an answer. */
  const busy = new Set();
  function keepDrafts() {
    views.inbox.unkept = !session.write(MAIL_DRAFTS, JSON.stringify([...mailDrafts.values()]));
  }
  function compose(mail, kind) {
    const messageId = String(mail.id);
    mailDrafts.set(messageId, { key: crypto.randomUUID(), kind, messageId, account: views.inbox.source.data.account,
      about: line(mail.subject), to: "", cc: "", bcc: "", body: "" });
    keepDrafts();
    go("inbox", { failed: "" }, "compose:to");
  }
  function discard(draft) {
    mailDrafts.delete(draft.messageId);
    editors.delete(draft.key);
    keepDrafts();
    go("inbox", { discarding: "" }, `mail:${draft.messageId}`);
  }
  /** Redraws, and moves the focus only if the owner is still at this draft. */
  function settleAt(draft, focus) {
    const { section, mail } = views.inbox;
    go("inbox", {}, !section.hidden && !panel.hidden && mail === draft.messageId ? focus : undefined);
  }

  const addresses = (text) => text.split(/[\s,;]+/).filter(Boolean);
  const contents = ({ key, kind, messageId, account, to, cc, bcc, body }) =>
    ({ key, kind, messageId, account, to: addresses(to), cc: addresses(cc), bcc: addresses(bcc), body });

  /** The server checks the draft. What it answers is shown, and exactly that can then be submitted. */
  async function review(draft) {
    if (busy.has(draft.key)) return;
    busy.add(draft.key);
    draft.error = "";
    paint("inbox");
    try {
      const { draft: checked } = await api("/mail/review", contents(draft));
      if (checked?.key !== draft.key) throw problem("Zorro sent an answer that could not be read. Try again.");
      views.inbox.reviewed = checked;
    } catch (error) {
      draft.error = error.message;
    }
    busy.delete(draft.key);
    keepDrafts();
    // Not the button that submits: a second press of Enter must not confirm.
    settleAt(draft, draft.error ? "compose:review" : "compose:edit");
  }
  async function submit(draft, checked) {
    if (busy.has(draft.key)) return;
    busy.add(draft.key);
    // Kept before it is asked, so that a reload in between does not make it look unsubmitted.
    Object.assign(draft, { asked: true, status: "unknown", href: "", error: "" });
    views.inbox.reviewed = undefined;
    keepDrafts();
    paint("inbox");
    try {
      settle(draft, await api("/mail/submit", checked));
    } catch (error) {
      // Only these two say for certain that this submission was refused.
      if (error.status === 400 || error.status === 409) Object.assign(draft, { asked: false, status: "", error: error.message });
      else await lookUp(draft, error.message);
    }
    busy.delete(draft.key);
    keepDrafts();
    settleAt(draft, draft.asked ? "compose:check" : "compose:review");
  }
  const settle = (draft, { status: state, href }) =>
    Object.assign(draft, { status: known(state), href: typeof href === "string" ? href : "", error: "" });
  async function check(draft) {
    // One thing at a time for each draft: a look-up during a submission would find nothing yet.
    if (busy.has(draft.key)) return;
    busy.add(draft.key);
    paint("inbox");
    await lookUp(draft);
    busy.delete(draft.key);
    keepDrafts();
    paint("inbox");
  }
  async function lookUp(draft, reason = "") {
    try {
      const answer = await api(`/mail/submission?key=${encodeURIComponent(draft.key)}`);
      if (answer.status !== "none") settle(draft, answer);
      else if (draft.status === "unknown")
        Object.assign(draft, { asked: false, status: "", error: `${reason} The request was not made. You can review it again.`.trim() });
      // It was there before, so it is not safe to submit it again.
      else settle(draft, { status: "uncertain" });
    } catch (error) {
      draft.error = error.message;
    }
  }
  /** A new key, because the old one stays with the request it made. */
  function editAgain(draft) {
    editors.delete(draft.key);
    Object.assign(draft, { key: crypto.randomUUID(), account: views.inbox.source.data.account, asked: false, status: "", href: "", error: "" });
    keepDrafts();
    go("inbox", {}, "compose:to");
  }

  /** Made once for each draft, so that drawing the view again does not disturb what is being typed. */
  function editor(draft) {
    let made = editors.get(draft.key);
    if (!made) {
      const field = (name, props = {}) => {
        const input = el(name === "body" ? "textarea" : "input", { key: `compose:${name}`, value: draft[name], ...props });
        input.oninput = () => {
          draft[name] = input.value;
          keepDrafts();
        };
        return el("label", {}, name === "body" && draft.kind === "forward" ? "Note (optional)" : MAIL_FIELDS[name], input);
      };
      const address = { type: "text", inputMode: "email", autocomplete: "off", autocapitalize: "none", spellcheck: false, maxLength: 5000 };
      const fields = el("fieldset", { "aria-label": draft.kind === "forward" ? "Forward" : "Reply" }, field("to", address),
        draft.kind === "reply" && [field("cc", address), field("bcc", address)], field("body", { rows: 8, maxLength: 10_000 }),
        el("div", { className: "agent-actions" }, el("button", { type: "submit", key: "compose:review" }, "Review"),
          button("compose:discard", "Discard", () => go("inbox", { discarding: draft.key }, "compose:keep"))));
      const form = el("form", { className: "agent-compose" }, fields);
      form.onsubmit = (event) => {
        event.preventDefault();
        void review(draft);
      };
      made = { form, fields };
      editors.set(draft.key, made);
    }
    made.fields.disabled = busy.has(draft.key);
    return made.form;
  }
  const recipients = ({ to, cc, bcc }) => [["To", to], ["Cc", cc], ["Bcc", bcc]];
  function draftView(draft, mail, view) {
    const { account } = view.source.data;
    const kind = draft.kind === "forward" ? "Forward" : "Reply";
    const error = draft.error && el("p", { className: "agent-note", role: "alert" }, draft.error);
    const unkept = view.unkept && dim("This browser does not keep drafts. It is lost when you leave this page.");
    if (draft.asked) {
      const { text, open, again } = stateOf(draft);
      const waits = busy.has(draft.key);
      return el("section", { className: "agent-card", "aria-label": kind, "aria-live": "polite" },
        el("div", { className: "agent-top" }, el("h4", {}, kind), tag(known(draft.status))),
        el("p", {}, text), error, facts(recipients(draft)), pre(draft.body),
        link(draft.href, draft.status === "pending" ? "Review and decide →" : "See the request →"),
        el("div", { className: "agent-actions" },
          open && button("compose:check", "Check again", () => void check(draft), { disabled: waits }),
          again && account && button("compose:again", again, () => editAgain(draft)),
          draft.status !== "unknown" && button("compose:dismiss", "Dismiss", () => discard(draft))));
    }
    if (view.discarding === draft.key)
      return el("section", { className: "agent-card", "aria-label": kind }, el("p", {}, "Discard this draft? It cannot be brought back."),
        el("div", { className: "agent-actions" }, button("compose:keep", "Keep it", () => go("inbox", { discarding: "" }, "compose:discard")),
          button("compose:gone", "Discard draft", () => discard(draft))));
    if (draft.account !== account)
      return el("section", { className: "agent-card", "aria-label": kind }, el("h4", {}, kind),
        el("p", { className: "agent-note", role: "alert" }, account
          ? "Gmail is now connected with another account than the one this draft was written for. It cannot be submitted."
          : "Zorro cannot submit mail at the moment. The draft is kept."),
        facts(recipients(draft)), pre(draft.body),
        el("div", { className: "agent-actions" }, button("compose:discard", "Discard", () => go("inbox", { discarding: draft.key }, "compose:keep"))));
    const checked = view.reviewed?.key === draft.key ? view.reviewed : undefined;
    if (checked)
      return el("section", { className: "agent-card", "aria-label": `Confirm this ${kind.toLowerCase()}` },
        el("h4", {}, `Is this ${kind.toLowerCase()} right?`),
        facts([...recipients(checked).map(([name, list]) => [name, list.join("\n")]), ["About", draft.about], ["Gmail account", checked.account]]),
        pre(checked.body), draft.kind === "forward" && dim("Gmail adds the original message."),
        dim("Nothing is sent yet. You approve this exact request in Connections next."),
        el("div", { className: "agent-actions" },
          button("compose:edit", "← Edit", () => go("inbox", { reviewed: undefined }, "compose:review")),
          button("compose:submit", "Ask to send", () => void submit(draft, checked), { className: "main" })));
    return el("section", { className: "agent-card", "aria-label": kind }, el("h4", {}, kind),
      dim("Enter plain addresses yourself, with commas between them.",
        mail && ` This message says it is from ${line(mail.from) || "nobody"}. Anyone can write that, so it is not filled in.`),
      error, unkept, editor(draft));
  }
  function mailActions(mail, account) {
    return [
      account && el("div", { className: "agent-actions" }, button("compose:reply", "Reply", () => compose(mail, "reply"), { className: "main" }),
        button("compose:forward", "Forward", () => compose(mail, "forward"))),
      el("div", { className: "agent-actions" },
        button("mail:reply", "Reply in chat", () => draft(mail, false), account ? {} : { className: "main" }),
        button("mail:forward", "Forward in chat", () => draft(mail, true))),
      dim("In chat, this writes a draft there. Nothing is sent."),
    ];
  }
  define("inbox", "Inbox", loadInbox, (view) => {
    const { data } = view.source;
    const notes = status(view.source, "inbox", "The inbox is not available. Connect your mail in Connections first.");
    if (!data) return [notes, view.source.error && dim(link("/connections", "Open Connections →"))];
    const { messages, account } = data;
    // A draft stays within reach when its message has left the inbox.
    const apart = [...mailDrafts.values()].filter(({ messageId }) => !messages.some(({ id }) => String(id) === messageId));
    if (!messages.length && !apart.length) return [notes, dim("The inbox is empty.")];
    const mail = messages.find(({ id }) => String(id) === view.mail);
    const written = mailDrafts.get(view.mail);
    const mark = (id) => {
      const found = mailDrafts.get(id);
      return found && tag(found.asked ? known(found.status) : "draft");
    };
    const row = (id, title, about, more) => el("li", {}, button(`mail:${id}`, [
      el("span", { className: "agent-top" }, el("strong", {}, title), mark(id)),
      el("span", { className: "agent-about" }, about || "(no subject)"),
      more && el("small", {}, more),
    ], () => choose(id), { className: "agent-row", "aria-current": id === view.mail ? "true" : undefined }));
    return [
      notes,
      el("div", { className: `agent-mail${mail || written ? " reading" : ""}` },
        el("ul", { "aria-label": "Messages", scroll: "list" },
          apart.map(({ messageId, kind, about }) => row(messageId, kind === "forward" ? "Your forward" : "Your reply", about)),
          messages.map((item) => row(String(item.id), line(item.from) || "Unknown sender", line(item.subject),
            `${mailTime(item.date)}${item.snippet ? ` · ${line(item.snippet)}` : ""}`))),
        el("article", { scroll: `mail:${view.mail}`, "aria-label": "Message" }, mail || written ? [
          button("mail:back", "← Messages", () => go("inbox", { mail: undefined }, `mail:${view.mail}`), { className: "agent-back" }),
          el("h3", {}, line(mail ? mail.subject : written.about) || "(no subject)"),
          mail ? [
            facts([["From", mail.from], ["To", mail.to], ["Date", mailTime(mail.date)]]),
            pre(mail.body || mail.snippet) ?? dim("This message has no text."),
          ] : dim("This message is no longer in the inbox."),
          view.failed && el("p", { className: "agent-note", role: "alert" }, view.failed),
          written ? draftView(written, mail, view) : mailActions(mail, account),
        ] : dim("Choose a message to read it."))),
    ];
  });

  // ---- The panel ----

  const find = (section, key) => [...section.querySelectorAll("[data-key]")].find((node) => node.dataset.key === key);
  const names = Object.keys(views);
  const saved = session.read(TAB_KEY);
  let current = Object.hasOwn(views, saved ?? "") ? saved : "activity";
  let opener;

  const refresh = button("refresh", "↻", () => read(current), { className: "agent-icon", "aria-label": "Refresh", title: "Refresh" });
  const closing = button("close", "✕", () => close(), { className: "agent-icon", "aria-label": "Close panel", title: "Close" });
  const tablist = el("div", { role: "tablist", "aria-label": "Zorro", className: "agent-tabs" });
  const panel = el("aside", { id: "agent-panel", hidden: true, "aria-label": "Zorro’s panel" },
    el("header", {}, el("img", { src: "/mark.svg", alt: "" }), el("h2", {}, "Zorro"), refresh, closing), tablist);
  for (const name of names) {
    const view = views[name];
    view.tab = button(name, view.label, () => show(name), { id: `agent-tab-${name}`, role: "tab", "aria-controls": `agent-${name}` });
    view.section = el("section", { id: `agent-${name}`, role: "tabpanel", "aria-labelledby": `agent-tab-${name}`, tabIndex: 0, hidden: true });
    tablist.append(view.tab);
    panel.append(view.section);
  }

  /** Draws a view again, with the focus and every scroll position where they were. */
  function paint(name) {
    const { section, draw, source, also } = views[name];
    const focused = section.contains(document.activeElement) ? document.activeElement : undefined;
    const key = focused?.dataset.key, top = section.scrollTop;
    const scrolls = new Map([...section.querySelectorAll("[data-scroll]")].map((node) => [node.dataset.scroll, node.scrollTop]));
    section.replaceChildren(...[draw(views[name])].flat(Infinity).filter((node) => node && typeof node === "object"));
    section.setAttribute("aria-busy", String(source.loading || !!also?.loading));
    section.scrollTop = top;
    for (const node of section.querySelectorAll("[data-scroll]")) node.scrollTop = scrolls.get(node.dataset.scroll) ?? 0;
    if (focused) ((key && find(section, key)) || section).focus({ preventScroll: true });
  }
  function read(name) {
    void views[name].source.run();
    void views[name].also?.run();
  }
  function show(name) {
    current = name;
    session.write(TAB_KEY, name);
    for (const [other, view] of Object.entries(views)) {
      const chosen = other === name;
      view.section.hidden = !chosen;
      view.tab.setAttribute("aria-selected", String(chosen));
      view.tab.tabIndex = chosen ? 0 : -1;
    }
    panel.classList.toggle("wide", name === "inbox");
    document.body.classList.toggle("agent-wide", name === "inbox");
    read(name);
  }
  tablist.addEventListener("keydown", (event) => {
    const at = names.indexOf(current);
    const to = { ArrowRight: at + 1, ArrowLeft: at - 1 + names.length, Home: 0, End: names.length - 1 }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    show(names[to % names.length]);
    views[current].tab.focus();
  });

  /** Zorro's button in the header of the chat. The desk has none. */
  const avatar = document.getElementById("agent");
  function reveal(open) {
    panel.hidden = !open;
    document.body.classList.toggle("agent-open", open);
    avatar?.setAttribute("aria-expanded", String(open));
  }
  function open(tab) {
    if (panel.hidden) opener = document.activeElement;
    reveal(true);
    show(Object.hasOwn(views, tab ?? "") ? tab : current);
    views[current].tab.focus();
  }
  /** Gives the focus back to what opened the panel, unless it goes somewhere else. */
  function close(restore = true) {
    if (panel.hidden) return;
    reveal(false);
    if (restore) (opener?.isConnected && opener !== document.body ? opener : avatar)?.focus();
    opener = undefined;
  }
  panel.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
    event.preventDefault();
    event.stopPropagation();
    close();
  });

  const STYLE = `
    #agent-panel { --a-bg: #111214; --a-card: #1b1d20; --a-line: #2d3035; --a-fg: #eceef1; --a-dim: #9aa0a8; --a-go: #4c8dff;
      position: fixed; inset: 0 0 0 auto; z-index: 4; width: min(440px, 100vw); height: auto; padding: 0; overflow: hidden; display: flex; flex-direction: column; color-scheme: dark;
      color: var(--a-fg); background: var(--a-bg); border-left: 1px solid var(--a-line); font: 15px/1.5 system-ui, sans-serif; }
    #agent-panel.wide { width: min(860px, 100vw); }
    #agent-panel[hidden], #agent-panel [hidden] { display: none !important; }
    #agent-panel * { box-sizing: border-box; }
    #agent-panel header { display: flex; align-items: center; gap: 8px; flex: none; padding: max(10px, env(safe-area-inset-top)) 12px 6px 16px; background: none; border: 0; }
    #agent-panel header img { width: 32px; height: 32px; border-radius: 50%; }
    #agent-panel header h2 { flex: 1; }
    #agent-panel :is(h2, h3, h4, p, ul, ol, dl) { margin: 0; padding: 0; }
    #agent-panel h2 { font: 600 18px/1.3 system-ui, sans-serif; letter-spacing: 0; }
    #agent-panel h3 { font: 600 16px/1.3 system-ui, sans-serif; overflow-wrap: anywhere; }
    #agent-panel h4 { font: 600 15px/1.3 system-ui, sans-serif; overflow-wrap: anywhere; }
    #agent-panel :is(ul, ol) { list-style: none; display: grid; gap: 8px; }
    #agent-panel a { display: inline; padding: 0; font-size: 14px; white-space: normal; color: var(--a-go); background: none; }
    #agent-panel small { display: block; margin: 0; font-size: 13px; color: var(--a-dim); overflow-wrap: anywhere; }
    #agent-panel button { margin: 0; min-height: 40px; padding: 6px 14px; align-self: auto; font: 500 14px/1.4 system-ui, sans-serif;
      color: var(--a-fg); background: var(--a-card); border: 1px solid var(--a-line); border-radius: 12px; cursor: pointer; }
    #agent-panel button:hover:not(:disabled) { border-color: var(--a-go); }
    #agent-panel button:disabled { opacity: .55; cursor: default; }
    #agent-panel button:is(.main, [type=submit]) { color: #fff; background: #2563eb; border-color: #2563eb; }
    #agent-panel :focus-visible { outline: 2px solid var(--a-go); outline-offset: 1px; }
    #agent-panel button.agent-icon { min-width: 44px; min-height: 44px; padding: 0; font-size: 18px; background: none; border-color: transparent; }
    #agent-panel .agent-tabs { display: flex; flex: none; gap: 4px; padding: 0 12px 10px; overflow-x: auto; border-bottom: 1px solid var(--a-line); }
    #agent-panel .agent-tabs button { flex: none; padding: 6px 11px; color: var(--a-dim); background: none; border-color: transparent; }
    #agent-panel .agent-tabs [aria-selected=true] { color: var(--a-fg); background: var(--a-card); border-color: var(--a-line); }
    #agent-panel [role=tabpanel] { flex: 1; min-height: 0; margin: 0; display: flex; flex-direction: column; gap: 12px; overflow-y: auto;
      overscroll-behavior: contain; padding: 16px 16px calc(24px + env(safe-area-inset-bottom)); container-type: inline-size; }
    #agent-panel [role=tabpanel] > * { flex: none; }
    #agent-panel [role=tabpanel] > button { align-self: start; }
    #agent-panel .agent-card { margin: 0; padding: 12px 14px; background: var(--a-card); border: 1px solid var(--a-line); border-radius: 14px; }
    #agent-panel .agent-card .agent-card { padding: 6px 0 0; background: none; border: 0; }
    #agent-panel section.agent-card { display: grid; gap: 8px; }
    #agent-panel li.agent-card { display: grid; gap: 4px; }
    #agent-panel summary { cursor: pointer; min-height: 32px; padding: 4px 0; font-size: 14px; color: inherit; }
    #agent-panel summary .agent-top { display: inline-flex; width: calc(100% - 20px); vertical-align: top; }
    #agent-panel button.agent-row { display: grid; gap: 2px; width: 100%; padding: 10px 14px; text-align: left; font-weight: 400; overflow-wrap: anywhere; }
    #agent-panel button.agent-row[aria-current] { border-color: var(--a-go); }
    #agent-panel .agent-top { display: flex; gap: 10px; align-items: start; justify-content: space-between; min-width: 0; overflow-wrap: anywhere; }
    #agent-panel .agent-about { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; }
    #agent-panel .agent-tag { flex: none; padding: 1px 9px; font-size: 12px; color: var(--a-dim); border: 1px solid var(--a-line); border-radius: 12px; }
    #agent-panel .agent-tag:is(.failed, .uncertain, .blocked) { color: #ff9a8a; }
    #agent-panel .agent-tag:is(.running, .retrying, .pending, .proposed, .waiting) { color: #8bb6ff; }
    #agent-panel .agent-dim { font-size: 14px; color: var(--a-dim); }
    #agent-panel .agent-pre { white-space: pre-wrap; overflow-wrap: anywhere; }
    #agent-panel .agent-note { display: grid; gap: 8px; justify-items: start; padding: 12px 14px; border: 1px solid #705a2b; border-radius: 14px; background: #241f14; }
    #agent-panel dl { display: grid; grid-template-columns: minmax(70px, max-content) minmax(0, 1fr); gap: 4px 14px; font-size: 14px; }
    #agent-panel dt { color: var(--a-dim); } #agent-panel dd { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
    #agent-panel blockquote { margin: 8px 0; padding-left: 12px; border-left: 3px solid var(--a-line); white-space: pre-wrap; overflow-wrap: anywhere; }
    #agent-panel .agent-search { display: flex; flex-direction: row; gap: 8px; max-width: none; margin: 0; padding: 0; background: none; border: 0; }
    #agent-panel .agent-search input { flex: 1; width: auto; min-width: 0; min-height: 42px; margin: 0; padding: 0 14px; font: 16px system-ui, sans-serif;
      color: inherit; background: var(--a-card); border: 1px solid var(--a-line); border-radius: 12px; }
    #agent-panel .agent-actions { display: flex; flex-wrap: wrap; gap: 8px; }
    #agent-panel form.agent-compose { display: block; max-width: none; margin: 0; padding: 0; background: none; border: 0; }
    #agent-panel fieldset { display: grid; gap: 10px; min-width: 0; margin: 0; padding: 0; border: 0; }
    #agent-panel fieldset label { display: grid; gap: 4px; margin: 0; font-size: 14px; color: var(--a-dim); }
    #agent-panel fieldset :is(input, textarea) { width: 100%; min-height: 42px; margin: 0; padding: 9px 12px; font: 16px/1.4 system-ui, sans-serif;
      color: var(--a-fg); background: var(--a-bg); border: 1px solid var(--a-line); border-radius: 12px; resize: vertical; }
    #agent-panel #agent-inbox { overflow: hidden; }
    #agent-panel .agent-mail { flex: 1; min-height: 0; display: grid; grid-template: minmax(0, 1fr) / minmax(200px, 2fr) 3fr; gap: 16px; }
    #agent-panel .agent-mail > ul { align-content: start; overflow-y: auto; padding: 2px; }
    #agent-panel .agent-mail > article { min-width: 0; margin: 0; padding: 2px 4px 2px 16px; display: flex; flex-direction: column; gap: 12px; overflow-y: auto;
      background: none; border: 0; border-left: 1px solid var(--a-line); border-radius: 0; }
    #agent-panel .agent-mail > article > * { flex: none; }
    #agent-panel .agent-back { display: none; }
    @container (max-width: 620px) {
      #agent-panel .agent-mail { grid-template-columns: minmax(0, 1fr); }
      #agent-panel .agent-mail.reading > ul, #agent-panel .agent-mail:not(.reading) > article { display: none; }
      #agent-panel .agent-mail > article { padding-left: 2px; border-left: 0; }
      #agent-panel .agent-back { display: block; align-self: start; }
    }
    @media (min-width: 1180px) { body.agent-open:not(.agent-wide) { padding-right: 440px; } }
    @media (min-width: 1640px) { body.agent-open.agent-wide { padding-right: 860px; } }`;

  document.head.append(el("style", { textContent: STYLE }));
  document.body.append(panel);
  if (avatar) {
    avatar.setAttribute("aria-controls", "agent-panel");
    avatar.setAttribute("aria-expanded", "false");
    // The button's only handler: shell.js leaves it alone when it is set. A second one would undo what this one does.
    avatar.onclick = () => {
      const opening = panel.hidden;
      if (!opening) close(false);
      avatar.focus(); // Safari does not focus a button that is clicked
      if (opening) open();
    };
  }
  window.zorroPanel = (tab) => open(tab);
})();
