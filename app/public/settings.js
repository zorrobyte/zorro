/**
 * The settings window, on every page that loads this script.
 *
 *   window.zorroSettings()                       opens it
 *   window.zorroSettings("permissions")          at a category
 *   window.zorroSettings("general/shortcuts")    at a page inside one
 *
 * Every control changes something real: a plugin's own route, or a choice kept in this browser. What Zorro cannot do
 * is listed as unavailable, with the reason. Plugins can be off, so a page never assumes that a route is there.
 */
(() => {
  "use strict";
  if (window.zorroSettings) return;

  const el = (tag, props = {}, ...kids) => {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined) continue;
      if (key.includes("-") || key === "role") node.setAttribute(key, value);
      else node[key] = value;
    }
    node.append(...kids.filter((kid) => kid !== undefined));
    return node;
  };
  const when = (at) => new Date(at).toLocaleString(window.zorroLanguage?.tag);

  // ---- The language of this window ----

  /** What language.js has a translation of. Everything else is shown in English. */
  const KEYS = {
    "Save": "action.save", "Saved.": "state.saved", "Try again": "action.retry", "Loading…": "state.loading", "Unavailable": "state.unavailable",
    "Leave without saving your changes?": "settings.unsaved",
    "Settings": "nav.settings", "Search settings": "settings.search", "Search results": "search.results", "No settings found.": "settings.none",
    "Settings categories": "settings.categories", "Categories": "settings.categories", "Close settings": "settings.close",
    "General": "settings.general", "Server status": "settings.status", "Browser": "settings.browser", "Connectors": "settings.connectors",
    "Computer use": "settings.computer", "File system": "settings.files", "Dictation": "settings.dictation", "Wallet": "settings.wallet",
    "Passwords": "settings.passwords", "Permissions": "settings.permissions", "Messaging channels": "settings.channels", "Devices": "settings.devices",
    "Data controls": "settings.data", "Voice and avatar": "settings.voice", "Help & support": "settings.help", "Log out": "settings.logout",
    "Appearance": "settings.appearance", "Theme": "settings.theme", "Dark": "settings.theme.dark", "Light": "settings.theme.light",
    "Match this device": "settings.theme.system", "Accent colour": "settings.accent", "Text size": "settings.size", "Reduce motion": "settings.motion",
    "Notifications": "settings.notifications", "Keyboard shortcuts": "settings.keyboard",
    "Language": "settings.language", "Interface language": "settings.language.interface", "Follow this browser": "settings.language.browser",
    "Speech language": "settings.language.speech",
    "Download": "action.download", "Download memory": "settings.memory", "Download requested. Check your downloads.": "settings.download.requested", "Deleted chats": "settings.deleted",
    "Send the message": "shortcut.send", "New line": "shortcut.line", "Cancel a reply, dictation or live voice": "shortcut.cancel",
    "Open settings": "shortcut.settings", "Go back, then close": "shortcut.back",
    "Shift": "key.shift", "Ctrl": "key.ctrl", "Enter": "key.enter", "Esc": "key.escape",
  };
  /** The text of language.js, or the English one: also on a page without that script, and for a key it does not have. */
  function t(key, english, vars) {
    const client = window.zorroLanguage;
    if (!client || client.locale === "en") return english;
    const text = client.t(key, vars);
    return text === key ? english : text;
  }
  const tr = (english) => (Object.hasOwn(KEYS, english) ? t(KEYS[english], english) : english);
  /**
   * The label of a row that is Zorro's own. Any other label stays as it is, because it can be a name that the owner or an
   * app gave: a calendar called "Notifications" keeps its name. The English one identifies the row in every language.
   */
  const known = (name) => ({ name, shown: tr(name) });
  const nameOf = (label) => label.name ?? label;

  const PLUGIN_OFF = "The plugin for this is off.";
  // The app in front of Zorro keeps the sign-ins, not a plugin. The combined service has no such list.
  const NO_SIGN_INS = "What serves this page keeps no sign-ins. The separate app does (npm run app).";
  /** Where the owner answers for the microphone and notifications. The desktop app has no site settings. */
  const ASK_AT = /Electron\//.test(navigator.userAgent ?? "") ? "the desktop app’s Options menu" : "this site’s browser settings";

  // ---- What this browser remembers ----

  const memory = new Map();
  const local = {
    get(key) {
      try {
        return localStorage.getItem(key) ?? memory.get(key) ?? "";
      } catch {
        return memory.get(key) ?? "";
      }
    },
    set(key, value) {
      memory.set(key, value);
      try {
        localStorage.setItem(key, value);
      } catch {
        // Storage is blocked: the choice lasts until the page closes.
      }
    },
  };
  const SHORTCUT = "zorro.settings.shortcut";
  // Shared with voice.js, which reads them each time it needs them.
  const VOICE = { voice: "zorro.voice.voice", rate: "zorro.voice.rate", notify: "zorro.voice.notify",
    consent: "zorro.voice.consent", localConsent: "zorro.voice.localConsent" };
  window.zorroCallMotion = () => local.get("zorro.voice.motion") || "on";

  // ---- The server ----

  /** What the server answers. With `peek` only whether it would: the content of a good answer is not read. */
  async function call(path, body, peek = false) {
    let response;
    try {
      response = await fetch(path, body === undefined ? { cache: "no-store" } : {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      });
    } catch {
      throw new Error("Couldn’t reach Zorro. Check the connection and try again.");
    }
    if (peek && response.ok) return void response.body?.cancel().catch(() => {});
    const text = await response.text().catch(() => "");
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      // Plain text, or a page.
    }
    if (response.ok && data !== undefined) return data;
    const known = {
      401: "Your sign-in has ended. Reload the page to sign in again.",
      404: PLUGIN_OFF,
      503: "Zorro is not running right now. Try again in a moment.",
    }[response.status];
    const said = typeof data?.error === "string" ? data.error.replace(/^Error: /, "") : "";
    const plain = response.status >= 400 && response.status < 500 && !text.trimStart().startsWith("<") ? text : "";
    throw Object.assign(new Error((said || known || plain || "Something went wrong. Try again.").slice(0, 300)), {
      status: response.status,
    });
  }
  /** Undefined when the plugin that serves the path is off. */
  const optional = (path) => call(path).catch((error) => {
    if (error.status !== 404) throw error;
  });

  // ---- The window ----

  let dialog, side, heading, search, list, results, back, title, closer, status, body;
  /** The pages that led here: a category first, then what was opened inside it. */
  let stack = [];
  let turn = 0;
  let cleanups = [];
  let rows = new Map(); // label to row, for search and for the way back
  let settling = []; // what the page still loads after it was drawn
  let picked; // the search result that was opened last
  const never = () => false;
  let unsaved = never;

  const narrow = () => matchMedia("(max-width: 720px)").matches;
  const say = (message, bad = false) => {
    status.className = bad ? "zs-status zs-bad" : "zs-status";
    status.textContent = message;
  };
  function leave() {
    if (unsaved() && !confirm(tr("Leave without saving your changes?"))) return false;
    unsaved = never;
    return true;
  }
  function clean() {
    for (const cleanup of cleanups.splice(0)) cleanup();
  }

  /** Puts the owner back where they left a page: the same place, and the row they had opened. */
  function comeBack(content, { label, top, height }) {
    const mine = turn;
    const refocus = () => {
      if (document.activeElement === title) rows.get(label)?.focus({ preventScroll: true });
    };
    // Parts that still load are short, so without this height the page could not be scrolled that far yet.
    content.style.minHeight = `${height}px`;
    body.scrollTop = top;
    refocus();
    void Promise.all(settling).then(() => {
      if (mine !== turn) return;
      content.style.minHeight = "";
      refocus();
    });
  }

  /** Names the page and the way back. */
  function head() {
    const parent = tr(stack.at(-2)?.title ?? "Categories");
    title.textContent = tr(stack.at(-1).title);
    back.setAttribute("aria-label", t("settings.back", `Back to ${parent}`, { title: parent }));
  }
  /** After a page was drawn again in place: back to the row that was used, unless the owner moved on. */
  function refocus(name) {
    if (document.activeElement === title) rows.get(name)?.focus();
  }

  /** Draws the page on top of the stack. With `keep` it is drawn again in place, after a change. */
  async function show(keep = false) {
    const mine = ++turn, page = stack.at(-1);
    clean();
    settling = [];
    rows = new Map();
    unsaved = never;
    head();
    back.className = stack.length > 1 ? "zs-icon zs-back" : "zs-icon zs-back zs-root";
    for (const button of list.children)
      if (button.category === stack[0].id) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    if (!keep) {
      say("");
      body.replaceChildren(el("p", { className: "zs-note", textContent: tr("Loading…") }));
      body.scrollTop = 0;
    }
    const content = el("div", { className: "zs-page" });
    try {
      await page.render(content);
    } catch (error) {
      if (mine !== turn) return;
      content.replaceChildren(
        el("p", { className: "zs-note zs-bad", role: "alert", textContent: error.message }),
        el("button", { type: "button", className: "zs-button", textContent: tr("Try again"), onclick: () => show() }),
      );
    }
    if (mine !== turn) return;
    const held = body.contains(document.activeElement), top = body.scrollTop;
    body.replaceChildren(content);
    // The control that was used is gone, so keyboard and screen reader users continue from the heading.
    if (held) title.focus();
    if (keep) body.scrollTop = top;
    else if (page.left) {
      comeBack(content, page.left);
      delete page.left;
    }
  }
  /** Opens a page from the row with this label. The stack has copies, because the same page can be opened from several. */
  function push(page, label) {
    if (!leave()) return;
    stack.at(-1).left = { label, top: body.scrollTop, height: body.scrollHeight };
    stack.push({ ...page });
    title.focus();
    return show();
  }
  /** Opens a category, or one of its pages with the way back in place. */
  async function go(category, name, setting) {
    if (!leave()) return;
    const page = name && Object.hasOwn(category.pages ?? {}, name) && category.pages[name];
    stack = [{ id: category.id, title: category.label, render: category.render }, ...(page ? [{ ...page }] : [])];
    dialog.dataset.view = "page";
    title.focus();
    await show();
    const row = setting && rows.get(setting);
    if (!row) return;
    row.scrollIntoView({ block: "center" });
    row.className += " zs-found";
  }
  function goBack() {
    if (!leave()) return;
    if (stack.length > 1) {
      stack.pop();
      title.focus();
      return show();
    }
    dialog.dataset.view = "list";
    // During a search the results are there instead of the categories.
    const from = search.value ? picked ?? search : [...list.children].find((button) => button.category === stack[0].id);
    from?.focus();
  }
  function close() {
    if (leave()) dialog.close();
  }
  function escape() {
    // On a phone the page covers the search, so there it goes back first.
    const covered = narrow() && dialog.dataset.view === "page";
    if (search.value && !covered) {
      search.value = "";
      filter();
      search.focus();
    } else if (stack.length > 1 || covered) goBack();
    else close();
  }

  /** Runs a change and says how it went. `work` returns false when the owner changed their mind. */
  async function run(control, work, { done, again = false } = {}) {
    if (control.getAttribute("aria-busy") === "true") return false;
    const where = stack.at(-1);
    const here = () => dialog.open && stack.at(-1) === where;
    control.setAttribute("aria-busy", "true"); // not disabled, which would lose the keyboard focus
    say("");
    try {
      if ((await work()) === false) return false;
      if (again && here()) await show(true);
      if (here()) say(done ?? tr("Saved.")); // in the language that was just chosen
      return true;
    } catch (error) {
      if (here()) say(error.message, true);
      return false;
    } finally {
      control.removeAttribute("aria-busy");
    }
  }

  // ---- Building blocks ----

  let serial = 0;
  function group(page, heading, about) {
    const box = el("div", { className: "zs-group" });
    page.append(el("section", {},
      heading ? el("h3", { textContent: heading }) : undefined,
      about ? el("p", { className: "zs-note", textContent: about }) : undefined, box));
    return box;
  }
  const note = (page, text, bad) => page.append(el("p", { className: bad ? "zs-note zs-bad" : "zs-note", textContent: text }));
  const words = (label, about, id) => el("span", { className: "zs-text" },
    el("b", { id, textContent: label.shown ?? label }), about ? el("small", { id: id && `${id}-about`, textContent: about }) : undefined);
  function row(box, label, about, ...controls) {
    const id = `zs-${++serial}`;
    controls.forEach((control, index) => {
      control.id ||= `${id}-${index}`;
      // A button keeps its own words: "Revoke, example.com".
      const own = control.tagName === "BUTTON" && control.textContent;
      control.setAttribute("aria-labelledby", own ? `${control.id} ${id}` : id);
      if (about) control.setAttribute("aria-describedby", `${id}-about`);
    });
    const node = el("div", { className: "zs-row" }, words(label, about, id), ...controls);
    rows.set(nameOf(label), node);
    box.append(node);
    return node;
  }
  function unavailable(box, label, why) {
    const node = row(box, label, why);
    node.className = "zs-row zs-off";
    node.append(el("span", { className: "zs-badge", textContent: tr("Unavailable") }));
    return node;
  }
  function open(box, label, about, page) {
    const node = el("button", { type: "button", className: "zs-row zs-open", onclick: () => push(page, nameOf(label)) },
      words(label, about), el("span", { className: "zs-chevron", "aria-hidden": "true", textContent: "›" }));
    rows.set(nameOf(label), node);
    box.append(node);
  }
  /** A link to one of Zorro's pages. A page that nothing serves is shown as unavailable instead. */
  function link(box, label, about, href, absent = PLUGIN_OFF) {
    const node = el("a", { className: "zs-row zs-open", href, onclick: (event) => {
      if (event.ctrlKey || event.metaKey || event.shiftKey) return; // opens elsewhere, this window stays
      if (!leave()) return event.preventDefault();
      dialog.close(); // on the desk the page may only change its tab
    } }, words(label, about), el("span", { className: "zs-chevron", "aria-hidden": "true", textContent: "↗" }));
    rows.set(label, node);
    box.append(node);
    const [path] = href.split("#");
    if (path === "/" || path === "/desk") return;
    fetch(path, { method: "HEAD" }).then((response) => {
      if (response.status !== 404) return;
      const box = el("div");
      node.replaceWith(unavailable(box, label, absent));
    }, () => {}); // offline says nothing about the page, so the link stays
  }
  const action = (label, work, { kind = "", ...result } = {}) => {
    const button = el("button", { type: "button", className: `zs-button ${kind}`.trim(), textContent: label });
    button.onclick = () => run(button, work, result);
    return button;
  };
  function toggle(box, label, about, on, change, result) {
    const button = el("button", { type: "button", className: "zs-switch", role: "switch", "aria-checked": String(on) });
    button.onclick = () => run(button, async () => {
      if ((await change(!on)) === false) return false;
      on = !on;
      button.setAttribute("aria-checked", String(on));
    }, result);
    return row(box, label, about, button);
  }
  const option = ([value, label]) => el("option", { value, textContent: label });
  /** `options` maps values to labels, or lists `[value, label]` pairs. */
  function select(options, value, change, result) {
    const node = el("select", {}, ...(Array.isArray(options) ? options : Object.entries(options)).map(option));
    node.value = value;
    if (change) {
      let saved = value;
      node.onchange = async () => {
        const wanted = node.value;
        if (await run(node, () => change(wanted), result)) saved = wanted;
        node.value = saved;
      };
    }
    return node;
  }
  /** A form that sends only what differs, so an open page does not undo changes made on another device. */
  function form(page, controls, save) {
    const fields = Object.entries(controls);
    const before = new Map(fields.map(([name, control]) => [name, control.value]));
    const changes = () => Object.fromEntries(
      fields.filter(([name, control]) => control.value !== before.get(name)).map(([name, control]) => [name, control.value]));
    const button = el("button", { type: "submit", className: "zs-button zs-primary", textContent: tr("Save"), disabled: true });
    unsaved = () => Object.keys(changes()).length > 0;
    const check = () => { button.disabled = !Object.keys(changes()).length; };
    const node = el("form", { oninput: check, onchange: check, onsubmit: (event) => {
      event.preventDefault();
      const changed = changes();
      if (Object.keys(changed).length) return run(button, () => save(changed), { again: true });
    } });
    page.append(node);
    return { node, finish: () => node.append(el("div", { className: "zs-actions" }, button)) };
  }
  function field(parent, label, about, control) {
    const id = `zs-${++serial}`;
    control.id = id;
    if (about) control.setAttribute("aria-describedby", `${id}-about`);
    parent.append(el("div", { className: "zs-field" }, el("label", { htmlFor: id, textContent: label }), control,
      about ? el("small", { id: `${id}-about`, textContent: about }) : undefined));
    return control;
  }

  // ---- General ----

  const LEVELS = { off: "Off", low: "Low", high: "High", xhigh: "Extra high" };
  const preferences = () => call("/preferences/state");
  const savePreferences = (changes) => call("/preferences", changes);

  const editName = { title: "Name", async render(page) {
    const { name } = await preferences();
    const input = el("input", { type: "text", value: name, maxLength: 40, required: true, autocomplete: "off" });
    const { node, finish } = form(page, { name: input }, savePreferences);
    field(node, "Name", "What your assistant calls itself.", input);
    finish();
  } };
  const editPersona = { title: "Personality", async render(page) {
    const { persona } = await preferences();
    const input = el("textarea", { value: persona, maxLength: 20000, required: true, rows: 14 });
    const { node, finish } = form(page, { persona: input }, savePreferences);
    field(node, "Personality", "How it talks and behaves, in your own words. You can also name the language it answers in.", input);
    finish();
  } };
  const editModel = { title: "Model and thinking", async render(page) {
    const state = await preferences();
    const model = el("select"), thinking = el("select");
    const providers = new Map();
    for (const choice of state.models) {
      if (!providers.has(choice.provider)) providers.set(choice.provider, el("optgroup", { label: choice.provider }));
      providers.get(choice.provider).append(el("option", {
        value: choice.id, textContent: choice.name + (choice.problem ? " (unavailable)" : ""),
        disabled: Boolean(choice.problem) && choice.id !== state.model,
      }));
    }
    const listed = state.models.some((choice) => choice.id === state.model);
    model.append(...(listed ? [] : [option([state.model, state.model])]), ...providers.values());
    model.value = state.model;
    const levels = (wanted) => {
      const found = state.models.find((choice) => choice.id === model.value)?.levels ?? [];
      const usable = found.length ? found : [wanted];
      thinking.replaceChildren(...usable.map((level) => option([level, LEVELS[level] ?? level])));
      thinking.value = usable.includes(wanted) ? wanted : usable[0];
    };
    levels(state.thinking);
    model.onchange = () => levels(thinking.value);
    const { node, finish } = form(page, { model, thinking }, savePreferences);
    field(node, "Model", "Also used by new specialists, browser tasks and proactive reviews.", model);
    field(node, "Thinking", "More thinking gives slower, more careful answers.", thinking);
    finish();
    const problems = new Set(state.models.filter((choice) => choice.problem).map((choice) => choice.problem));
    for (const problem of problems) note(page, problem);
  } };

  /** Browser notifications, which voice.js sends from an open chat tab. */
  async function browserAlerts(on) {
    if (on) {
      let permission = Notification.permission;
      if (permission === "default") permission = await Notification.requestPermission();
      if (permission !== "granted") throw new Error(`Notifications are blocked. Allow them in ${ASK_AT}.`);
      try {
        new Notification("Zorro", { body: "Notifications are on.", tag: "zorro-message" });
      } catch {
        throw new Error("This browser doesn’t let web pages show notifications.");
      }
    }
    local.set(VOICE.notify, on ? "on" : "");
  }
  async function phoneAlerts(box) {
    const notify = await optional("/notify");
    if (!notify?.configured)
      return unavailable(box, "Phone alerts", "Set an ntfy topic for the notify plugin in config.yaml first.");
    toggle(box, "Phone alerts for messages", "When Zorro writes to you.", notify.enabled,
      (enabled) => call("/notify", { enabled }));
    toggle(box, "Phone alerts for approvals", "When an action waits for you.", Boolean(notify.approvals),
      (approvals) => call("/notify", { approvals }));
    if (notify.lastError) note(box, `The last alert failed: ${notify.lastError}`, true);
  }
  const notifications = { title: "Notifications", async render(page) {
    const box = group(page, "Alerts");
    if ("Notification" in window)
      toggle(box, "Notifications in this browser", "For new messages, while a chat tab is open in the background.",
        local.get(VOICE.notify) === "on" && Notification.permission === "granted", browserAlerts);
    else unavailable(box, "Notifications in this browser", "This browser doesn’t support them.");
    await phoneAlerts(box);
    const own = group(page, "Messages Zorro sends by itself");
    const initiative = await optional("/api/initiative");
    if (!initiative) return unavailable(own, "Proactive messages", PLUGIN_OFF);
    const { enabled, pausedUntil } = initiative.settings, paused = pausedUntil > Date.now();
    const save = (changes) => call("/api/initiative/settings", changes);
    toggle(own, "Proactive messages", "Reviews your chats and goals, and may write to you first.", enabled, (on) => save({ enabled: on }));
    row(own, "Pause", paused ? `Paused until ${when(pausedUntil)}.` : "Reminders and watches you asked for still reach you.",
      paused ? action("Resume", () => save({ pausedUntil: null }), { again: true, done: "Resumed." })
        : action("Pause for a day", () => save({ pausedUntil: Date.now() + 86400e3 }), { again: true, done: "Paused." }));
    const {today, timezone, settings: limits} = initiative;
    link(own, "Quiet hours and limits", today
      ? `${today.sent} of ${limits.dailyLimit} messages today · ${limits.reviewTimes.length} scheduled review times in ${timezone}`
      : "When Zorro may interrupt you, and how often", "/desk#settings");
  } };

  const mac = /mac|iphone|ipad/i.test(navigator.platform ?? "");
  const shortcuts = { title: "Keyboard shortcuts", render(page) {
    const keys = (box, label, ...pressed) =>
      row(box, known(label), "").append(el("span", { className: "zs-keys" }, ...pressed.map((key) => el("kbd", { textContent: tr(key) }))));
    const chat = group(page, "In a chat");
    keys(chat, "Send the message", "Enter");
    keys(chat, "New line", "Shift", "Enter");
    keys(chat, "Cancel a reply, dictation or live voice", "Esc");
    const here = group(page, tr("Settings"));
    keys(here, "Open settings", mac ? "⌘" : "Ctrl", ",");
    keys(here, "Go back, then close", "Esc");
    toggle(here, "Shortcut for settings", "Turn it off if you need these keys for something else.",
      local.get(SHORTCUT) !== "off", (on) => local.set(SHORTCUT, on ? "" : "off"));
    unavailable(group(page, "Everywhere on your computer"), "Global shortcuts", "A web page only sees keys while it is in front. The optional desktop app has one to show or hide its window. It is off until you turn it on in the app’s Options menu.");
  } };

  const ONLY_ENGLISH = "This page is only in English.";
  /** The languages of language.js. The one in use has a mark, and each says how much of Zorro it covers. */
  const languages = { title: "Interface language", render(page) {
    const client = window.zorroLanguage;
    if (!client) return unavailable(group(page), known("Interface language"), ONLY_ENGLISH);
    const chosen = client.get();
    const box = group(page, "", client.t("settings.language.about"));
    box.setAttribute("role", "group");
    box.setAttribute("aria-labelledby", title.id);
    const offer = (code, label, about) => {
      const text = words(label, about), current = code === chosen;
      if (code) text.children[0].lang = code; // so that a screen reader pronounces the name
      const node = el("button", { type: "button", className: "zs-row zs-open", "aria-current": current ? "true" : undefined }, text,
        current ? el("span", { className: "zs-check", "aria-hidden": "true", textContent: "✓" }) : undefined);
      node.onclick = async () => {
        if (await run(node, () => client.set(code), { again: true })) refocus(nameOf(label));
      };
      rows.set(nameOf(label), node);
      box.append(node);
    };
    offer("", known("Follow this browser"), chosen ? undefined : client.choices[client.locale]);
    for (const [code, name] of Object.entries(client.choices)) {
      const here = client.name(code);
      const covers = code === "en" ? t("settings.language.all", "Every page")
        : t("settings.language.core", "Core interface: navigation, chat and main settings");
      offer(code, name, here.toLowerCase() === name.toLowerCase() ? covers : `${here} · ${covers}`);
    }
  } };

  async function general(page) {
    const profile = group(page, "Assistant");
    const state = await optional("/preferences/state");
    if (state) {
      for (const warning of state.warnings) note(page, warning, true);
      open(profile, "Name", state.name, editName);
      open(profile, "Personality", "How it talks and behaves", editPersona);
      const model = state.models.find((choice) => choice.id === state.model)?.name ?? state.model;
      open(profile, "Model and thinking", `${model} · thinking ${(LEVELS[state.thinking] ?? state.thinking).toLowerCase()}`, editModel);
    } else unavailable(profile, "Name, personality and model", PLUGIN_OFF);

    const appearance = group(page, tr("Appearance"), "Kept in this browser, for the chat, the desk and this window. Spaces and other pages keep their own colours.");
    const look = window.zorroAppearance; // appearance.js
    if (look) {
      const choice = (label, about, name) => row(appearance, known(label), about,
        select(Object.entries(look.choices[name]).map(([value, text]) => [value, tr(text)]), look.get(name), (value) => look.set(name, value)));
      choice("Theme", "", "theme");
      choice("Accent colour", "For links, buttons and what is selected.", "accent");
      choice("Text size", "For messages and the desk.", "size");
      toggle(appearance, known("Reduce motion"), "Stops animations, also when your device allows them.", look.get("motion") === "less",
        (on) => look.set("motion", on ? "less" : ""));
    } else unavailable(appearance, known("Theme"), "This page only has one look.");

    const spoken = group(page, tr("Language")), client = window.zorroLanguage;
    if (client) {
      const chosen = client.get(), shown = client.choices[client.locale];
      open(spoken, known("Interface language"), chosen ? shown : `${tr("Follow this browser")} · ${shown}`, languages);
    } else unavailable(spoken, known("Interface language"), ONLY_ENGLISH);
    const speech = navigator.language || "en-US";
    row(spoken, known("Speech language"), t("settings.language.speech.about", `Follows your browser: ${speech}.`, { language: speech }));

    const more = group(page, "More");
    open(more, known("Notifications"), "In this browser and on your phone", notifications);
    open(more, known("Keyboard shortcuts"), "What the keys do", shortcuts);
  }

  // ---- Server status ----

  /** HEAD does not run the plugin. Offline says nothing about it. */
  const served = (path) => fetch(path, { method: "HEAD" }).then(({ status }) => status !== 404, () => true);
  /** Tells later whether the page that is drawn now is still there. */
  const visit = () => {
    const mine = turn;
    return () => mine === turn;
  };
  /** Takes note of a part that loads after its page is drawn. It must not fail. */
  const track = (loading) => { settling.push(loading); };
  let servicePages;
  /** These pages are in a file of their own, which is only loaded when one is opened. */
  const service = (name) => async (page) => {
    const here = visit();
    try {
      servicePages ??= (await import("./service-settings.js")).createServicePages(
        { call, optional, served, el, when, group, note, row, open, link, action, visit, track, PLUGIN_OFF, NO_SIGN_INS });
    } catch {
      throw new Error("Couldn’t load this page. Check the connection and try again.");
    }
    if (here()) servicePages[name](page);
  };

  // ---- Browser and computer ----

  const sites = { title: "Allowed websites", async render(page) {
    const { permissions } = await call("/computer/state");
    const box = group(page, "", "Where Zorro may act in its browser without asking each time. You add one when you approve a step.");
    if (!permissions.length) note(box, "None yet.");
    for (const { id, site, taskId, createdAt } of permissions)
      row(box, site, `${taskId ? "For one task only" : "Always"} · since ${when(createdAt)}`,
        action("Revoke", () => call("/computer/revoke", { id }), { again: true, done: `${site} asks again.` }));
  } };
  async function browser(page) {
    const state = await optional("/computer/state");
    const box = group(page, "Zorro’s browser", "A browser of its own, apart from the one you are using.");
    if (!state?.enabled) return unavailable(box, "Browser", state?.problem ?? PLUGIN_OFF);
    const task = state.tasks.find(({ status }) => status === "running");
    row(box, "Status", [
      state.open ? "Open" : "Closed", state.control === "owner" ? "you have control" : "",
      state.pending ? "waiting for you" : "", task ? `working on: ${task.text.slice(0, 120)}` : "",
    ].filter(Boolean).join(" · "), ...(task ? [action("Stop task", () => call("/computer/stop", {}), { again: true, done: "Stopped." })] : []));
    link(box, "Watch or take control", "Sign in to sites, import cookies, see downloads and history", "/computer");
    const privacy = group(page, "Privacy");
    open(privacy, "Allowed websites", `${state.permissions.length} allowed`, sites);
    row(privacy, "Logins and browsing data", "Signs Zorro out of every site.", action("Clear", async () => {
      if (!confirm("Clear all logins and browsing data in Zorro’s browser? Downloads stay.")) return false;
      await call("/computer/clear", {});
    }, { kind: "zs-danger", again: true, done: "Cleared." }));
  }

  async function computer(page) {
    const box = group(page, "Apps on this computer", "What Zorro can do in apps on the computer that runs it. Each has its own rules.");
    const state = await optional("/actions");
    if (state?.capabilities.length) for (const capability of state.capabilities) rule(box, capability);
    else unavailable(box, "App actions", state ? "None are switched on in config.yaml." : PLUGIN_OFF);
    const rest = group(page, "Working environment");
    link(rest, "Workspace commands", "Commands Zorro runs, and those that wait for you", "/workspace");
    link(rest, "Zorro’s browser", "Watch it work or take over", "/computer");
    unavailable(rest, "Control of your screen", "Zorro cannot see your desktop or use its mouse and keyboard.");
  }

  function files(page) {
    const box = group(page, "What Zorro can reach");
    link(box, "Workspace", "Working files that you and Zorro share, with earlier versions and a trash", "/workspace");
    link(box, "Files", "Finished documents. Deleted ones can be restored for 30 days", "/files");
    link(box, "Gallery", "Images that Zorro made and kept", "/gallery");
    unavailable(box, "Other folders on your computer", "Zorro only works in its own workspace. Upload what it needs there, or attach it to a message.");
  }

  // ---- Connectors and channels ----

  async function connectors(page) {
    const state = await optional("/connections/state");
    const box = group(page, "Apps", "Reading happens at once. Anything that changes something in an app asks you first.");
    if (!state) return unavailable(box, "Connected apps", PLUGIN_OFF);
    if (state.warning) note(box, state.warning, true);
    if (!state.apps.length) note(box, "No apps are listed in config.yaml.");
    for (const { toolkit, name, connected, managed, status: condition } of state.apps) {
      const disconnect = action("Disconnect", async () => {
        if (!confirm(`Disconnect ${name}? Zorro loses access until you sign in again.`)) return false;
        await call("/connections/disconnect", { toolkit });
      }, { again: true, done: `${name} is disconnected.` });
      const connect = action(managed ? "Reconnect" : "Connect", async () => {
        const { url } = await call("/connections/connect", { toolkit });
        if (!/^https:\/\//.test(url)) throw new Error("The sign-in address is not valid.");
        // A link rather than a new window, which the browser would block this long after the tap.
        const go = el("a", { className: "zs-button zs-primary", href: url, target: "_blank", rel: "noreferrer", textContent: "Continue to sign in ↗" });
        connect.replaceWith(go);
        go.focus();
      }, { done: "Sign in on the page that opens, then come back here." });
      const usable = condition !== "UNAVAILABLE";
      row(box, name, connected ? "Connected" : !usable ? "Status unknown" : managed ? "Needs a new sign-in" : "Not connected",
        ...(connected ? (managed ? [disconnect] : []) : usable ? [connect] : []));
    }
    link(group(page, "Requests"), "Requests to connected apps", "Review what Zorro wants to change", "/connections");
  }

  async function channels(page) {
    const state = await optional("/api/channels");
    if (!state) return unavailable(group(page), "Messaging channels", PLUGIN_OFF);
    for (const { name, title: label, about, enabled, connected, paused, checkedAt, lastError, owner } of state.channels) {
      const box = group(page, label, about);
      if (!enabled && !connected) {
        open(box, `Connect ${label} first`, "In Connectors", { title: "Connectors", render: connectors });
        continue;
      }
      let input;
      if (name === "telegram") {
        input = el("input", { type: "text", inputMode: "numeric", autocomplete: "off", value: owner, disabled: enabled });
        row(box, "Your numeric Telegram user ID", "Only messages from this account are read.", input);
      }
      toggle(box, `Use ${label}`, [
        paused ? "Paused with proactive messages" : "", checkedAt ? `Last check ${when(checkedAt)}` : "",
      ].filter(Boolean).join(" · "), enabled,
      (on) => call("/api/channels", { channel: name, enabled: on, ...(on && input ? { owner: input.value.trim() } : {}) }),
      { again: true });
      if (lastError) note(box, lastError, true);
    }
    link(group(page, "More"), "Channels page", "The same switches on a page of their own", "/channels");
  }

  // ---- Permissions ----

  const KINDS = { calendar_create: "Create calendar events", reminder_create: "Create reminders", email_draft: "Save email drafts",
    email_send: "Send email", browser_open: "Open web pages", app_open: "Open apps" };
  const kindName = (kind) => KINDS[kind] ?? kind.replaceAll("_", " ");
  const connectorName = (connector) => (connector === "local" ? "This computer" : connector);
  const MODES = { allow: "Allow without asking", ask: "Ask me", deny: "Never" };
  const STRICTNESS = Object.keys(MODES);

  const editRule = (kind, connector) => ({ title: kindName(kind), async render(page) {
    const found = (await call("/actions")).capabilities.find((entry) => entry.kind === kind && entry.connector === connector);
    if (!found) return note(page, "This action is no longer switched on.");
    note(page, `${found.description}${found.available ? "" : " Not available right now."}`);
    const box = group(page, connectorName(connector), "Covers every destination. “Never” also overrides permissions you granted.");
    const modes = Object.entries(MODES).filter(([mode]) => found.standing || mode !== "allow");
    const change = (scope) => async (mode) => {
      const next = { attended: found.attended, unattended: found.unattended, [scope]: mode };
      const alone = scope === "unattended";
      if (mode === "allow" && !confirm(`${kindName(kind)} without asking, for every destination${alone ? ", even in work you did not start" : ""}?`))
        return false;
      // Unattended work cannot be looser than your own requests.
      if (STRICTNESS.indexOf(next.unattended) < STRICTNESS.indexOf(next.attended)) next[alone ? "attended" : "unattended"] = mode;
      await call("/actions/rule", { kind, connector, ...next });
    };
    // Drawn again after a change, because one choice can move the other.
    const again = { again: true };
    row(box, "When you ask for it", "", select(modes, found.attended, change("attended"), again));
    row(box, "In unattended work", "Scheduled tasks and proactive reviews.", select(modes, found.unattended, change("unattended"), again));
    if (!found.standing) note(page, "This kind of action needs your approval every time.");
  } });
  function rule(box, { kind, connector, attended, unattended, available }) {
    open(box, kindName(kind), `${MODES[attended]} · unattended: ${MODES[unattended].toLowerCase()}${available ? "" : " · not available right now"}`,
      editRule(kind, connector));
  }
  const grants = { title: "Permissions you granted", async render(page) {
    const active = (await call("/actions")).permissions.filter((permission) => permission.active);
    const box = group(page, "", "You add one when you approve a request for longer than once.");
    if (!active.length) note(box, "None.");
    for (const { id, scope, kind, connector, task, unattended, expiresAt } of active)
      row(box, scope, [
        kindName(kind), connectorName(connector), task ? "one task only" : "", unattended ? "also unattended" : "",
        expiresAt ? `ends ${when(expiresAt)}` : "no end date",
      ].filter(Boolean).join(" · "), action("Revoke", () => call("/actions/revoke", { id }), { again: true, done: "Revoked." }));
  } };
  async function permissions(page) {
    // Either plugin can be off, or fail, without hiding the other.
    const [state, web] = await Promise.all([optional("/actions"), optional("/computer/state").catch(() => undefined)]);
    if (state) {
      const connectorsFound = new Set(state.capabilities.map(({ connector }) => connector));
      for (const connector of connectorsFound) {
        const box = group(page, connectorName(connector));
        for (const capability of state.capabilities) if (capability.connector === connector) rule(box, capability);
      }
      if (!connectorsFound.size) note(page, "No app actions are switched on in config.yaml.");
      const given = group(page, "Granted");
      open(given, "Permissions you granted", `${state.permissions.filter(({ active }) => active).length} active`, grants);
      const { pendingHours } = state.settings;
      const hours = [...new Set([1, 8, 24, 72, 168, pendingHours])].sort((a, b) => a - b);
      row(given, "Unanswered requests expire after", "", select(
        hours.map((count) => [String(count), count === 1 ? "1 hour" : count % 24 ? `${count} hours` : count === 24 ? "1 day" : `${count / 24} days`]),
        String(pendingHours), (value) => call("/actions/settings", { pendingHours: Number(value) })));
    } else unavailable(group(page, "App actions"), "Rules for app actions", PLUGIN_OFF);
    const other = group(page, "Elsewhere");
    if (web?.enabled) open(other, "Allowed websites", `${web.permissions.length} allowed in Zorro’s browser`, sites);
    link(other, "Waiting for you", "Approve or decline requests", "/desk#actions");
    link(other, "History of changes", "Every change to these rules", "/desk#permissions");
  }

  // ---- Dictation, voice and avatar ----

  const MIC_PROBLEMS = {
    NotAllowedError: `Microphone blocked. Allow it in ${ASK_AT}.`,
    NotFoundError: "No microphone found.",
    OverconstrainedError: "That microphone is no longer connected.",
    NotReadableError: "Another program is using the microphone.",
  };
  /**
   * What listens and speaks now, as window.zorroSpeech in call.js tells it: the owner's own service or the browser. With
   * a `problem` nothing starts. A page without that script only has the browser's speech.
   */
  const speechNow = async () => (await window.zorroSpeech?.engine()) ?? { kind: "browser", offered: false, problem: "" };
  function speechChoice(box, { offered }) {
    const client = window.zorroSpeech;
    if (offered) row(box, "Speech", "What listens and speaks. Changing it stops a dictation or call.",
      select(client.choices, client.choice(), (kind) => leave() ? client.choose(kind) : false, { again: true }));
  }
  /** Shows how loud the chosen microphone is. The test records and sends nothing. */
  function microphone(box) {
    const media = navigator.mediaDevices, client = window.zorroSpeech;
    if (!media?.getUserMedia)
      return unavailable(box, "Microphone test", window.isSecureContext === false ? "The microphone needs an HTTPS address." : "This browser gives pages no microphone.");
    const devices = el("select"), meter = el("meter", { min: 0, max: 1, value: 0 });
    let stop, starting = false, gone = false;
    const fill = async () => {
      const found = (await media.enumerateDevices()).filter(({ kind, deviceId }) => kind === "audioinput" && deviceId && deviceId !== "default");
      const chosen = client ? client.microphone() : devices.value;
      const listed = found.some(({ deviceId }) => deviceId === chosen);
      const choices = [["", "Browser default"], ...found.map(({ deviceId, label }, index) => [deviceId, label || `Microphone ${index + 1}`])];
      // A saved choice stays, also while it is unplugged or the browser does not name microphones yet.
      if (client && chosen && !listed) choices.push([chosen, "Your chosen microphone, not found now"]);
      devices.replaceChildren(...choices.map(option));
      devices.value = client || listed ? chosen : "";
    };
    const end = () => {
      stop?.();
      stop = undefined;
      meter.value = 0;
      button.textContent = "Test";
    };
    const start = async () => {
      if (starting) return;
      starting = true;
      try {
        const stream = await media.getUserMedia({ audio: devices.value ? { deviceId: { exact: devices.value } } : true });
        const release = () => { for (const track of stream.getTracks()) track.stop(); };
        if (gone) return release(); // the page was left while the browser asked
        let audio, frame;
        stop = () => {
          cancelAnimationFrame(frame);
          release();
          void audio?.close().catch(() => {});
        };
        try {
          audio = new AudioContext();
          const analyser = audio.createAnalyser(), samples = new Uint8Array(analyser.fftSize);
          audio.createMediaStreamSource(stream).connect(analyser);
          const draw = () => {
            analyser.getByteTimeDomainData(samples);
            meter.value = Math.min(1, samples.reduce((peak, sample) => Math.max(peak, Math.abs(sample - 128)), 0) / 64);
            frame = requestAnimationFrame(draw);
          };
          draw();
        } catch (error) {
          end();
          throw error;
        }
        button.textContent = "Stop";
        await fill().catch(() => {}); // the names are only known once the microphone is allowed
      } catch (error) {
        throw new Error(MIC_PROBLEMS[error.name] ?? "The microphone could not be opened.");
      } finally {
        starting = false;
      }
    };
    const button = el("button", { type: "button", className: "zs-button", textContent: "Test" });
    button.onclick = () => (stop ? (end(), say("")) : run(button, start, { done: "Speak: the bar should move." }));
    devices.onchange = () => {
      client?.setMicrophone(devices.value);
      if (!stop) return client && say(tr("Saved."));
      end();
      return run(devices, start, { done: "Speak: the bar should move." });
    };
    row(box, "Microphone", client
      ? "For calls, and for dictation with your own speech service. The browser’s speech recognition uses the one the browser picked for this site."
      : "Which one to test here. Dictation uses the one your browser picked for this site, so change it in the browser’s site settings.", devices);
    row(box, "Microphone test", "Shows how loud it is. Nothing is recorded or sent.", meter, button);
    cleanups.push(() => {
      gone = true;
      end();
    });
    fill().catch(() => {});
    const changed = () => { fill().catch(() => {}); };
    media.addEventListener?.("devicechange", changed);
    cleanups.push(() => media.removeEventListener?.("devicechange", changed));
  }
  async function dictation(page) {
    const here = visit(), speech = await speechNow();
    if (!here()) return;
    const box = group(page, "Speech to text"), own = speech.kind === "local";
    speechChoice(box, speech);
    if (speech.problem) unavailable(box, "Dictation", speech.problem);
    else if (own) row(box, "Dictation", "Tap the microphone next to the message box. The recording goes to Zorro, which passes it to your own speech service. The words appear when you stop speaking.");
    else if (window.SpeechRecognition ?? window.webkitSpeechRecognition)
      row(box, "Dictation", `Tap the microphone next to the message box. Your browser turns speech in ${navigator.language || "en-US"} into text, and may send the audio to its maker.`);
    else unavailable(box, "Dictation", "This browser has no speech recognition, and Zorro has no speech service of its own in use. Your keyboard’s dictation key may work.");
    const consent = own ? VOICE.localConsent : VOICE.consent;
    if (local.get(consent))
      row(box, "Microphone question", own ? "You agreed to dictation with your own speech service." : "You agreed to speech recognition in this browser.",
        action("Ask me again", () => local.set(consent, ""), { again: true, done: "Zorro asks before the next dictation." }));
    microphone(group(page, "Microphone"));
    unavailable(group(page, "Everywhere on your computer"), "Push to talk", "Dictation only starts while Zorro is in front, in the browser and in the desktop app.");
  }

  const language = (tag) => tag.toLowerCase().split(/[-_]/)[0];
  /** Tells voice.js on this page, whose own panel then shows the same. */
  function tellVoice(id, value, event) {
    const control = document.getElementById(id);
    if (!control) return;
    control.value = value;
    control.dispatchEvent(new Event(event, { bubbles: true }));
  }
  function setVoice(uri) {
    tellVoice("voice-pick", uri, "change");
    local.set(VOICE.voice, uri);
  }
  function setRate(rate) {
    tellVoice("voice-rate", rate || "1", "input");
    local.set(VOICE.rate, rate);
  }
  /** The speed, which both ways of speaking share. */
  function speed(box) {
    const rate = el("input", { type: "range", min: "0.7", max: "1.6", step: "0.1" }), output = el("output");
    rate.value = local.get(VOICE.rate) || "1";
    const showRate = () => { output.textContent = `${Number(rate.value).toFixed(1)}×`; };
    showRate();
    rate.oninput = () => {
      setRate(rate.value);
      showRate();
    };
    row(box, "Speed", "", rate, output);
    return rate;
  }
  const SAMPLE = "Hi, this is how I sound.";
  async function ownVoice(box, here) {
    const client = window.zorroSpeech, { voices, problem } = await client.voices();
    if (!here()) return;
    const chosen = client.voice();
    const choices = [["", "The service’s usual voice"], ...voices.map(({ id, name, lang }) => [id, lang ? `${name} (${lang})` : name])];
    if (chosen && !voices.some(({ id }) => id === chosen)) choices.push([chosen, "Your chosen voice, not listed now"]);
    if (problem) note(box, problem, true);
    row(box, "Voice", "Of your own speech service.", select(choices, chosen, (id) => client.setVoice(id)));
    speed(box);
    let sound;
    row(box, "Preview", "Says one sentence.", action("Preview", () => {
      client.unlock(); // browsers only allow sound from within the tap
      sound?.stop();
      sound = client.speak(SAMPLE, (trouble) => { if (trouble && here()) say(trouble, true); });
    }, { done: "" }));
    cleanups.push(() => sound?.stop());
  }
  async function voice(page) {
    const here = visit(), speech = await speechNow();
    if (!here()) return;
    const box = group(page, "Voice", "Reads replies aloud in live voice and calls. Kept in this browser.");
    speechChoice(box, speech);
    if (speech.problem) unavailable(box, "Voice", speech.problem);
    else if (speech.kind === "local") await ownVoice(box, here);
    else browserVoice(box);
    if (!here()) return;
    const avatar = group(page, "Avatar");
    if (window.zorroCall) toggle(avatar, "Animate during calls", "The avatar pulses when Zorro listens or speaks. Reduced motion takes precedence.",
      window.zorroCallMotion() !== "off", (on) => {
        local.set("zorro.voice.motion", on ? "on" : "off");
        window.dispatchEvent(new CustomEvent("zorro-call-motion"));
      });
    const profile = await optional("/preferences/state");
    if (!here()) return;
    if (!profile?.avatar || !window.zorroAvatar || typeof createImageBitmap !== "function")
      return unavailable(avatar, "Picture", "Requires the preferences plugin and image support in this app.");
    pictureEditor(avatar, profile.avatar, here);
  }
  /** Draw the middle square locally. Only its RGBA pixels go to the owner's backend, on Save. */
  function pictureEditor(box, info, here) {
    const { side } = info, limit = 12 * 1024 * 1024;
    const input = el("input", { type: "file", accept: "image/png,image/jpeg,image/webp", hidden: true, "aria-label": "Choose avatar file" });
    const current = el("img", { className: "zs-avatar", alt: "Current avatar", src: window.zorroAvatar.url(info.version) });
    const preview = el("canvas", { className: "zs-avatar", width: side, height: side, hidden: true, "aria-label": "New avatar preview" });
    const choose = action("Choose picture", () => { input.click(); }, { done: "" });
    const reset = action("Use default", () => update(null));
    const save = action("Save picture", () => {
      const pixels = preview.getContext("2d").getImageData(0, 0, side, side).data;
      let binary = "";
      for (let i = 0; i < pixels.length; i += 8192) binary += String.fromCharCode(...pixels.subarray(i, i + 8192));
      return update(btoa(binary));
    }, { kind: "primary" });
    const discard = action("Cancel", () => { showPreview(false); choose.focus(); }, { done: "" });
    function showPreview(editing) {
      preview.hidden = save.hidden = discard.hidden = !editing;
      current.hidden = editing;
      reset.hidden = editing || (!info.version && !info.warning);
      unsaved = () => !preview.hidden;
    }
    async function update(pixels) {
      choose.disabled = discard.disabled = true;
      try {
        const saved = await call("/identity/avatar", { version: info.version, pixels });
        window.zorroAvatar.set(saved.version);
        if (!here()) return;
        info = saved;
        current.src = window.zorroAvatar.url(info.version);
        warning.hidden = true;
        showPreview(false);
        choose.focus();
      } finally {
        choose.disabled = discard.disabled = false;
      }
    }
    input.onchange = async () => {
      const file = input.files?.[0];
      input.value = "";
      if (!file) return;
      if (!["image/png", "image/jpeg", "image/webp"].includes(file.type) || file.size > limit)
        return say("Choose a PNG, JPEG or WebP up to 12 MB.", true);
      choose.disabled = save.disabled = reset.disabled = discard.disabled = true;
      let image;
      try {
        image = await createImageBitmap(file);
        if (!here()) return;
        const { width, height } = image, edge = Math.min(width, height);
        const context = preview.getContext("2d");
        context.clearRect(0, 0, side, side);
        context.drawImage(image, (width - edge) / 2, (height - edge) / 2, edge, edge, 0, 0, side, side);
        showPreview(true);
        say("Preview only. Save to use this picture on your devices.");
      } catch {
        if (here()) say("Couldn’t read that picture. Choose another file.", true);
      } finally {
        image?.close();
        choose.disabled = save.disabled = reset.disabled = discard.disabled = false;
      }
    };
    const warning = el("p", { className: "zs-note zs-bad", hidden: !info.warning, textContent: info.warning ?? "" });
    box.append(input, warning);
    row(box, "Picture", "Choose a PNG, JPEG or WebP up to 12 MB. Only the square preview is saved on your server.",
      current, preview, choose, save, discard, reset);
    showPreview(false);
  }
  function browserVoice(box) {
    const synth = "SpeechSynthesisUtterance" in window ? window.speechSynthesis : undefined;
    if (synth) {
      const mine = new Set([navigator.language || "en-US", ...(navigator.languages ?? [])].map(language));
      const voices = el("select");
      const fill = () => {
        const groups = { "On this device": [], "On this device, other languages": [], "Online: replies are sent to the voice’s provider": [] };
        const [near, far, online] = Object.values(groups), found = synth.getVoices();
        for (const entry of found) (!entry.localService ? online : mine.has(language(entry.lang)) ? near : far).push(entry);
        voices.replaceChildren(option(["", "Automatic, on this device"]), ...Object.entries(groups).filter(([, members]) => members.length)
          .map(([label, members]) => el("optgroup", { label }, ...members.map((entry) => option([entry.voiceURI, `${entry.name} (${entry.lang})`])))));
        const chosen = local.get(VOICE.voice);
        voices.value = found.some((entry) => entry.voiceURI === chosen) ? chosen : "";
      };
      fill();
      voices.onchange = () => {
        setVoice(voices.value);
        say(tr("Saved."));
      };
      synth.addEventListener?.("voiceschanged", fill);
      cleanups.push(() => synth.removeEventListener?.("voiceschanged", fill));
      row(box, "Voice", "", voices);
      const rate = speed(box);
      const preview = action("Preview", () => {
        const found = synth.getVoices();
        const chosen = found.find((entry) => entry.voiceURI === voices.value)
          ?? found.find((entry) => entry.localService && mine.has(language(entry.lang)));
        // An online voice is only ever used when it was chosen.
        if (found.length && !chosen) throw new Error("No voice for your language on this device. Pick one from the list.");
        const utterance = new SpeechSynthesisUtterance(SAMPLE);
        if (chosen) Object.assign(utterance, { voice: chosen, lang: chosen.lang });
        utterance.rate = Number(rate.value);
        synth.cancel();
        synth.speak(utterance);
        cleanups.push(() => synth.cancel());
      }, { done: "" });
      row(box, "Preview", "Says one sentence.", preview);
    } else unavailable(box, "Voice", "This browser cannot speak.");
  }

  // ---- What Zorro cannot do ----

  function wallet(page) {
    const box = group(page);
    unavailable(box, "Wallet and payments", "Zorro stores no cards and cannot pay. At a checkout you take over the browser and enter the details yourself.");
    link(box, "Take over the browser", "For a checkout or a card form", "/computer");
  }
  function passwords(page) {
    const box = group(page);
    unavailable(box, "Saved passwords", "Zorro has no password store. Never type a password into a chat.");
    link(box, "Sign in to a site yourself", "Take over Zorro’s browser and type it there. The site stays signed in, and Zorro never fills in passwords", "/computer");
    open(box, "Connected apps", "Sign-ins for apps such as Gmail are held by Composio", { title: "Connectors", render: connectors });
  }

  // ---- Devices, data, help and log out ----

  function reset() {
    if (!confirm("Forget the appearance, language, voice, notification and shortcut choices in this browser?")) return false;
    for (const key of [VOICE.notify, VOICE.consent, VOICE.localConsent, SHORTCUT]) local.set(key, "");
    window.zorroAppearance?.reset();
    window.zorroLanguage?.set("");
    const client = window.zorroSpeech;
    client?.choose("");
    client?.setVoice("");
    client?.setMicrophone("");
    setVoice("");
    setRate("");
  }
  /** Ends sign-ins, after asking. The app wants the confirmation in the request too. */
  async function signOut(question, target) {
    if (!confirm(`${question} Open streams, uploads and downloads there stop at once.`)) return false;
    try {
      const { signedOut } = await call("/devices/revoke", { ...target, confirm: true });
      if (!signedOut) return;
    } catch (error) {
      if (error.status !== 404) throw error;
      if (error.message === PLUGIN_OFF) throw new Error(NO_SIGN_INS); // the route itself is missing
      return; // it was signed out meanwhile, so only the list is old
    }
    dialog.close();
    location.assign("/"); // this device was signed out, so the sign-in page comes
    return false;
  }
  /** Who is signed in. The app keeps the list; a failure here leaves the rest of the page alone. */
  async function signIns(box) {
    const label = "Signed-in devices";
    const refresh = (name) => action(name, () => {}, { again: true, done: "" });
    let found;
    try {
      found = await optional("/devices/data");
      if (found && !Array.isArray(found.devices)) throw new Error("Zorro answered in a form that this page does not know.");
    } catch (error) {
      row(box, label, "The list could not be read.", refresh("Read again"));
      return note(box, error.message, true);
    }
    if (!found) return unavailable(box, label, NO_SIGN_INS);
    if (!found.remote) return row(box, label, "None. Zorro runs in local mode: only this computer can open it, and nobody signs in.");
    row(box, label, `${found.devices.length} signed in. Whoever has the access key can sign in again, so change the key if it is no longer secret.`, refresh("Refresh"));
    for (const { id, label: name, current, signedIn, lastRequest, expires } of found.devices)
      row(box, current ? `${name} (this device)` : name, `Signed in ${when(signedIn)} · last request ${when(lastRequest)} · ends ${when(expires)}`,
        action("Sign out", () => signOut(current ? "Sign out this device?" : `Sign out ${name}, signed in ${when(signedIn)}?`, { id }),
          { kind: "zs-danger", again: true, done: `${name} is signed out.` }));
    if (found.devices.some(({ current }) => !current))
      row(box, "All other devices", "This one stays signed in.", action("Sign out others", () => signOut("Sign out every device but this one?", { scope: "others" }),
        { kind: "zs-danger", again: true, done: "The other devices are signed out." }));
    link(box, "Devices page", "The same list on a page of its own, where you can also sign out everywhere", "/devices");
  }
  async function devices(page) {
    const here = group(page, "This device");
    row(here, "Browser", [
      navigator.userAgentData?.platform || navigator.platform || "Unknown system",
      window.isSecureContext === false ? "not a secure address: no microphone or notifications" : "secure address",
    ].join(" · "));
    row(here, "Choices kept in this browser", "Appearance, language, voice, notifications and shortcuts.",
      action("Reset", reset, { kind: "zs-danger", again: true, done: "Back to the defaults." }));
    link(group(page, "Managed machines"), "Machines", "Review and approve commands, and see results for each machine", "/machines");
    const signed = group(page, "Sign-ins"), phone = group(page, "Phone");
    row(group(page, "Apps"), "Desktop and phone apps", "Both are optional and show this same interface. The desktop app opens Zorro on this computer or at its HTTPS address. The phone app needs remote mode, with an HTTPS address. You build them from the desktop and mobile folders of the project. Their READMEs have the steps.");
    await Promise.all([signIns(signed), phoneAlerts(phone).catch((error) => note(phone, error.message, true))]);
  }

  const CHAT_EXPORT = "/threads/export", MEMORY_EXPORT = "/knowledge/export";
  /**
   * Downloads a file through a plain link to its address, which needs the sign-in like every other. A file made in this
   * page could not leave the phone app. Nothing is read before the owner agrees. A link cannot say why it failed, so
   * the server is asked first. `check` gets what it answered, and returns false when there is nothing to download.
   */
  async function download(path, question, check) {
    const here = visit();
    if (!confirm(question)) return false;
    const found = await call(path, undefined, !check);
    if (!here() || check?.(found) === false) return false; // the page was left, or there is no file
    // The server names the file. With `download`, a late failure does not replace this page either.
    el("a", { href: path, download: "" }).click();
  }
  function hasMemory(found) {
    const { version, files } = found ?? {};
    if (version !== 1 || Object.keys(found).length !== 2 || !Array.isArray(files) ||
      !files.every((file) => typeof file?.path === "string" && typeof file.text === "string" && Object.keys(file).length === 2))
      throw new Error(t("settings.memory.odd", "Zorro answered in a form that this page does not know. Nothing was downloaded."));
    if (!files.length) say(t("settings.memory.empty", "There are no memory files to download yet."));
    return files.length > 0;
  }
  const downloadChats = () => download(CHAT_EXPORT, "Download your chats to this device? The file has all messages of every chat you have not deleted, also archived ones, but no attachments. It is not encrypted: anyone who opens it can read your chats. Zorro gives it to this browser and sends it nowhere else.");
  const downloadMemory = () => download(MEMORY_EXPORT, t("settings.memory.confirm", "Download Zorro’s memory to this device? The file has the text of the dated memory files, USER.md and MEMORY.md, but no chats or attachments. It is not encrypted: anyone who opens it can read what Zorro remembers about you. Zorro gives it to this browser and sends it nowhere else."), hasMemory);
  function data(page) {
    const own = group(page, "Your data"), here = visit();
    // The browser or the app can still cancel or refuse to save the file, and the page is not told.
    const done = tr("Download requested. Check your downloads.");
    const file = (label, about, path, work) => {
      const node = row(own, label, about, action(tr("Download"), work, { done }));
      track(served(path).then((there) => {
        if (!there && here()) node.replaceWith(unavailable(el("div"), label, PLUGIN_OFF));
      }));
    };
    file("Download chats", "All messages as one JSON file, without attachments.", CHAT_EXPORT, downloadChats);
    file(known("Download memory"),
      t("settings.memory.about", "The dated memory files, USER.md and MEMORY.md, as one JSON file. No chats."), MEMORY_EXPORT, downloadMemory);
    row(own, known("Deleted chats"), t("settings.deleted.about", "Deleting a chat takes it out of every list and search. Its records can stay in the database on the computer that runs Zorro, and in backups. Zorro also keeps what it learned from the chat, until you forget those facts in Knowledge."));
    link(own, "Knowledge", "What Zorro learned from your messages, in files on the computer that runs it. Correct or forget facts, pause learning, or edit the files", "/knowledge");
    link(own, "Import from another assistant", "Paste what it knows about you, then choose which facts to keep", "/import-memory");
    link(own, "Reflections and skills", "What Zorro concluded from your conversations, and workflows it can use again", "/desk#reflections");
    link(own, "Files and trash", "Restore a document, or delete it for good", "/files");
    const browsing = group(page, "Browsing");
    open(browsing, "Zorro’s browser", "Clear its logins and browsing data", { title: "Browser", render: browser });
    const all = group(page, "Everything");
    unavailable(all, "Backup and restore from here", "On the computer that runs Zorro, stop it and use npm run backup and npm run restore. The README has the steps.");
  }

  function draft(text) {
    dialog.close();
    if (typeof window.zorroDraft === "function") return window.zorroDraft(text);
    try {
      sessionStorage.setItem("zorro:draft", text);
    } catch {
      // Storage is blocked: the chat opens without the draft.
    }
    location.assign("/");
  }
  function help(page) {
    const box = group(page), none = "This installation has no help pages. The README explains the setup.";
    link(box, "Guide and problem report", "How things work, and a report that only you copy or save", "/help", none);
    row(box, "Ask Zorro", "Puts a question in the message box. You send it.",
      action("Write a question", () => draft("How do I "), { done: "" }));
    open(box, known("Keyboard shortcuts"), "What the keys do", shortcuts);
    link(box, "Activity", "What Zorro did in the background", "/desk#activity");
    link(box, "Feedback", "Rate messages Zorro sent by itself", "/feedback");
    row(box, "Connection", "Whether Zorro answers this browser.",
      action("Check", () => call("/health"), { done: "Zorro answers." }));
    unavailable(box, "Support team", "You run Zorro yourself, so there is nobody to write to.");
  }

  function logout(page) {
    const box = group(page);
    if (location.protocol !== "https:")
      return unavailable(box, known("Log out"), "There is no sign-in at this address: only this computer can open it.");
    // A real form post, so the server can end the session and lead back to the sign-in page.
    const button = el("button", { type: "submit", className: "zs-button zs-danger", textContent: tr("Log out") });
    row(box, "This browser", "Work that is running goes on. Other devices stay signed in.",
      el("form", { action: "/logout", method: "post" }, button));
    open(box, "Other devices", "See who is signed in, and sign them out", { title: "Devices", render: devices });
  }

  // ---- Categories and search ----

  /** `finds` lists the settings that search knows: label, other words for it, and the page it is on. */
  const CATEGORIES = [
    { id: "general", label: "General", render: general,
      pages: { name: editName, personality: editPersona, model: editModel, language: languages, notifications, shortcuts },
      finds: [["Name", "profile rename assistant", "name"], ["Personality", "profile persona tone style answer language", "personality"],
        ["Model and thinking", "llm provider reasoning", "model"], ["Theme", "appearance dark light mode colour color"],
        ["Accent colour", "appearance color highlight blue green purple orange pink"],
        ["Text size", "appearance font zoom larger"], ["Reduce motion", "appearance animation accessibility"],
        ["Interface language", "translation locale english spanish español french français"], ["Notifications", "alerts push", "notifications"],
        ["Proactive messages", "quiet pause interrupt initiative", "notifications"],
        ["Keyboard shortcuts", "keys hotkeys", "shortcuts"]] },
    { id: "status", label: "Server status", render: service("overview"),
      pages: { usage: { title: "Usage and limits", render: service("usage") }, diagnostics: { title: "Diagnostics", render: service("diagnostics") } },
      finds: [["Server health", "online model database disk uptime check"], ["Long-term memory", "facts markdown files learning ready"],
        ["Diagnostics", "debug troubleshoot fault report plugins process version", "diagnostics"], ["Usage and limits", "tokens cost price context maximum", "usage"],
        ["Waiting for your approval", "approvals requests count"], ["Page watches", "stale fresh failing"], ["Voice service", "speech ready"],
        ["Image service", "render pictures ready"], ["Triggers from Composio", "webhook delivery gmail calendar"],
        ["Phone alert delivery", "ntfy sent"]] },
    { id: "browser", label: "Browser", render: browser, pages: { sites },
      finds: [["Allowed websites", "permissions sites revoke", "sites"], ["Logins and browsing data", "cookies clear history privacy"],
        ["Watch or take control", "live takeover import cookies"]] },
    { id: "connectors", label: "Connectors", render: connectors,
      finds: [["Requests to connected apps", "gmail google calendar composio integrations connections approve"]] },
    { id: "computer", label: "Computer use", render: computer,
      finds: [["App actions", "calendar reminders email open apps"], ["Workspace commands", "shell terminal"],
        ["Control of your screen", "desktop mouse keyboard"]] },
    { id: "files", label: "File system", render: files,
      finds: [["Workspace", "folder upload trash versions"], ["Files", "documents library"], ["Gallery", "images pictures media"], ["Other folders on your computer", "access disk"]] },
    { id: "dictation", label: "Dictation", render: dictation,
      finds: [["Dictation", "speech to text transcription"], ["Microphone", "input device audio"], ["Microphone test", "level mic"],
        ["Push to talk", "global shortcut"]] },
    { id: "wallet", label: "Wallet", render: wallet, finds: [["Wallet and payments", "card pay purchase money"]] },
    { id: "passwords", label: "Passwords", render: passwords, finds: [["Saved passwords", "credentials logins secrets keys"]] },
    { id: "permissions", label: "Permissions", render: permissions, pages: { grants },
      finds: [["Permissions you granted", "always allow revoke standing", "grants"], ["Unanswered requests expire after", "pending hours approval"],
        ["Waiting for you", "approve deny actions"], ["History of changes", "audit log"]] },
    { id: "channels", label: "Messaging channels", render: channels, finds: [["Channels page", "telegram gmail calendar messages"]] },
    { id: "devices", label: "Devices", render: devices,
      finds: [["Choices kept in this browser", "reset defaults"], ["Phone alerts", "ntfy push mobile"], ["Signed-in devices", "sessions sign out revoke"],
        ["Machines", "ssh remote hosts command approval mac windows linux nas"], ["Desktop and phone apps", "install electron ios android client"]] },
    { id: "data", label: "Data controls", render: data,
      finds: [["Download chats", "export history json"], ["Download memory", "export facts copy json user.md memory.md"],
        ["Deleted chats", "delete erase remove privacy database"], ["Knowledge", "memory facts forget learning pause markdown user.md memory.md"], ["Files and trash", "delete restore"],
        ["Backup and restore from here", "archive move host"], ["Import from another assistant", "migrate memory facts paste"]] },
    { id: "voice", label: "Voice and avatar", render: voice,
      finds: [["Voice", "speak read aloud sound"], ["Speed", "rate faster slower"], ["Preview", "listen"], ["Picture", "avatar image"], ["Animate during calls", "pulse motion"]] },
    { id: "help", label: "Help & support", render: help,
      finds: [["Guide and problem report", "help pages manual documentation bug issue"], ["Ask Zorro", "question how"],
        ["Connection", "status health online"], ["Activity", "background"]] },
    { id: "logout", label: "Log out", render: logout, finds: [["This browser", "sign out session"]] },
  ];
  /** Other names that links may use, and settings that are part of a larger page. */
  const ALIASES = { profile: "general", appearance: "general", language: "general", settings: "general", preferences: "general",
    persona: "general/personality", personality: "general/personality", model: "general/model", notifications: "general/notifications",
    shortcuts: "general/shortcuts", keyboard: "general/shortcuts", health: "status", server: "status", operations: "status",
    usage: "status/usage", limits: "status/usage", diagnostics: "status/diagnostics", memory: "data", knowledge: "data", connections: "connectors", "computer-use": "computer",
    "file-system": "files", filesystem: "files", workspace: "files", microphone: "dictation", payments: "wallet",
    "messaging-channels": "channels", messaging: "channels", "data-controls": "data", privacy: "data", avatar: "voice",
    "voice-avatar": "voice", support: "help", "help-support": "help", signout: "logout", "log-out": "logout" };
  function find(route) {
    const asked = route.trim().toLowerCase().replace(/[\s_]+/g, "-");
    const [id, page] = (Object.hasOwn(ALIASES, asked) ? ALIASES[asked] : asked).split("/");
    const category = CATEGORIES.find((entry) => entry.id === id || entry.label.toLowerCase().replaceAll(" ", "-") === id);
    return { category: category ?? CATEGORIES[0], page };
  }

  function filter() {
    const query = search.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    list.hidden = query.length > 0;
    results.hidden = !query.length;
    picked = undefined;
    if (!query.length) return results.replaceChildren();
    const hit = (text) => query.every((word) => text.toLowerCase().includes(word));
    const pick = (category, label, page) => {
      const node = el("button", { type: "button", onclick: () => {
        picked = node;
        return go(category, page, label);
      } }, tr(label ?? category.label), label ? el("small", { textContent: tr(category.label) }) : undefined);
      return node;
    };
    // The English words find a setting in every language, because not all of them are translated.
    const both = (text) => `${text} ${tr(text)}`;
    const found = CATEGORIES.flatMap((category) => [
      ...(hit(both(category.label)) ? [pick(category)] : []),
      ...category.finds.filter(([label, more]) => hit(`${both(label)} ${more} ${both(category.label)}`))
        .map(([label, , page]) => pick(category, label, page)),
    ]);
    const count = found.length;
    results.replaceChildren(el("p", { className: "zs-note", role: "status",
      textContent: count ? t("settings.found", `${count} found`, { count }) : tr("No settings found.") }), ...found);
  }

  const CSS = `
    #zorro-settings { color-scheme: dark; --zs-bg: #0f0f11; --zs-side: #161619; --zs-card: #1c1c20; --zs-raised: #2a2a30;
      --zs-line: #2e2e34; --zs-fg: #ededf0; --zs-dim: #a0a0aa; --zs-blue: #1f6feb; --zs-link: #79b0ff; --zs-bad: #ff8f85;
      width: min(960px, calc(100vw - 48px)); height: min(700px, calc(100dvh - 48px)); max-width: none; max-height: none;
      margin: auto; padding: 0; border: 1px solid var(--zs-line); border-radius: 20px; overflow: hidden;
      background: var(--zs-bg); color: var(--zs-fg); font: 15px/1.45 system-ui, sans-serif; }
    #zorro-settings[open] { display: grid; grid-template-columns: 240px minmax(0, 1fr); grid-template-rows: minmax(0, 1fr); }
    #zorro-settings::backdrop { background: rgb(0 0 0 / .6); }
    #zorro-settings * { box-sizing: border-box; }
    #zorro-settings [hidden] { display: none !important; }
    #zorro-settings :is(h2, h3, p, form, section) { margin: 0; padding: 0; border: 0; background: none; max-width: none; }
    #zorro-settings :is(button, input, select, textarea) { margin: 0; font: inherit; color: inherit; }
    #zorro-settings button { align-self: auto; border: 0; background: none; cursor: pointer; }
    #zorro-settings :focus-visible { outline: 2px solid var(--zs-link); outline-offset: 1px; }
    #zorro-settings h2:focus { outline: none; }
    #zorro-settings [aria-busy=true] { opacity: .55; cursor: progress; }

    #zorro-settings .zs-side { display: flex; flex-direction: column; min-height: 0; background: var(--zs-side); border-right: 1px solid var(--zs-line); }
    #zorro-settings .zs-side > strong { padding: 20px 20px 12px; font-size: 17px; }
    #zorro-settings .zs-side input { width: auto; min-height: 38px; margin: 0 12px 10px; padding: 0 12px; border: 1px solid var(--zs-line);
      border-radius: 10px; background: var(--zs-bg); }
    #zorro-settings .zs-list { flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding: 0 12px 16px; }
    #zorro-settings .zs-list button { display: block; width: 100%; min-height: 38px; padding: 8px 12px; border-radius: 10px; text-align: left; font-weight: 400; }
    #zorro-settings .zs-list button:hover { background: var(--zs-card); }
    #zorro-settings .zs-list button[aria-current] { background: var(--zs-raised); font-weight: 600; }
    #zorro-settings .zs-list small { display: block; }

    #zorro-settings .zs-main { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
    #zorro-settings .zs-head { display: flex; align-items: center; gap: 8px; flex: none; min-height: 64px; padding: 10px 64px 10px 24px; }
    #zorro-settings .zs-head h2 { flex: 1; min-width: 0; font: 600 19px/1.3 system-ui, sans-serif; letter-spacing: 0; overflow-wrap: anywhere; }
    #zorro-settings .zs-icon { flex: none; width: 40px; height: 40px; min-height: 0; padding: 0; border-radius: 50%; font-size: 20px; }
    #zorro-settings .zs-icon:hover { background: var(--zs-raised); }
    #zorro-settings .zs-back { margin-left: -10px; } #zorro-settings .zs-root { display: none; }
    #zorro-settings .zs-close { position: absolute; top: 12px; right: 14px; z-index: 1; }
    #zorro-settings .zs-status { flex: none; padding: 0 24px; font-size: 14px; color: var(--zs-dim); }
    #zorro-settings .zs-status:not(:empty) { padding-bottom: 10px; }
    #zorro-settings .zs-body { flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding: 4px 24px calc(28px + env(safe-area-inset-bottom)); }

    #zorro-settings section { margin-bottom: 26px; }
    #zorro-settings h3 { margin-bottom: 8px; font: 600 14px/1.4 system-ui, sans-serif; color: var(--zs-dim); letter-spacing: 0; }
    #zorro-settings .zs-note, #zorro-settings small { display: block; margin: 0; font-size: 13.5px; color: var(--zs-dim); overflow-wrap: anywhere; white-space: normal; }
    #zorro-settings .zs-note { margin-bottom: 10px; }
    #zorro-settings .zs-group { border-radius: 14px; background: var(--zs-card); overflow: hidden; }
    #zorro-settings .zs-group > .zs-note { margin: 0; padding: 14px 16px; }
    #zorro-settings .zs-bad { color: var(--zs-bad); }
    #zorro-settings .zs-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; width: 100%; min-height: 56px; padding: 10px 16px;
      border-radius: 0; color: inherit; text-align: left; text-decoration: none; }
    #zorro-settings .zs-row + .zs-row { border-top: 1px solid var(--zs-line); }
    #zorro-settings .zs-avatar { width: 56px; height: 56px; border-radius: 50%; object-fit: cover; }
    #zorro-settings .zs-open { flex-wrap: nowrap; font-weight: 400; }
    #zorro-settings .zs-open:hover { background: var(--zs-raised); }
    #zorro-settings .zs-text { flex: 1 1 200px; min-width: 0; overflow-wrap: anywhere; }
    #zorro-settings .zs-text b { display: block; font-weight: 500; }
    #zorro-settings .zs-off .zs-text b { color: var(--zs-dim); }
    #zorro-settings .zs-chevron { color: var(--zs-dim); font-size: 18px; }
    #zorro-settings .zs-check { flex: none; color: var(--zs-link); font-size: 18px; } #zorro-settings [aria-current=true] .zs-text b { font-weight: 650; }
    #zorro-settings .zs-badge { padding: 2px 10px; border: 1px solid var(--zs-line); border-radius: 20px; font-size: 12.5px; color: var(--zs-dim); }
    #zorro-settings .zs-found { box-shadow: inset 0 0 0 2px var(--zs-blue); }
    #zorro-settings .zs-button { display: inline-block; min-height: 36px; padding: 7px 14px; border-radius: 10px; background: var(--zs-raised);
      color: var(--zs-link); font-size: 14px; font-weight: 550; text-decoration: none; }
    #zorro-settings .zs-primary { background: var(--zs-blue); color: #fff; }
    #zorro-settings .zs-danger { color: var(--zs-bad); }
    #zorro-settings .zs-button:hover { filter: brightness(1.15); } #zorro-settings .zs-button:disabled { opacity: .5; cursor: default; filter: none; }
    #zorro-settings .zs-switch { flex: none; position: relative; width: 46px; height: 28px; min-height: 0; padding: 0; border-radius: 14px; background: #4a4a52; }
    #zorro-settings .zs-switch::before { content: ""; position: absolute; top: 3px; left: 3px; width: 22px; height: 22px; border-radius: 50%; background: #fff; }
    #zorro-settings .zs-switch[aria-checked=true] { background: var(--zs-blue); }
    #zorro-settings .zs-switch[aria-checked=true]::before { left: 21px; }
    #zorro-settings .zs-body :is(select, textarea, input:not([type=range])) { min-height: 38px; max-width: 100%; padding: 7px 10px;
      border: 1px solid var(--zs-line); border-radius: 10px; background: var(--zs-bg); }
    #zorro-settings .zs-row :is(select, input) { flex: 0 1 230px; width: auto; min-width: 0; }
    #zorro-settings input[type=range] { padding: 0; border: 0; background: none; accent-color: var(--zs-blue); }
    #zorro-settings meter { width: 130px; }
    #zorro-settings .zs-field { margin-bottom: 18px; } #zorro-settings .zs-field label { display: block; margin: 0 0 6px; font-size: 15px; font-weight: 500; color: inherit; }
    #zorro-settings .zs-field :is(input, select, textarea) { display: block; width: 100%; margin-bottom: 6px; }
    #zorro-settings textarea { resize: vertical; max-height: none; }
    #zorro-settings kbd { display: inline-block; min-width: 28px; margin-left: 6px; padding: 3px 8px; border: 1px solid var(--zs-line); border-radius: 7px;
      background: var(--zs-raised); font: 13px system-ui, sans-serif; text-align: center; }

    @media (max-width: 720px) {
      #zorro-settings { width: 100vw; height: 100dvh; border: 0; border-radius: 0; }
      #zorro-settings[open] { grid-template-columns: minmax(0, 1fr); }
      #zorro-settings[data-view=list] .zs-main, #zorro-settings[data-view=page] .zs-side { display: none; }
      #zorro-settings .zs-side { border: 0; padding-top: env(safe-area-inset-top); }
      #zorro-settings .zs-list button { min-height: 46px; } #zorro-settings .zs-root { display: block; }
      #zorro-settings .zs-head { padding: calc(10px + env(safe-area-inset-top)) 64px 10px 16px; }
      #zorro-settings .zs-icon { width: 44px; height: 44px; } #zorro-settings .zs-close { top: calc(10px + env(safe-area-inset-top)); }
      #zorro-settings .zs-switch::after { content: ""; position: absolute; inset: -8px 0; } /* a larger place to tap */
      #zorro-settings .zs-status, #zorro-settings .zs-body { padding-left: 16px; padding-right: 16px; }
      #zorro-settings :is(input, select, textarea) { font-size: 16px; }
      #zorro-settings .zs-button { min-height: 44px; }
    }
    @media (prefers-reduced-motion: no-preference) { #zorro-settings .zs-switch::before { transition: left .15s; } }`;

  /** Names the parts that stay while the pages change. */
  function label() {
    search.placeholder = tr("Search settings");
    search.setAttribute("aria-label", tr("Search settings"));
    heading.textContent = tr("Settings");
    list.setAttribute("aria-label", tr("Settings categories"));
    results.setAttribute("aria-label", tr("Search results"));
    closer.setAttribute("aria-label", tr("Close settings"));
    CATEGORIES.forEach((category, index) => { list.children[index].textContent = tr(category.label); });
  }
  function build() {
    document.head.append(el("style", { textContent: CSS }));
    search = el("input", { type: "search", autocomplete: "off", oninput: filter,
      onkeydown: (event) => {
        if (event.key !== "Enter" || event.isComposing) return;
        event.preventDefault();
        [...results.children].find((node) => node.tagName === "BUTTON")?.click();
      } });
    list = el("div", { className: "zs-list", role: "navigation" },
      ...CATEGORIES.map((category) => el("button", { type: "button", category: category.id, onclick: () => go(category) })));
    results = el("div", { className: "zs-list", role: "region", hidden: true });
    heading = el("strong");
    side = el("div", { className: "zs-side" }, heading, search, list, results);
    back = el("button", { type: "button", className: "zs-icon zs-back", textContent: "‹", onclick: goBack });
    title = el("h2", { id: "zorro-settings-title", tabIndex: -1 });
    status = el("p", { className: "zs-status", role: "status" });
    body = el("div", { className: "zs-body" });
    closer = el("button", { type: "button", className: "zs-icon zs-close", textContent: "✕", onclick: close });
    dialog = el("dialog", { id: "zorro-settings", "aria-labelledby": "zorro-settings-title" }, side,
      el("div", { className: "zs-main" }, el("div", { className: "zs-head" }, back, title), status, body), closer);
    label();

    // Escape goes back before it closes, and does not reach the page, where it would end a voice conversation.
    dialog.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      escape();
    });
    // The back gesture on a phone.
    dialog.addEventListener("cancel", (event) => {
      if (event.target !== dialog) return;
      event.preventDefault();
      escape();
    });
    // Only a press that began outside: selecting text can end there.
    let outside = false;
    dialog.addEventListener("pointerdown", (event) => { outside = event.target === dialog; });
    dialog.addEventListener("click", (event) => { if (outside && event.target === dialog) close(); });
    dialog.addEventListener("close", () => {
      turn++;
      clean();
      unsaved = never;
      stack = [];
      body.replaceChildren();
    });
    document.body.append(dialog);
  }

  window.zorroSettings = (route) => {
    if (!dialog) build();
    const named = typeof route === "string" && route.trim() !== "";
    const { category, page } = find(named ? route : "general");
    if (!leave()) return;
    if (!dialog.open) {
      search.value = "";
      filter();
      dialog.showModal();
    }
    const drawn = go(category, page);
    // On a phone the categories come first, unless one was asked for.
    if (!named && narrow()) {
      dialog.dataset.view = "list";
      list.children[0].focus();
    }
    return drawn;
  };

  // The language was changed: here, in another tab, or in the browser itself.
  window.addEventListener("zorro-language", async () => {
    if (!dialog) return;
    label();
    if (search.value) filter();
    if (!stack.length) return;
    const used = document.activeElement;
    // Drawing again would lose what is being typed. The rest of the page follows when it is opened the next time.
    if (unsaved() || (body.contains(used) && ["INPUT", "TEXTAREA"].includes(used.tagName))) return head();
    const at = [...rows].find(([, row]) => row.contains(used))?.[0];
    await show(true);
    refocus(at);
  });

  document.addEventListener("keydown", (event) => {
    if (event.key !== ","|| !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.defaultPrevented) return;
    if (local.get(SHORTCUT) === "off" || dialog?.open) return;
    event.preventDefault();
    window.zorroSettings();
  });
})();
