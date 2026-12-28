/**
 * The "Server status" pages in the settings. settings.js loads this file when one of them is first opened and
 * passes its own building blocks, so nothing here reaches for the page or the network by itself.
 *
 * Each section loads, fails and refreshes alone. What only reads this machine is loaded at once. What makes the server
 * ask something else waits for a press: POST /status/check, GET /speech/status and GET /renders ask other servers, and
 * GET /approvals/data can ask Composio about a new request. Before that, HEAD tells whether a plugin serves it, which
 * does not run the plugin.
 *
 * The words keep apart what is easily confused: set up, ready, being watched, and evidence that something arrived.
 */
export function createServicePages({ call, optional, served, el, when, group, note, row, open, link, action, visit, track, PLUGIN_OFF, NO_SIGN_INS }) {
  const joined = (...parts) => parts.filter(Boolean).join(" · ");
  const plural = (count, one, many = `${one}s`) => `${count.toLocaleString()} ${count === 1 ? one : many}`;

  /**
   * A first row that says how it is, and below it what `draw` adds. `draw(answer, box, rest)` returns the words for
   * the first row; `rest` is for more groups under this one. With `press`, nothing is loaded before the owner asks.
   */
  function section(page, { heading, about, label, path, read = () => optional(path), draw, press, extra }) {
    const box = group(page, heading, about), rest = el("div"), here = visit();
    page.append(rest);
    let asked = 0, off = false;
    const controls = [];
    const head = row(box, label, press ? press.before : "Loading…", ...[
      extra && [extra.label, extra.read, extra.done],
      press ? [press.label, read, "Checked."] : ["Refresh", read, "Refreshed."],
    ].filter(Boolean).map(([name, work, done]) => {
      const button = action(name, () => load(work), { done });
      controls.push(button);
      return button;
    }));
    const words = head.children[0].children[1]; // the small text below the label
    const tell = (text, bad = false) => {
      words.textContent = text;
      words.className = bad ? "zs-bad" : "";
    };
    const clear = () => {
      for (const child of [...box.children].slice(1)) child.remove();
      rest.replaceChildren();
    };
    /** A button that could only fail goes away. */
    const switchOff = () => {
      if (off) return;
      off = true;
      clear();
      tell(PLUGIN_OFF);
      for (const button of controls) button.remove();
      head.className += " zs-off";
      head.append(el("span", { className: "zs-badge", textContent: "Unavailable" }));
    };
    async function load(work) {
      const mine = ++asked;
      const current = () => mine === asked && here();
      let answer;
      try {
        answer = await work();
      } catch (error) {
        if (!current()) return false;
        clear(); // what was known before may no longer be true
        tell(error.message, true);
        throw error;
      }
      if (!current()) return false;
      if (answer === undefined) {
        switchOff();
        return false;
      }
      clear();
      try {
        tell(draw(answer, box, rest));
      } catch {
        clear();
        tell("Zorro answered in a form that this page does not know.", true);
        return false;
      }
    }
    if (!press) track(load(read).catch(() => {})); // the row already says it
    else served(path).then((there) => { if (!there && here()) switchOff(); });
  }

  // ---- Health ----

  const STATES = { healthy: "Healthy", degraded: "Works with limits", unhealthy: "Not working", unchecked: "Not checked",
    unconfigured: "Not set up", disabled: "Off" };
  const stateName = (state) => STATES[state] ?? state;
  const size = (bytes) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  function duration(seconds) {
    if (seconds < 60) return "less than a minute";
    if (seconds < 3600) return plural(Math.floor(seconds / 60), "minute");
    return seconds < 86400 ? plural(Math.floor(seconds / 3600), "hour") : plural(Math.floor(seconds / 86400), "day");
  }

  const overall = (state) => (state === "unchecked" ? "Not everything was checked in the last ten minutes" : stateName(state));
  const running = ({ uptimeSeconds, mode, node }) => joined(`running for ${duration(uptimeSeconds)}`,
    mode === "backend" ? "backend apart from the web app" : "backend and web app together", `Node ${node}`);
  const checkModel = { label: "Check model server", done: "Checked.", read: () => call("/status/check", {}) };
  function parts(box, { components, disk }) {
    for (const part of components)
      row(box, part.name, joined(stateName(part.state), part.detail,
        part.id === "disk" && disk ? `${size(disk.freeBytes)} free of ${size(disk.totalBytes)}` : "",
        part.checkedAt ? `checked ${when(part.checkedAt)} in ${part.latencyMs} ms` : ""));
  }

  const health = (page) => section(page, {
    heading: "Health", label: "Server health", path: "/status/data",
    about: "Opening this page only reads the computer that runs Zorro. “Check model server” also asks the model server once. It does not make the model write anything.",
    extra: checkModel,
    draw(report, box) {
      parts(box, report);
      const { capabilities } = report;
      const off = capabilities.filter(({ enabled }) => !enabled).map(({ name }) => name);
      row(box, "Plugins", joined(`${capabilities.length - off.length} switched on in config.yaml, which does not mean that they work`,
        off.length ? `off: ${off.join(", ")}` : ""));
      link(box, "Status page", "The same report on a page of its own", "/status");
      return joined(overall(report.state), running(report.process), `as of ${when(report.generatedAt)}`);
    },
  });

  /** The whole report of the status plugin, which holds states and fixed sentences only. */
  const diagnostics = (page) => section(page, {
    label: "Diagnostics", path: "/status/data",
    about: "For finding a fault. The report holds no messages, facts or keys.",
    extra: checkModel,
    draw(report, box, rest) {
      row(box, "Process", running(report.process));
      parts(group(rest, "Parts"), report);
      const plugins = group(rest, "Plugins", "Whether config.yaml has them on, which does not mean that they work.");
      for (const { name, enabled } of report.capabilities) row(plugins, name, enabled ? "On" : "Off");
      return joined(overall(report.state), `as of ${when(report.generatedAt)}`);
    },
  });
  const diagnosticsPage = { title: "Diagnostics", render: diagnostics };

  // ---- Memory ----

  const SEARCHES = { lexical: "searched by words", hybrid: "searched by words and meaning" };
  /** Learning and the files each fail alone, so that one of them does not hide the rest. */
  async function readMemory() {
    const status = await optional("/memory/status");
    if (!status?.ready || !status.enabled) return status;
    const [capture, files] = await Promise.all([optional("/memory/capture"), optional("/memory/pages")].map((answer) =>
      answer.then((found) => found ?? { problem: PLUGIN_OFF }, (error) => ({ problem: error.message }))));
    return { ...status, capture, files };
  }
  function learning({ problem, enabled, threads }, lastCaptureAt) {
    if (problem) return `Could not be read: ${problem}`;
    const paused = threads.filter((chat) => !chat.enabled).length;
    return joined(enabled ? "On" : "Paused for all chats", enabled && paused ? `paused in ${plural(paused, "chat")}` : "",
      lastCaptureAt ? `last learned ${when(lastCaptureAt)}` : "nothing learned yet");
  }
  const memory = (page) => section(page, {
    heading: "Memory", label: "Long-term memory", path: "/memory/status", read: readMemory,
    about: "Zorro learns from your own messages, some time after you write them, and keeps it in Markdown files on the computer that runs it. USER.md and MEMORY.md are the short summaries it always has at hand.",
    draw({ ready, enabled, claims, mode, lastCaptureAt, lastError, capture, files }, box) {
      if (typeof ready !== "boolean" || typeof enabled !== "boolean") throw new Error("Not a memory status");
      if (enabled && lastError) note(box, `Last problem: ${lastError}`, true);
      if (enabled && ready) {
        row(box, "Learning from chats", learning(capture, lastCaptureAt));
        if (files.problem) row(box, "Memory files", `Could not be read: ${files.problem}`);
        else for (const { file, text } of files.pages) row(box, file, text.trim() ? plural(text.length, "character") : "Empty");
      }
      link(box, "Facts and memory files", "Correct or forget facts, pause learning, or edit the files", "/knowledge");
      if (!enabled) return "Off.";
      return ready ? joined("Ready", plural(claims, "fact"), SEARCHES[mode] ?? mode) : "Not ready: the memory files could not be opened. Zorro keeps trying.";
    },
  });

  // ---- Services on other ports ----

  const speech = (page) => section(page, {
    heading: "Voice", label: "Voice service", path: "/speech/status",
    about: "Your own service for listening and speaking. Speech by the browser does not need it.",
    press: { label: "Check voice", before: "Not checked. Checking asks the voice service whether it is ready." },
    draw({ enabled, ready, detail }, box) {
      if (!enabled) return `Not set up: ${detail}`;
      if (!ready) return `Set up, but not ready: ${detail}`;
      note(box, "Ready means that it answers and accepts the token. Only trying it shows that you can hear it and that it hears you.");
      return `Ready: ${detail}`;
    },
  });

  function renderState({ enabled, problem, friday }) {
    if (!enabled) return `Not set up: ${problem}`;
    if (!friday?.reachable) return "Set up, but not ready: the image service gives no usable answer.";
    if (!friday.comfy) return "Set up, but not ready: the image service answers, but its image engine does not.";
    const queue = friday.queued ? `${plural(friday.queued, "job")} waiting` : "";
    return friday.paused ? joined("Ready, but paused: new images wait", queue) : joined("Ready: the image service and its engine answer", queue);
  }
  const images = (page) => section(page, {
    heading: "Images", label: "Image service", path: "/renders",
    press: { label: "Check images", before: "Not checked. Checking asks the image service whether it is ready." },
    draw(answer, box) {
      const { renders } = answer; // the newest first
      const active = renders.filter(({ endedAt }) => endedAt === undefined).length;
      if (active) row(box, "Being made", plural(active, "image"));
      const done = renders.find(({ status, result }) => status === "done" && result);
      row(box, "Last image kept", done ? `${done.title} · asked for ${when(done.at)}` : "None yet, so nothing shows that making one works.");
      const failed = renders.find(({ status }) => status === "failed");
      if (failed) row(box, "Last failure", joined(failed.title, failed.error, `asked for ${when(failed.at)}`));
      link(box, "Gallery", "The images that were kept", "/gallery");
      return renderState(answer);
    },
  });

  // ---- What Zorro follows, and what waits ----

  const SHOWN = 5;
  const watches = (page) => section(page, {
    heading: "Watches", label: "Page watches", path: "/watches/data",
    about: "A watch that runs is not proof that its page could be read. The last good reading is.",
    draw({ watches }, box) {
      const active = watches.filter(({ status }) => status === "active");
      const running = active.filter(({ paused }) => !paused);
      const failing = running.filter(({ error }) => error);
      const sound = running.filter(({ error }) => !error);
      const stale = sound.filter((watch) => watch.stale);
      const recent = sound.filter((watch) => !watch.stale);
      const read = recent.filter(({ succeededAt }) => succeededAt !== undefined).length;
      const troubled = [...failing, ...stale];
      for (const watch of troubled.slice(0, SHOWN))
        row(box, watch.title, joined(watch.error ? `Failing: ${watch.error}` : "Out of date: no good reading for two intervals",
          watch.succeededAt === undefined ? "never read" : `last good reading ${when(watch.succeededAt)}`,
          watch.nextAt === undefined ? "" : `next check ${when(watch.nextAt)}`));
      if (troubled.length > SHOWN) note(box, `${troubled.length - SHOWN} more on the Watches page.`);
      link(box, "Watches", "Every watch with what its checks found. Pause one or check it now", "/watches");
      if (!active.length) return "Nothing is being watched.";
      return joined(`${active.length} active`, read ? `${read} read recently` : "",
        recent.length - read ? `${recent.length - read} not read yet` : "", failing.length ? `${failing.length} failing` : "",
        stale.length ? `${stale.length} out of date` : "",
        active.length - running.length ? `${active.length - running.length} paused` : "");
    },
  });

  const approvals = (page) => {
    section(page, {
      heading: "Approvals", label: "Waiting for your approval", path: "/approvals/data",
      press: { label: "Count", before: "Not counted. Counting can ask Composio what a new request to an app would send." },
      draw({ sources, items }, box) {
        for (const { id, name } of sources) {
          const count = items.filter(({ source }) => source === id).length;
          if (count) row(box, name, `${count} waiting`);
        }
        const unread = sources.filter(({ state }) => state === "error").map(({ name }) => name);
        if (unread.length) note(box, `Could not be read: ${unread.join(", ")}. More may be waiting there.`, true);
        return items.length ? `${plural(items.length, "request")} waiting` : unread.length ? "None found, but not every source could be read." : "Nothing is waiting.";
      },
    });
    link(group(page), "Approvals", "Read each request, then approve or decline it", "/approvals");
  };

  const FEEDS = { gmail: "Gmail", calendar: "Calendar" };
  const triggers = (page) => section(page, {
    heading: "App triggers", label: "Triggers from Composio", path: "/triggers",
    about: "They make the Gmail and Calendar channels look sooner. Without them, channels look at their usual times.",
    draw({ enabled, problem, sources }, box) {
      if (!enabled) return "Off in config.yaml.";
      for (const { name, lastHintAt } of sources)
        row(box, FEEDS[name] ?? name, lastHintAt ? `Last signed delivery that was used: ${when(lastHintAt)}`
          : "No delivery used yet, so nothing shows that they arrive.");
      return problem ? `On, but not ready: ${problem}` : "Set up to receive signed deliveries.";
    },
  });

  const alerts = (page) => section(page, {
    heading: "Phone alerts", label: "Phone alert delivery", path: "/notify",
    draw({ configured, enabled, approvals, lastSentAt, lastError, nextRetryAt }, box) {
      if (!configured) return "Not set up: there is no ntfy topic in config.yaml.";
      row(box, "Last alert accepted", lastSentAt ? `The alert server took one ${when(lastSentAt)}. Whether it reached your phone is not known here.` : "None yet.");
      if (lastError) note(box, joined(`The last alert failed: ${lastError}`, nextRetryAt ? `next try ${when(nextRetryAt)}` : ""), true);
      return joined("Set up", `messages ${enabled ? "on" : "off"}`, `approvals ${approvals ? "on" : "off"}`);
    },
  });

  // ---- Usage ----

  const PERIODS = { today: "Today", week: "Last 7 days", month: "Last 30 days" };
  function cost({ cost, unpricedTokens }) {
    if (cost === null) return "cost not known";
    const amount = cost > 0 && cost < 0.01 ? "under $0.01" : `$${cost.toFixed(2)}`;
    return unpricedTokens ? `${amount}, without ${plural(unpricedTokens, "token")} of unknown price` : amount;
  }
  const spent = (amount) => joined(plural(amount.tokens, "token"), cost(amount));
  const spentInFull = (amount) => joined(plural(amount.tokens, "token"),
    `${amount.input.toLocaleString()} in, ${amount.output.toLocaleString()} out`, cost(amount));
  const partial = ({ complete }) => (complete ? "" : "Not every chat could be read back far enough, so these can be too low.");

  function models(box, amounts) {
    if (!amounts.length) note(box, "Nothing was used.");
    for (const amount of amounts) row(box, amount.name === "tools" ? "Models asked by tools" : amount.name, spentInFull(amount));
  }
  function limits(box, { settings, activity, location, problems }) {
    if (settings) {
      row(box, "Context window", `${plural(settings.context, "token")} for the conversation and the answer`);
      row(box, "Longest answer", settings.maxOutput === null ? "No limit is set in config.yaml." : plural(settings.maxOutput, "token"));
      row(box, "Price", settings.price ? `$${settings.price.input} in and $${settings.price.output} out, per million tokens` : "Not set in config.yaml.");
    }
    if (location) row(box, "Where it runs", location === "this machine" ? "On this machine" : "On a separate server");
    row(box, "Its answers, last 30 days", joined(plural(activity.answers, "answer"), `${activity.failed} failed`, `${activity.stopped} stopped`,
      `${activity.cutOff} cut off at the longest answer`, activity.lastAnswerAt ? `last answer ${when(activity.lastAnswerAt)}` : "",
      activity.lastFailureAt ? `last failure ${when(activity.lastFailureAt)}` : ""));
    for (const problem of problems) note(box, problem, true);
  }

  const usage = (page) => section(page, {
    label: "Usage and limits", path: "/usage/data",
    draw(report, box, rest) {
      if (!report.complete) note(box, partial(report), true);
      link(box, "Tasks and usage", "Where the use came from, and the work that caused it", "/tasks");
      limits(group(rest, `Limits of the model in use: ${report.model.id}`), report.model);
      for (const { id, from, to, total, models: amounts } of report.periods)
        models(group(rest, PERIODS[id] ?? id, joined(from === to ? to : `${from} to ${to}`, spent(total))), amounts);
      models(group(rest, "All time", joined(spent(report.allTime.total), "also counts summaries of long chats, which the periods leave out")),
        report.allTime.models);
      return joined(`Days follow ${report.timezone}`, "periods overlap", `as of ${when(report.generatedAt)}`);
    },
  });
  const usagePage = { title: "Usage and limits", render: usage };
  const usageSummary = (page) => section(page, {
    heading: "Usage", label: "Usage", path: "/usage/data",
    draw(report, box) {
      for (const { id, total } of report.periods) row(box, PERIODS[id] ?? id, spent(total));
      if (!report.complete) note(box, partial(report), true);
      open(box, "Usage and limits", "Per model and period, with the limits of the model in use", usagePage);
      return joined(`Model in use: ${report.model.id}`, `as of ${when(report.generatedAt)}`);
    },
  });

  function overview(page) {
    for (const add of [health, memory, usageSummary, approvals, watches, speech, images, triggers, alerts]) add(page);
    const more = group(page, "More");
    open(more, "Diagnostics", "Every part and plugin, for finding a fault", diagnosticsPage);
    link(more, "Devices", "Who is signed in, when sign-in is on", "/devices", NO_SIGN_INS);
    link(more, "Activity", "What happened on this server", "/activity");
  }

  return { overview, usage, diagnostics };
}
