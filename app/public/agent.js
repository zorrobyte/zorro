/**
 * Zorro's side panel: what it did, what is scheduled, what was approved, who it is, the inbox, and its browser if it has one.
 *
 * `window.zorroPanel(tab)` opens it at "activity", "schedule", "approvals", "identity", "inbox" or "computer"; without a tab
 * it opens where it was left. The panel reads, with two exceptions, each only when the owner presses a button: the inbox can check
 * a draft and ask for it to be sent, and IDENTITY.md and SOUL.md can be saved. Decisions, approvals included, happen on
 * their own pages or in the chat. All text from the server is shown as text, never as markup.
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
    draft: "Draft", accepted: "Approved", sent: "Sent", withdrawn: "Withdrawn", unknown: "Not known", unsaved: "Unsaved",
    revoked: "Withdrawn", sending: "Sending", interrupted: "Interrupted",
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
  const link = (href, text, key) => (/^\/(?![/\\])/.test(href ?? "") ? el("a", { href, key }, text) : undefined);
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
  const UNREADABLE = "Zorro sent an answer that could not be read. Try again.";
  /** With a `body` it is a POST, which only the inbox and the identity pages use. */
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
    throw problem(reason || UNREADABLE, response.status);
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
      /** Takes what a save answered with. An answer to an earlier load is older, so it no longer counts. */
      put(data) {
        latest++;
        Object.assign(self, { data, error: undefined, loading: false });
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
    /** A list kept in this browser tab. It may come from an older version, so anything odd is left out. */
    list(key, fits) {
      try {
        return JSON.parse(session.read(key) ?? "[]").filter(fits);
      } catch {
        return [];
      }
    },
  };

  // ---- Runs: anything Zorro did, as steps made only from what was recorded ----

  const isRun = (item) => item.id.startsWith("run:");
  const itemStep = (item) => ({ id: item.id, title: item.what, at: item.at, status: item.outcome, text: item.detail, more: item.result });

  /** What to say about a place other than the main chat. */
  const PLACES = { thread: "In a side chat.", unavailable: "Its side chat is no longer available.", background: "Private background work." };
  const placeLinks = ({ chat, href } = {}) => (chat === "thread" ? [[href, "Open side chat"]] : []);

  /**
   * One occurrence of a scheduled task. `items` is what the chats recorded, or undefined when that is unknown. Only the
   * chat the run was in counts: its `destination`, or the main one without that.
   */
  function scheduledRun(run, items) {
    const { destination } = run;
    const links = placeLinks(destination);
    const inside = (item) => destination ? destination.chat === "thread" && item.chat === "thread" && item.href === destination.href
      : item.chat === "main";
    const until = run.endedAt ?? (run.outcome === "running" ? Date.now() : undefined);
    const during = (items ?? [])
      .filter((item) => inside(item) && item.id.startsWith("entry:") && until !== undefined && item.at >= run.startedAt && item.at <= until)
      .sort((a, b) => a.at - b.at);
    return {
      key: `run:${run.id}`, at: run.startedAt, status: run.outcome, about: run.title,
      title: run.trigger === "manual" ? "Ran a task you asked for" : "Ran a scheduled task",
      note: [PLACES[destination?.chat], !items ? "What the chat recorded during this run could not be loaded."
        : during.length ? "Includes what the chat recorded while this ran." : undefined].filter(Boolean).join(" "),
      steps: [
        ...(run.dueAt ? [{ id: "due", title: run.trigger === "manual" ? "Requested" : "Due", at: run.dueAt, links }] : []),
        { id: "start", title: "Started", at: run.startedAt, text: run.attempts > 1 ? `${run.attempts} attempts` : "", links },
        ...during.map(itemStep),
        { id: "end", title: run.endedAt ? "Ended" : "Latest state", at: run.endedAt, status: run.outcome, text: run.reply ?? run.error ?? "", links },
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
      note: PLACES[item.chat],
      steps: [
        { id: "call", title: item.what, at: item.at, text: item.detail, links: placeLinks(item) },
        ...(action?.events ?? []).map((event, index) => ({ id: `event:${index}`, title: event.what, at: event.at })),
        ...(item.id.startsWith("change:") ? [] : [{
          id: "end", title: "Result", status: outcome, text: result ?? "",
          links: item.actionId ? [["/desk#actions", "Open in Actions"]] : [],
        }]),
      ],
    };
  }

  /** A record of the activity plugin: its own words for what is known, and links to where the rest is. */
  const tracedRun = ({ key, at, title, status, summary, origin, evidence, links }, zone) => ({
    key: `trace:${key}`, at, status, title, about: origin.text, note: summary,
    steps: [{
      id: "record", title: "What was recorded", at, status,
      fields: evidence.map((item) => [item.label, item.type === "time" ? when(item.at, zone) : item.type === "count" ? item.count : item.text]),
      links: links.filter(({ type }) => type === "page").map(({ href, label }) => [href, label]),
      // A run of a task is listed here under its own id.
      jumps: links.filter(({ type }) => type === "entry")
        .map(({ key: to, label }) => [to.startsWith("jobs:run:") ? to.slice(5) : `trace:${to}`, label]),
    }],
  });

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
        (chosen.links ?? []).map(([href, title]) => link(href, title)),
        (chosen.jumps ?? []).map(([key, title]) => button(`jump:${key}`, `${title} →`, () => go(name, { run: key, step: undefined }, "run:back", 0)))),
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

  /** What only the activity plugin brings together. Its other sources are read directly, because they say more. */
  const TRACED = ["alerts", "connections", "workspace", "machines"];
  const TRACE_PAGE = 100;
  async function loadTrace(limit) {
    const items = [];
    let answer, cursor = "";
    do {
      const size = Math.min(TRACE_PAGE, limit - items.length);
      answer = await optional(`/activity/data?source=${TRACED.join(",")}&limit=${size}${cursor && `&cursor=${encodeURIComponent(cursor)}`}`);
      if (!answer) return undefined;
      items.push(...answer.items);
      cursor = answer.next ?? "";
    } while (cursor && items.length < limit);
    const failed = answer.sources.filter(({ id, state }) => state === "error" && TRACED.includes(id)).map(({ name }) => name);
    return { items, failed, more: cursor !== "" };
  }

  async function loadSources(loads) {
    const got = {}, errors = {};
    await Promise.all(Object.entries(loads).map(async ([name, load]) => {
      try {
        got[name] = await load();
      } catch (error) {
        errors[name] = error;
      }
    }));
    return {got, errors};
  }
  async function loadActivity(view) {
    const names = { chat: "chat activity", tasks: "scheduled tasks", computer: "browser work", jobs: "specialists", actions: "approvals",
      trace: "apps, commands and alerts" };
    const loads = { chat: () => optional(`/tasks/activity?limit=${view.limit}`), tasks: () => optional("/tasks/data"),
      computer: () => optional("/computer/state"), jobs: () => optional("/specialists"), actions: () => optional("/actions"),
      trace: () => loadTrace(view.limit) };
    const known = views.computer.source.data;
    const {got, errors} = await loadSources(loads);
    if (!errors.computer) hearBrowser(got.computer, known);
    if (!got.chat && !got.computer && !got.jobs && !got.trace)
      throw errors.chat ?? errors.computer ?? errors.jobs ?? errors.trace ?? problem("Activity is turned off.", 404);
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
          trigger: item.what === "Ran a task you asked for" ? "manual" : "schedule",
          destination: item.chat === "main" ? undefined : { chat: item.chat, href: item.href } }, all);
      }),
      ...browser.map((task) => computerRun(task, got.computer.log ?? [])),
      ...jobs.map(specialistRun),
      ...(got.trace?.items ?? []).map((entry) => tracedRun(entry, got.tasks?.timezone)),
    ].sort((a, b) => b.at - a.at);
    const listed = new Set(entries.map(({ key }) => key));
    for (const step of entries.flatMap(({ steps }) => steps)) step.jumps = step.jumps?.filter(([key]) => listed.has(key));
    return { entries, zone: got.tasks?.timezone, traced: !!got.trace, more: got.chat?.more === true || got.trace?.more === true,
      missing: [...Object.keys(errors).map((name) => names[name]), ...(got.trace?.failed ?? [])] };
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
      data.traced && dim(link("/activity", "Filter all records →")),
    ];
  }, { limit: ACTIVITY_PAGE });

  // Schedule

  async function loadSchedule() {
    // The policy says whether apps can be connected. Unlike a task's own rules, it is read without asking Composio.
    const [data, chat, policy] = await Promise.all([api("/tasks/data"),
      ...["/tasks/activity?limit=200", "/connections/policy"].map((path) => api(path).catch(() => undefined))]);
    const tasks = data.tasks ?? [];
    return { tasks, apps: !!policy, zone: data.timezone, entries: tasks.flatMap((task) => (task.runs ?? []).map((run) => scheduledRun(run, chat?.items))) };
  }
  function taskCard(task, { entries, zone }) {
    const { destination } = task;
    const next = destination?.chat === "unavailable" ? ""
      : task.state === "retrying" && task.retryAt ? `Next try ${when(task.retryAt, zone)}`
      : task.state === "waiting" ? `Due now. Starts when ${destination ? "its side chat" : "the chat"} is free.`
      : task.paused && task.state === "running" ? "Pauses after this run."
      : task.nextAt ? `${task.paused ? "Next run if resumed" : "Next run"} ${when(task.nextAt, zone)}` : "";
    const runs = (task.runs ?? []).map((run) => entries.find((entry) => entry.key === `run:${run.id}`)).filter(Boolean);
    return el("li", { className: "agent-card" },
      el("div", { className: "agent-top" }, el("h4", {}, task.title), tag(task.state)),
      next && el("p", {}, next),
      dim(task.cron ? `Repeats · ${task.cron}` : "Once"),
      destination && dim(PLACES[destination.chat], " ", placeLinks(destination).map(([href, text]) => link(href, text))),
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
      data.apps && dim("What a task may do in connected apps is set under App permissions at each task. ",
        link("/tasks", "Set app permissions →"), " ", link("/connections", "See the rules of all tasks →")),
    ];
  });

  // Approvals

  const settled = (action) => !["pending", "approved", "running"].includes(action.status);
  async function loadApprovals() {
    const {got: {own, apps, machines}, errors} = await loadSources({
      own: () => optional("/actions"), apps: () => optional("/connections/requests"), machines: () => optional("/machines/requests"),
    });
    const operations = machines?.runs ?? [];
    if (!own && !apps && !machines?.enabled && !operations.length)
      throw errors.own ?? errors.apps ?? errors.machines ?? problem("Approvals are turned off.", 404);
    const labels = {own:"local actions", apps:"connected apps", machines:"machine commands"};
    const actions = own?.actions ?? [];
    const history = actions.filter((action) => action.status !== "pending").sort((a, b) => b.updatedAt - a.updatedAt);
    const offset = history.filter(settled).length;
    return {
      own: !!own, apps: !!apps, history, offset, more: (own?.settled ?? 0) > offset,
      machines: machines?.enabled || operations.length > 0,
      missing: Object.keys(errors).map(name => labels[name]),
      waiting: [
        ...actions.filter((action) => action.status === "pending").map((action) => ({ ...action, href: `/desk#actions/${encodeURIComponent(action.id)}` })),
        ...(apps?.requests ?? []).map((request) => ({ ...request, summary: `${request.name} · ${request.toolkit}` })),
        ...operations.filter(run => machines.enabled && run.status === "pending" && Date.parse(run.expiresAt)>Date.now()).map(run => ({
          summary: `Run a command on ${run.machineLabel}`, createdAt: Date.parse(run.requestedAt), expiresAt: Date.parse(run.expiresAt),
          href: "/machines#run-" + encodeURIComponent(run.id),
        })),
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
      data.missing.length && el("div", {className:"agent-note", role:"alert"},
        el("p", {}, `Couldn’t check approvals for ${data.missing.join(", ")}.`),
        button("approvals:partial", "Try again", () => view.source.run())),
      data.waiting.length ? el("ul", {}, data.waiting.map((request) => el("li", { className: "agent-card" },
        el("strong", {}, request.summary), dim(`Asked ${when(request.createdAt)}${request.expiresAt ? ` · expires ${when(request.expiresAt)}` : ""}`),
        link(request.href, "Review and decide →")))) : !data.missing.length && dim("No approvals waiting."),
      el("h3", {}, "History"),
      !data.own ? !data.missing.length && dim("Actions on this computer are turned off.")
        : data.history.length ? data.history.map(approval) : dim("Nothing has been decided yet."),
      view.pagingError && el("p", { className: "agent-note", role: "alert" }, view.pagingError),
      data.more && button("approvals:more", view.paging ? "Loading…" : "Show older", () => void olderApprovals(view), { disabled: !!view.paging }),
      data.apps && dim(link("/connections", "Decisions about connected apps →")),
      data.machines && dim(link("/machines", "Machine approvals and command results →")),
    ];
  });

  // Markdown for reading. It becomes elements, never markup, and only addresses on this server become links.

  const SPAN = /`([^`]+)`|\*\*([^*]+)\*\*|(?<![\w*])\*([^*\s](?:[^*]*[^*\s])?)\*(?![\w*])|\[([^\]]+)\]\((\/(?![/\\])[^\s()]*)\)/g;
  function inline(text) {
    const parts = [];
    let from = 0;
    for (const { 0: all, 1: code, 2: strong, 3: em, 4: label, 5: href, index } of text.matchAll(SPAN)) {
      parts.push(text.slice(from, index), code ? el("code", {}, code) : strong ? el("strong", {}, strong) : em ? el("em", {}, em) : link(href, label));
      from = index + all.length;
    }
    return [...parts, text.slice(from)];
  }
  const FENCE = /^ {0,3}(?:```|~~~)/, HEADING = /^ {0,3}(#{1,6}) +(.+)$/, RULE = /^ *([-*_])(?: *\1){2,} *$/;
  const BULLET = /^\s*[-*+] +(.*)$/, NUMBER = /^\s*\d+[.)] +(.*)$/, QUOTE = /^ {0,3}> ?(.*)$/;
  const opens = (line) => [FENCE, HEADING, RULE, BULLET, NUMBER, QUOTE].some((pattern) => pattern.test(line));
  function markdown(source) {
    const lines = source.split("\n"), blocks = [];
    let at = 0;
    const take = (fits) => {
      const from = at;
      while (at < lines.length && fits(lines[at])) at++;
      return lines.slice(from, at);
    };
    const items = (pattern) => take((line) => pattern.test(line) && !RULE.test(line)).map((line) => pattern.exec(line)[1]);
    while (at < lines.length) {
      const line = lines[at];
      if (!line.trim()) at++;
      else if (FENCE.test(line)) {
        at++;
        blocks.push(el("pre", {}, take((next) => !FENCE.test(next)).join("\n")));
        at++;
      } else if (HEADING.test(line)) {
        const [, marks, words] = HEADING.exec(line);
        at++;
        blocks.push(el(marks.length < 3 ? "h5" : "h6", {}, inline(words)));
      } else if (RULE.test(line)) {
        at++;
        blocks.push(el("hr"));
      } else if (BULLET.test(line)) blocks.push(el("ul", {}, items(BULLET).map((item) => el("li", {}, inline(item)))));
      else if (NUMBER.test(line)) blocks.push(el("ol", { start: parseInt(line, 10) }, items(NUMBER).map((item) => el("li", {}, inline(item)))));
      else if (QUOTE.test(line)) blocks.push(el("blockquote", {}, inline(items(QUOTE).join("\n"))));
      else {
        at++;
        blocks.push(el("p", { className: "agent-pre" }, inline([line, ...take((next) => next.trim() && !opens(next))].join("\n"))));
      }
    }
    return blocks;
  }

  // IDENTITY.md and SOUL.md. Unsaved text stays in this browser tab until it is saved or discarded.

  const IDENTITY = "IDENTITY.md";
  const PAGES = {
    [IDENTITY]: { label: "Identity", about: "Its name, on the line “Name: …”, and how it describes itself." },
    "SOUL.md": { label: "Persona", about: "How it talks and behaves, in every chat." },
  };
  const PAGE_DRAFTS = "zorro:identity-drafts";
  const NAME = /^Name:(.*)$/im; // as in plugins/preferences/identity.ts
  /** With the line ends a text field uses, so that they do not count as a change. */
  const plain = (text) => text.replace(/\r\n?/g, "\n");
  /** By file: the text, and the digest of the version it was made from. */
  const pageDrafts = new Map(session.list(PAGE_DRAFTS, (draft) => Object.hasOwn(PAGES, draft?.file ?? "")
    && typeof draft.digest === "string" && typeof draft.text === "string").map((draft) => [draft.file, draft]));
  const pageEditors = new Map();
  /** What came of the last save, by file. */
  const pageNotes = new Map();
  /** Files that are being saved. */
  const saving = new Set();

  const pages = resource(async () => pagesIn(await api("/identity/pages")), () => {
    // Text that is on the server already is not a draft, also when the answer to its save was lost.
    for (const page of pages.data ?? []) if (pageDrafts.get(page.file)?.text === plain(page.text)) dropPageDraft(page.file);
    paint("identity");
    drawMenu();
  });
  function pagesIn({ pages: found }) {
    if (!Array.isArray(found)) throw problem(UNREADABLE);
    return found.filter((page) => Object.hasOwn(PAGES, page?.file ?? "") && typeof page.text === "string" && typeof page.digest === "string");
  }
  const pageOf = (file) => pages.data?.find((page) => page.file === file);
  const textOf = (page) => pageDrafts.get(page.file)?.text ?? plain(page.text);
  function keepPageDrafts() {
    pages.unkept = !session.write(PAGE_DRAFTS, JSON.stringify([...pageDrafts.values()]));
  }
  function dropPageDraft(file) {
    pageDrafts.delete(file);
    pageNotes.delete(file);
    if (views.identity.discarding === file) views.identity.discarding = "";
    keepPageDrafts();
  }
  function draftPage(page, text) {
    if (text === plain(page.text)) return dropPageDraft(page.file);
    pageNotes.delete(page.file);
    pageDrafts.set(page.file, { file: page.file, digest: pageDrafts.get(page.file)?.digest ?? page.digest, text });
    keepPageDrafts();
  }

  /** `digest` names the version that the owner saw and that is replaced. The server refuses when there is a newer one. */
  async function savePage(file, digest) {
    const text = pageDrafts.get(file)?.text;
    if (text === undefined || saving.has(file)) return;
    saving.add(file);
    pageNotes.delete(file);
    // The text field keeps the focus, because the button that was pressed is turned off.
    go("identity", {}, `page:${file}:text`);
    let failure;
    try {
      const saved = pagesIn(await api("/identity/pages", { file, digest, text }));
      dropPageDraft(file);
      pages.put(saved);
    } catch (error) {
      failure = error;
      // It can have arrived when its answer did not, and after a refusal there can be a newer version.
      await pages.run();
    }
    saving.delete(file);
    const kept = pageDrafts.has(file);
    // Saved, but not in use yet: the server says so with a 500.
    pageNotes.set(file, kept ? { bad: true, text: `${failure.message} Your text is still here.` }
      : { bad: failure?.status === 500, text: failure?.status === 500 ? failure.message : "Saved." });
    paint("identity");
    drawMenu();
    if (!kept) void views.identity.source.run();
  }

  /** Made once for each page, so that drawing the view again does not disturb what is being typed. */
  function pageEditor(file) {
    let made = pageEditors.get(file);
    if (!made) {
      const key = (part) => `page:${file}:${part}`;
      const field = el("textarea", { key: key("text"), scroll: key("text"), className: "agent-source", rows: 14, spellcheck: false, "aria-label": file });
      const save = button(key("save"), "Save", () => void savePage(file, pageDrafts.get(file)?.digest), { className: "main" });
      const undo = button(key("undo"), "Discard changes", () => go("identity", { discarding: file }, key("keep")));
      const mark = tag("unsaved"), note = el("p", { role: "status" });
      const sync = () => {
        const waits = saving.has(file), said = pageNotes.get(file);
        field.readOnly = waits;
        save.disabled = undo.disabled = waits || !pageDrafts.has(file);
        mark.hidden = !pageDrafts.has(file);
        note.className = said?.bad ? "agent-note" : "agent-dim";
        note.textContent = waits ? "Saving…" : said?.text ?? "";
        note.hidden = !note.textContent;
      };
      field.oninput = () => {
        const had = pageDrafts.has(file);
        draftPage(pageOf(file), field.value);
        // Back at the saved text there is nothing left to ask. Otherwise the field is left alone while it is typed in.
        if (had && !pageDrafts.has(file)) paint("identity");
        else sync();
      };
      made = { field, save, undo, mark, note, sync };
      pageEditors.set(file, made);
    }
    return made;
  }
  function pageCard(page, view) {
    const { file } = page, { label, about } = PAGES[file];
    const { field, save, undo, mark, note, sync } = pageEditor(file);
    const draft = pageDrafts.get(file), text = textOf(page), source = view.sources.has(file);
    const key = (part) => `page:${file}:${part}`;
    const actions = (...buttons) => el("div", { className: "agent-actions" }, buttons);
    const choice = (part, title, on) => button(key(part), title, () => {
      if (part === "source") view.sources.add(file);
      else view.sources.delete(file);
      go("identity", {}, key(part));
    }, { "aria-pressed": on });
    sync();
    // Setting it moves the cursor, so only when it differs.
    if (field.value !== text) field.value = text;
    const clash = !!draft && draft.digest !== page.digest;
    return el("section", { className: "agent-card", "aria-label": file },
      el("div", { className: "agent-top" }, el("h4", {}, `${label} · ${file}`), mark),
      dim(about),
      el("div", { className: "agent-actions", role: "group", "aria-label": `Show ${file} as` }, choice("read", "Reader", !source), choice("source", "Source", source)),
      source ? field : text.trim() ? el("div", { className: "agent-md" }, markdown(text)) : dim("This page is empty."),
      !source && draft && dim("This is your unsaved text. Save or discard it under Source."),
      source && clash && [
        el("p", { className: "agent-note", role: "alert" }, "This page has changed since you began. Your text above is not saved. The new version is:"),
        pre(page.text) ?? dim("Nothing: the page is empty now."),
      ],
      source && (view.discarding === file ? [
        el("p", {}, "Discard your unsaved text? It cannot be brought back."),
        actions(button(key("keep"), "Keep it", () => go("identity", { discarding: "" }, key("text"))),
          button(key("gone"), "Discard text", () => {
            dropPageDraft(file);
            go("identity", { discarding: "" }, key("text"));
          }, { disabled: saving.has(file) })),
      ] : clash ? actions(
        button(key("replace"), "Replace it with mine", () => void savePage(file, page.digest), { disabled: saving.has(file) }),
        button(key("take"), "Use the new version", () => go("identity", { discarding: file }, key("keep")), { disabled: saving.has(file) }),
      ) : actions(save, undo)),
      note);
  }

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
        // Pages that cannot be read say so themselves, below.
        (data.warnings ?? []).filter((warning) => warning !== pages.error?.message).map((warning) => el("p", { className: "agent-note" }, warning)),
        facts([["Model", data.model], ["Thinking", data.thinking]]),
      ],
      pages.error?.status !== 404 && status(pages, "pages"),
      pages.unkept && pageDrafts.size > 0 && dim("This browser does not keep unsaved text. It is lost when you leave this page."),
      pages.data?.map((page) => pageCard(page, view)),
      data && [
        // Without the pages, at least what is in use.
        !pages.data && pages.error && fold("identity", "persona", "Persona", data.persona ? pre(data.persona) : dim("No persona is set.")),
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
  }, { sources: new Set(), also: {
    get loading() {
      return pages.loading || memory.loading || learning.loading;
    },
    run() {
      void pages.run();
      void learning.run();
      void memory.run();
    },
  } });
  // The persona is what this tab is about, so where it is folded it starts open.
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
    withdrawn: { text: "This request was withdrawn. Nothing was sent.", again: "Edit again" },
    failed: { text: "Gmail or Composio reported a failure. See the details in Connections.", again: "Edit again" },
  };
  const known = (state) => (Object.hasOwn(SUBMITTED, state ?? "") ? state : "uncertain");
  const stateOf = (draft) => SUBMITTED[known(draft.status)];

  /** By message id. */
  const mailDrafts = new Map(session.list(MAIL_DRAFTS, (draft) => ["reply", "forward"].includes(draft?.kind)
    && ["key", "messageId", "account", "about", ...Object.keys(MAIL_FIELDS)].every((name) => typeof draft[name] === "string"))
    .map((draft) => [draft.messageId, draft]));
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
    if (busy.has(draft.key) || mailDrafts.get(draft.messageId) !== draft) return;
    const previous = !draft.asked && draft.previous;
    if (previous) mailDrafts.set(draft.messageId, previous);
    else mailDrafts.delete(draft.messageId);
    editors.delete(draft.key);
    keepDrafts();
    go("inbox", { discarding: "", reviewed: undefined }, previous ? "compose:check" : `mail:${draft.messageId}`);
    if (previous) void check(previous);
  }
  function revise(draft) {
    if (draft.status !== "pending" || busy.has(draft.key) || draft.account !== views.inbox.source.data.account ||
      mailDrafts.get(draft.messageId) !== draft) return;
    editors.delete(draft.key);
    mailDrafts.set(draft.messageId, { ...draft, previous: draft, key: crypto.randomUUID(),
      asked: false, status: "", href: "", error: "" });
    keepDrafts();
    go("inbox", { reviewed: undefined, discarding: "" }, "compose:body");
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
      if (checked?.key !== draft.key) throw problem(UNREADABLE);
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
    if (busy.has(draft.key) || draft.asked || mailDrafts.get(draft.messageId) !== draft ||
        checked !== views.inbox.reviewed || checked.key !== draft.key) return;
    busy.add(draft.key);
    // Kept before it is asked, so that a reload in between does not make it look unsubmitted.
    Object.assign(draft, { asked: true, status: "unknown", href: "", error: "" });
    views.inbox.reviewed = undefined;
    keepDrafts();
    paint("inbox");
    try {
      settle(draft, draft.previous
        ? await api("/mail/revise", { ...checked, replaces: draft.previous.key })
        : await api("/mail/submit", checked));
    } catch (error) {
      // Only these two say for certain that this submission was refused.
      if (error.status === 400 || error.status === 409) Object.assign(draft, { asked: false, status: "", error: error.message });
      else await lookUp(draft, error.message);
    }
    busy.delete(draft.key);
    keepDrafts();
    settleAt(draft, draft.asked ? "compose:check" : "compose:review");
  }
  const settle = (draft, { status: state, href }) => {
    delete draft.previous;
    Object.assign(draft, { status: known(state), href: typeof href === "string" ? href : "", error: "" });
  };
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
          draft.status === "pending" && draft.account === account &&
            button("compose:revise", "Edit request", () => revise(draft), { disabled: waits }),
          again && account && button("compose:again", again, () => editAgain(draft)),
          draft.status !== "unknown" && button("compose:dismiss", "Dismiss", () => discard(draft))));
    }
    if (view.discarding === draft.key)
      return el("section", { className: "agent-card", "aria-label": kind }, el("p", {}, draft.previous
        ? "Discard these edits and return to the original request?" : "Discard this draft? It cannot be brought back."),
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
        dim(draft.previous ? "Replacing the pending request withdraws the old one. You still need to approve the new request in Connections."
          : "Nothing is sent yet. You approve this exact request in Connections next."),
        el("div", { className: "agent-actions" },
          button("compose:edit", "← Edit", () => go("inbox", { reviewed: undefined }, "compose:review")),
          button("compose:submit", draft.previous ? "Replace request" : "Ask to send", () => void submit(draft, checked), { className: "main" })));
    return el("section", { className: "agent-card", "aria-label": kind }, el("h4", {}, kind),
      draft.previous && dim("The original request can still be approved until you replace it. Discard to go back to it."),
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

  // Computer. Its page is where the owner watches, decides, answers and takes over. This tab says how the task goes and leads there.

  const BROWSER_PAUSE = 5_000;
  /** Only what the tab shows. The address, text and reason of a step, and the words of a question, stay on the page. */
  function browserState(state) {
    if (state?.enabled !== true) return { on: false };
    const { pending, tasks = [], log = [] } = state;
    return {
      on: true, mine: state.control === "owner", blocked: state.blocked?.site,
      tasks: tasks.filter((task) => task.status === "running").map(({ id, text, at }) => ({ id, text, at })),
      // The history has the same step under the same id, with its task.
      asked: pending && { kind: pending.kind, site: pending.site, expiresAt: pending.expiresAt,
        task: log.find(({ id }) => id === pending.id)?.taskId },
    };
  }
  /**
   * Takes a state that was read apart from the tab's own source, unless the tab heard something else since `before`.
   * It is drawn only when it says something new, so that nothing moves under a finger.
   */
  function hearBrowser(state, before) {
    const { source } = views.computer, now = browserState(state);
    if (source.loading || source.data !== before) return;
    if (source.error || JSON.stringify(now) !== JSON.stringify(before)) source.put(now);
  }
  /**
   * Reads again while the tab is looked at. Not from /computer/live: who listens there counts as watching the browser, and
   * then Zorro does not say in the chat that it waits.
   */
  let following = false;
  function follow() {
    if (following) return;
    following = true;
    setTimeout(async () => {
      following = false;
      if (panel.hidden || current !== "computer") return;
      const { source } = views.computer, before = source.data;
      if (!document.hidden && !source.loading)
        try {
          hearBrowser(await optional("/computer/state"), before);
        } catch {
          // Said once. Until it works again, what was loaded stays with that note.
          if (!source.error && !source.loading) void source.run();
        }
      if (source.data?.on) follow();
    }, BROWSER_PAUSE);
  }
  function browserCard({ id, text, at }, { asked, mine, blocked }) {
    const request = asked && asked.task === id ? asked : undefined, question = request?.kind === "question";
    const about = request ? `${question ? "Zorro has a question for you" : `Zorro asks for your approval${request.site ? ` on ${request.site}` : ""}`}. It waits until ${when(request.expiresAt)}.`
      : mine ? "You have the browser. Zorro waits until you hand it back."
      : blocked && `${blocked} does not let Zorro go on. You can take over there.`;
    return el("li", { className: "agent-card" },
      el("div", { className: "agent-top" }, el("strong", { className: "agent-about" }, text), tag(request || mine ? "waiting" : "running")),
      at && dim(`Started ${when(at)}`),
      about && el("p", {}, about),
      link("/computer", question ? "Answer or take over →" : request ? "Review or take over →" : mine ? "Go to the browser →" : "Watch or take over →", "computer:open"));
  }
  define("computer", "Computer", async () => browserState(await optional("/computer/state")), (view) => {
    const { data } = view.source;
    const notes = status(view.source, "computer");
    if (!data?.on) return notes;
    const { asked, tasks, mine } = data;
    const apart = asked && !tasks.some(({ id }) => id === asked.task) ? [{ id: asked.task, text: "A step in the browser" }] : [];
    const cards = [...apart, ...tasks].map((task) => browserCard(task, data));
    return [
      notes,
      el("h3", {}, "In the browser now"),
      cards.length ? el("ul", {}, cards)
        : [dim(mine ? "You have the browser. Zorro is not working in it." : "Zorro is not working in its browser."),
          dim(link("/computer", "Open the browser →", "computer:open"))],
      dim("What has ended is under Activity."),
    ];
  }, { offered: (data) => data?.on === true });

  // ---- The panel ----

  const find = (section, key) => [...section.querySelectorAll("[data-key]")].find((node) => node.dataset.key === key);
  const names = Object.keys(views);
  const saved = session.read(TAB_KEY);
  let current = Object.hasOwn(views, saved ?? "") ? saved : "activity";
  let opener;

  const refresh = button("refresh", "↻", () => read(current), { className: "agent-icon", "aria-label": "Refresh", title: "Refresh" });
  const closing = button("close", "✕", () => close(), { className: "agent-icon", "aria-label": "Close panel", title: "Close" });

  // The menu behind the avatar. A name typed here becomes unsaved text in IDENTITY.md, which is saved there or not at all.
  const me = button("me", el("img", { src: "/mark.svg", alt: "" }), () => showMenu(menu.hidden),
    { id: "agent-me", className: "agent-icon", "aria-label": "Name and voice", "aria-controls": "agent-menu", "aria-expanded": false });
  const nameField = el("input", { type: "text", key: "name", autocomplete: "off", maxLength: 40, required: true });
  const nameFields = el("fieldset", {}, el("label", {}, "Assistant’s name", nameField),
    el("div", { className: "agent-actions" }, el("button", { type: "submit", key: "name:review" }, `Review in ${IDENTITY}`)),
    dim(`Nothing changes until you save ${IDENTITY}.`));
  const naming = el("form", { id: "agent-naming", className: "agent-compose" }, nameFields);
  const menuNote = el("div", {});
  const voice = button("voice", "Voice and avatar", () => window.zorroSettings("voice"), { id: "agent-voice" });
  const menu = el("section", { id: "agent-menu", className: "agent-menu", hidden: true, "aria-label": "Name and voice" }, menuNote, naming, voice);
  /** A name that was typed and not reviewed yet stays, whatever is loaded meanwhile. */
  let nameTyped = false;
  nameField.oninput = () => {
    nameTyped = true;
  };
  naming.onsubmit = (event) => {
    event.preventDefault();
    const page = pageOf(IDENTITY), name = nameField.value.trim();
    if (!page || !name || saving.has(IDENTITY)) return;
    const text = textOf(page);
    draftPage(page, NAME.test(text) ? text.replace(NAME, () => `Name: ${name}`) : `Name: ${name}\n\n${text}`);
    nameTyped = false;
    views.identity.sources.add(IDENTITY);
    showMenu(false, false);
    show("identity");
    find(views.identity.section, `page:${IDENTITY}:text`)?.focus();
  };
  function drawMenu() {
    const page = pageOf(IDENTITY);
    menuNote.replaceChildren(...status(pages, "name", "Preferences are turned off."));
    nameFields.disabled = !page || saving.has(IDENTITY);
    if (page && !nameTyped) nameField.value = NAME.exec(textOf(page))?.[1].trim() || "Zorro";
    voice.hidden = typeof window.zorroSettings !== "function";
  }
  function showMenu(open, focus = true) {
    menu.hidden = !open;
    me.setAttribute("aria-expanded", String(open));
    if (open) {
      if (!pages.data && !pages.loading) void pages.run();
      drawMenu();
    }
    if (focus) (open && !nameFields.disabled ? nameField : me).focus();
  }

  const tablist = el("div", { role: "tablist", "aria-label": "Zorro", className: "agent-tabs" });
  const panel = el("aside", { id: "agent-panel", hidden: true, "aria-label": "Zorro’s panel" },
    el("header", {}, me, el("h2", {}, "Zorro"), refresh, closing), menu, tablist);
  for (const name of names) {
    const view = views[name];
    view.tab = button(name, view.label, () => show(name), { id: `agent-tab-${name}`, role: "tab", "aria-controls": `agent-${name}` });
    view.section = el("section", { id: `agent-${name}`, role: "tabpanel", "aria-labelledby": `agent-tab-${name}`, tabIndex: 0, hidden: true });
    tablist.append(view.tab);
    panel.append(view.section);
    offer(name);
  }

  /** A tab with `offered` is there only when that holds for its data. While it is open it stays, to say what it knows. */
  function offer(name) {
    const { tab, offered, source } = views[name];
    tab.hidden = name !== current && offered?.(source.data) === false;
  }

  /** Draws a view again, with the focus and every scroll position where they were. */
  function paint(name) {
    const { section, tab, draw, source, also, offered } = views[name];
    const focused = section.contains(document.activeElement) ? document.activeElement : undefined;
    const key = focused?.dataset.key, top = section.scrollTop;
    const scrolls = new Map([...section.querySelectorAll("[data-scroll]")].map((node) => [node.dataset.scroll, node.scrollTop]));
    section.replaceChildren(...[draw(views[name])].flat(Infinity).filter((node) => node && typeof node === "object"));
    section.setAttribute("aria-busy", String(source.loading || !!also?.loading));
    section.scrollTop = top;
    for (const node of section.querySelectorAll("[data-scroll]")) node.scrollTop = scrolls.get(node.dataset.scroll) ?? 0;
    if (focused) ((key && find(section, key)) || section).focus({ preventScroll: true });
    if (name === current && source.data && offered?.(source.data) === false) {
      // It turned out to be off, so there is no such tab.
      const inside = focused || document.activeElement === tab;
      show("activity");
      if (inside) views.activity.tab.focus();
    }
    offer(name);
    if (name === "computer" && name === current && source.data && !panel.hidden) follow();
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
      offer(other);
    }
    panel.classList.toggle("wide", name === "inbox");
    document.body.classList.toggle("agent-wide", name === "inbox");
    read(name);
  }
  tablist.addEventListener("keydown", (event) => {
    const there = names.filter((name) => !views[name].tab.hidden);
    const at = there.indexOf(current);
    const to = { ArrowRight: at + 1, ArrowLeft: at - 1 + there.length, Home: 0, End: there.length - 1 }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    show(there[to % there.length]);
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
    // Whether there is a browser. Activity reads the same state and passes it on.
    if (!["activity", "computer"].includes(current)) void views.computer.source.run();
  }
  /** Gives the focus back to what opened the panel, unless it goes somewhere else. */
  function close(restore = true) {
    if (panel.hidden) return;
    showMenu(false, false);
    reveal(false);
    if (restore) (opener?.isConnected && opener !== document.body ? opener : avatar)?.focus();
    opener = undefined;
  }
  panel.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
    event.preventDefault();
    event.stopPropagation();
    if (menu.hidden) close();
    else showMenu(false);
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
    #agent-panel header button img { display: block; margin: auto; }
    #agent-panel .agent-menu { display: grid; gap: 12px; flex: none; justify-items: start; margin: 0 12px 10px; padding: 14px; background: var(--a-card);
      border: 1px solid var(--a-line); border-radius: 14px; }
    #agent-panel .agent-menu > form { width: 100%; } #agent-panel .agent-menu > div:empty { display: none; }
    #agent-panel button[aria-pressed=true] { border-color: var(--a-go); }
    #agent-panel textarea.agent-source { display: block; width: 100%; min-height: 200px; margin: 0; padding: 9px 12px; font: 16px/1.5 ui-monospace, monospace;
      color: var(--a-fg); background: var(--a-bg); border: 1px solid var(--a-line); border-radius: 12px; resize: vertical; }
    #agent-panel .agent-md { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; overflow-wrap: anywhere; }
    #agent-panel .agent-md :is(h5, h6) { margin: 6px 0 0; font: 600 15px/1.3 system-ui, sans-serif; }
    #agent-panel .agent-md :is(ul, ol) { display: block; padding-left: 24px; list-style: disc; } #agent-panel .agent-md ol { list-style: decimal; }
    #agent-panel .agent-md pre { margin: 0; padding: 8px 12px; overflow-x: auto; background: var(--a-bg); border-radius: 8px; }
    #agent-panel .agent-md hr { width: 100%; margin: 4px 0; border: 0; border-top: 1px solid var(--a-line); }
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
