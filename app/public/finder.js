/**
 * Search across chats, goals, files and spaces, in one dialog on every page that loads this script.
 * `window.zorroSearch()` or Cmd+K (Ctrl+K off the Mac) opens it. Everything shown is asked from the server at that
 * moment, and nothing is kept here.
 */
(() => {
  "use strict";
  const DEBOUNCE = 200; // milliseconds without typing before a search starts
  const PATIENCE = 8000; // milliseconds a source may take before the others are shown without it
  const LIMIT = 8; // most hits from one source, so that no source crowds out the others

  const make = (tag, props = {}, ...children) => {
    const element = Object.assign(document.createElement(tag), props);
    element.append(...children);
    return element;
  };

  // ---- Text ----

  /** language.js, on a page that loads it. Without it everything is in English. */
  const language = window.zorroLanguage;
  /** A text of the interface with its {blanks} filled in. One that language.js does not have is shown in English. */
  function t(key, english, vars = {}) {
    const text = language?.t(key, vars) ?? key;
    return text === key ? english.replace(/\{(\w+)\}/g, (blank, name) => String(vars[name] ?? blank)) : text;
  }
  const untitled = () => t("chats.new", "New chat");

  const wordsOf = (query) => query.toLowerCase().split(/\s+/).filter(Boolean);
  const holds = (text, words) => {
    const lower = text.toLowerCase();
    return words.every((word) => lower.includes(word));
  };
  /** The part of a text around the first word that is in it. */
  function excerpt(text, words) {
    const line = text.replace(/\s+/g, " ").trim(), lower = line.toLowerCase();
    const found = words.map((word) => lower.indexOf(word)).filter((at) => at >= 0);
    const from = found.length ? Math.max(0, Math.min(...found) - 40) : 0;
    return `${from ? "…" : ""}${line.slice(from, from + 160)}${line.length > from + 160 ? "…" : ""}`;
  }
  /** The text with each word marked. */
  function marked(text, words) {
    if (!words.length) return [text];
    const pattern = words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
    return text.split(new RegExp(`(${pattern})`, "gi")).map((part, i) => (i % 2 ? make("mark", { textContent: part }) : part));
  }
  /** Milliseconds from a number or a date in text; 0 when there is none. */
  const timeOf = (value) => (value ? new Date(value).getTime() || 0 : 0);
  function ago(at) {
    if (language) return language.ago(at);
    const minutes = Math.floor((Date.now() - at) / 60e3);
    if (minutes < 1) return "now";
    if (minutes < 60) return `${minutes}m ago`;
    if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}h ago`;
    const days = Math.floor(minutes / (24 * 60));
    if (days < 7) return `${days}d ago`;
    if (days < 35) return `${Math.floor(days / 7)}w ago`;
    return new Date(at).toLocaleDateString([], { year: "numeric", month: "short", day: "numeric" });
  }

  // ---- Sources ----

  async function read(path, signal) {
    const response = await fetch(path, { signal, cache: "no-store" });
    if (!response.ok) throw Object.assign(new Error(`${path} answered ${response.status}`), { status: response.status });
    return response.json();
  }
  /** Hits whose own name matches come before those that only mention the words. */
  const rankOf = (title, words) => (!holds(title, words) ? 0 : title.toLowerCase().startsWith(words[0]) ? 2 : 1);

  // Words of the interface in a hit are getters: they are read again when the language changes. What the owner or Zorro
  // wrote goes into them as it is.
  const chatHit = (chat) => ({
    kind: "chat",
    get title() { return chat.title || untitled(); },
    get text() {
      if (!chat.last) return t("chats.empty", "Nothing yet");
      const { role, text } = chat.last;
      return role === "owner" ? t("chats.you", "You: {text}", { text }) : `${text}`;
    },
    at: timeOf(chat.last?.at),
    href: `/#thread/${chat.id}`,
  });
  const recent = {
    name: "chats",
    async find(_words, signal) {
      const { threads } = await read("/threads", signal);
      return threads.filter((chat) => !chat.archived).map(chatHit);
    },
  };
  /** `needs` are the addresses a source cannot do without: where it searches, and where its hits lead. */
  const SOURCES = [
    {
      name: "chats",
      needs: ["/threads"],
      async find(words, signal) {
        const { threads } = await read("/threads", signal);
        return threads.map(chatHit).filter((hit) => holds(hit.title, words))
          .map((hit) => Object.assign(hit, { rank: rankOf(hit.title, words) }));
      },
    },
    {
      name: "chats",
      needs: ["/search"],
      async find(words, signal) {
        const { results } = await read(`/search?q=${encodeURIComponent(words.join(" "))}`, signal);
        return results.map((hit) => ({
          kind: "message",
          get title() {
            const title = hit.title || untitled();
            return hit.role === "owner" ? t("search.by.you", "You in {title}", { title })
              : t("search.by.zorro", "Zorro in {title}", { title });
          },
          text: hit.text,
          at: timeOf(hit.at),
          href: `/#thread/${hit.thread}/message/${hit.id}`,
          rank: 0,
        }));
      },
    },
    {
      name: "goals",
      needs: ["/goals"],
      async find(words, signal) {
        const { goals } = await read("/goals", signal);
        return goals.flatMap((goal) => {
          const details = [goal.why, goal.next, ...(goal.notes ?? [])].filter(Boolean);
          if (!holds([goal.title, ...details].join("\n"), words)) return [];
          const text = details.find((detail) => words.some((word) => detail.toLowerCase().includes(word))) ?? details[0] ?? "";
          const state = () => goal.status === "done" ? t("search.goal.done", "Done")
            : goal.status === "dropped" ? t("search.goal.dropped", "Archived") : "";
          return [{
            kind: "goal",
            title: goal.title,
            get text() { return [state(), excerpt(text, words)].filter(Boolean).join(" · "); },
            at: timeOf(goal.updatedAt),
            // Goals were known by their title before they had an id.
            href: `/desk#goals?goal=${encodeURIComponent(goal.id ?? goal.title)}`,
            rank: rankOf(goal.title, words),
          }];
        });
      },
    },
    {
      name: "files",
      needs: ["/library/search", "/gallery"],
      async find(words, signal) {
        const { items } = await read(`/library/search?q=${encodeURIComponent(words.join(" "))}`, signal);
        return items.map((item) => ({
          kind: "file",
          title: item.title,
          text: item.snippet || item.type,
          at: timeOf(item.at),
          href: `/gallery?id=${encodeURIComponent(item.id)}`,
          rank: rankOf(item.title, words),
        }));
      },
    },
    {
      name: "spaces",
      needs: ["/spaces/list", "/spaces"],
      async find(words, signal) {
        const { spaces } = await read("/spaces/list", signal);
        return spaces.filter((space) => holds(space.title, words)).map((space) => ({
          kind: "space",
          title: space.title,
          text: "",
          at: timeOf(space.updatedAt),
          href: `/spaces?id=${encodeURIComponent(space.id)}`,
          emoji: /^\p{Extended_Pictographic}/u.test(space.icon ?? "") ? space.icon : undefined,
          rank: rankOf(space.title, words),
        }));
      },
    },
  ];
  /** HEAD tells whether a plugin serves an address without running it. Only a clear no hides a source. */
  async function served(path) {
    try {
      return (await fetch(path, { method: "HEAD", signal: AbortSignal.timeout(2000) })).status !== 404;
    } catch {
      return true;
    }
  }
  async function enabledSources() {
    const on = await Promise.all(SOURCES.map(async ({ needs }) => (await Promise.all(needs.map(served))).every(Boolean)));
    return SOURCES.filter((_, i) => on[i]);
  }
  function listed(names) {
    const words = [...new Set(names)].map((name) => t(`search.source.${name}`, name));
    return language ? language.list(words) : new Intl.ListFormat("en").format(words);
  }

  // ---- The dialog ----

  const KINDS = {
    chat: ["search.kind.chat", "Chat", "M4 5h16v11H9l-5 4z"],
    message: ["search.kind.message", "Message", "M5 8h14M5 12h14M5 16h8"],
    goal: ["search.kind.goal", "Goal", "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zm0 5a4 4 0 1 0 0 8 4 4 0 0 0 0-8z"],
    file: ["search.kind.file", "File", "M6 3h8l4 4v14H6zM14 3v4h4"],
    space: ["search.kind.space", "Space", "M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z"],
  };
  const LENS = "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zm5 12 5 5";
  function drawing(path) {
    const namespace = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(namespace, "svg"), line = document.createElementNS(namespace, "path");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    line.setAttribute("d", path);
    svg.append(line);
    return svg;
  }

  const STYLE = `
    :host { display: contents; }
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    dialog { --bg: #101114; --raised: #1b1c20; --line: #2c2e33; --fg: #ececf0; --dim: #9b9da6; --blue: #3b82f6; --sky: #8ab8ff;
      color-scheme: dark; margin: auto; padding: 0; width: min(640px, calc(100vw - 24px)); height: min(560px, calc(100dvh - 48px));
      max-width: none; max-height: none; overflow: hidden; color: var(--fg); background: var(--bg); border: 1px solid var(--line);
      border-radius: 18px; box-shadow: 0 24px 70px rgb(0 0 0 / .6); font: 15px/1.45 system-ui, sans-serif; }
    dialog[open] { display: flex; flex-direction: column; }
    dialog::backdrop { background: rgb(0 0 0 / .6); }
    svg { width: 18px; height: 18px; flex: none; fill: none; stroke: currentColor; stroke-width: 1.7; stroke-linejoin: round; stroke-linecap: round; }
    .bar { display: flex; align-items: center; gap: 10px; padding: 8px 10px 8px 16px; border-bottom: 1px solid var(--line); color: var(--dim); }
    input { flex: 1; min-width: 0; height: 44px; border: 0; outline: 0; background: transparent; color: var(--fg); font: inherit; font-size: 17px; }
    input::placeholder { color: var(--dim); opacity: 1; }
    button { min-height: 36px; padding: 0 12px; border: 0; border-radius: 10px; background: transparent; color: var(--sky); font: inherit; font-size: 14px; cursor: pointer; }
    button:hover { background: var(--raised); }
    button:focus-visible { outline: 2px solid var(--blue); }
    h2 { margin: 0; padding: 12px 18px 4px; font-size: 13px; font-weight: 500; color: var(--dim); }
    #hits { flex: 1; min-height: 0; overflow-y: auto; padding: 4px 8px 8px; }
    #hits[aria-busy=true] { opacity: .55; }
    a { display: flex; align-items: center; gap: 12px; padding: 9px 10px; border-radius: 12px; color: inherit; text-decoration: none; }
    a[aria-selected=true] { background: var(--raised); box-shadow: inset 0 0 0 1px var(--blue); }
    .icon { display: grid; place-items: center; width: 34px; height: 34px; flex: none; border-radius: 10px; background: var(--raised); color: var(--sky); }
    .what { flex: 1; min-width: 0; }
    .what div { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
    .title { font-weight: 550; }
    .text, time { color: var(--dim); font-size: 13px; }
    .side { flex: none; display: flex; flex-direction: column; align-items: flex-end; gap: 2px; }
    .badge { padding: 1px 8px; border: 1px solid var(--line); border-radius: 9px; color: var(--dim); font-size: 12px; }
    mark { color: inherit; background: rgb(59 130 246 / .35); border-radius: 3px; }
    #status { padding: 9px 18px; min-height: 38px; border-top: 1px solid var(--line); color: var(--dim); font-size: 13px; }
  `;

  let parts; // the elements, made when the dialog first opens
  let available; // the sources that are on, asked each time it opens
  let running, timer; // the search under way or about to start
  let ready = false; // whether the list belongs to what is in the field
  let eager = false; // Enter was pressed before the hits were there
  let options = [], active = -1;
  let shown = { hits: [], words: [] }; // what the options are about, in the same order
  let asking = []; // the names of the sources in the placeholder
  // What the heading and the status say, as functions that say it in the language of the moment.
  let heads = () => "", tells = () => "";

  function hint() {
    parts.input.placeholder = asking.length ? t("search.sources", "Search {sources}", { sources: listed(asking) })
      : t("search.short", "Search");
  }
  /** Writes the words of the dialog itself. */
  function label() {
    const { dialog, input, clear, close, heading, status } = parts;
    dialog.setAttribute("aria-label", t("search.short", "Search"));
    input.setAttribute("aria-label", t("search.everything", "Search everything"));
    hint();
    clear.textContent = t("action.clear", "Clear");
    clear.setAttribute("aria-label", t("search.clear", "Clear search"));
    close.textContent = t("action.close", "Close");
    heading.textContent = heads();
    status.textContent = tells();
  }
  // The elements stay, and with them the search, the chosen hit, the links and the focus.
  window.addEventListener("zorro-language", () => {
    if (!parts) return;
    label();
    options.forEach((option, index) => option.replaceChildren(...contents(shown.hits[index], shown.words)));
  });

  function build() {
    const input = make("input", { type: "text", id: "query", maxLength: 200, autocomplete: "off", spellcheck: false, enterKeyHint: "go" });
    for (const [name, value] of Object.entries({
      role: "combobox", "aria-controls": "hits", "aria-expanded": "true",
      "aria-autocomplete": "list", "aria-describedby": "status",
    })) input.setAttribute(name, value);
    const clear = make("button", { type: "button", hidden: true });
    const close = make("button", { type: "button" });
    const heading = make("h2", { id: "heading" });
    const hits = make("div", { id: "hits" });
    hits.setAttribute("role", "listbox");
    hits.setAttribute("aria-labelledby", "heading");
    const status = make("div", { id: "status" });
    status.setAttribute("role", "status");
    const dialog = make("dialog", {}, make("div", { className: "bar" }, drawing(LENS), input, clear, close), heading, hits, status);

    input.oninput = () => search(DEBOUNCE);
    input.onkeydown = onKey;
    clear.onclick = reset;
    close.onclick = () => dialog.close();
    // A drag that began in the field and ends outside is a selection, not a tap beside the dialog.
    let outside = false;
    dialog.onpointerdown = ({ target }) => { outside = target === dialog; };
    dialog.onclick = ({ target }) => { if (outside && target === dialog) dialog.close(); };
    dialog.onclose = () => {
      // The event comes a little later, when the dialog may be open again.
      if (dialog.open) return;
      stop();
      input.value = "";
      show([], []);
    };
    // The pages style plain elements such as dialog and button. In here neither side reaches the other.
    const host = make("zorro-finder");
    host.attachShadow({ mode: "open" }).append(make("style", { textContent: STYLE }), dialog);
    document.body.append(host);
    return { dialog, input, clear, close, heading, hits, status };
  }

  function select(index) {
    options[active]?.setAttribute("aria-selected", "false");
    active = index;
    const option = options[active];
    if (!option) return parts.input.removeAttribute("aria-activedescendant");
    option.setAttribute("aria-selected", "true");
    parts.input.setAttribute("aria-activedescendant", option.id);
    option.scrollIntoView({ block: "nearest" });
  }
  function onKey(event) {
    if (event.isComposing) return;
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (step && options.length) select((active + step + options.length) % options.length);
    else if (event.key === "Enter") {
      // What is listed until then answers an earlier question.
      if (ready) options[active]?.click();
      else if (parts.input.value.trim()) {
        search(0);
        eager = true;
      }
    } else if (!step) return;
    event.preventDefault();
  }

  /** What is in the row of a hit. */
  function contents(hit, words) {
    const [key, english, path] = KINDS[hit.kind];
    const side = make("div", { className: "side" }, make("span", { className: "badge", textContent: t(key, english) }));
    if (hit.at) {
      const date = new Date(hit.at), title = language ? language.dateTime(hit.at) : date.toLocaleString();
      side.append(make("time", { dateTime: date.toISOString(), title, textContent: ago(hit.at) }));
    }
    const what = make("div", { className: "what" }, make("div", { className: "title" }, ...marked(hit.title, words)));
    if (hit.text) what.append(make("div", { className: "text" }, ...marked(hit.text, words)));
    const icon = make("span", { className: "icon" }, hit.emoji ?? drawing(path));
    icon.setAttribute("aria-hidden", "true");
    return [icon, what, side];
  }
  function row(hit, index, words) {
    const option = make("a", { id: `hit-${index}`, href: hit.href, tabIndex: -1 }, ...contents(hit, words));
    option.dataset.kind = hit.kind;
    option.setAttribute("role", "option");
    option.setAttribute("aria-selected", "false");
    option.onpointermove = () => { if (active !== index) select(index); };
    option.onclick = (event) => {
      // Those open a new tab or window, as on any link.
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      follow(option.href);
    };
    return option;
  }
  function show(hits, words) {
    shown = { hits, words };
    options = hits.map((hit, index) => row(hit, index, words));
    parts.hits.replaceChildren(...options);
    active = -1;
    select(options.length ? 0 : -1);
  }

  function follow(href) {
    parts.dialog.close();
    // On a narrow screen the chat list would cover what was opened.
    if (document.body.classList.contains("browsing")) document.getElementById("scrim")?.click();
    // An address that is already open does not change, so the page would not hear about it.
    if (href === location.href) window.dispatchEvent(new HashChangeEvent("hashchange", { oldURL: href, newURL: href }));
    else location.assign(href);
  }

  function stop() {
    clearTimeout(timer);
    running?.abort();
    ready = eager = false;
  }
  /** Drops the search under way and starts one for what is in the field. */
  function search(delay) {
    stop();
    const { input, clear, hits } = parts;
    clear.hidden = !input.value;
    hits.setAttribute("aria-busy", "true");
    const { signal } = (running = new AbortController());
    const words = wordsOf(input.value);
    timer = setTimeout(() => find(words, signal), delay);
  }
  /** The status, now and in another language. */
  function tell(words) {
    tells = words;
    parts.status.textContent = tells();
  }
  async function find(words, signal) {
    tell(() => words.length ? t("search.searching", "Searching…") : t("state.loading", "Loading…"));
    const sources = words.length ? await available : [recent];
    if (signal.aborted) return;
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(PATIENCE)]);
    const answers = await Promise.allSettled(sources.map((source) => source.find(words, bounded)));
    if (signal.aborted) return;

    const order = (a, b) => (b.rank ?? 0) - (a.rank ?? 0) || b.at - a.at;
    const found = answers.map(({ value = [] }) => value.sort(order));
    // A source that is gone since the dialog opened was switched off, which is no failure.
    const failed = sources.filter((_, i) => answers[i].status === "rejected" && answers[i].reason?.status !== 404);
    const hits = found.flatMap((list) => list.slice(0, LIMIT)).sort(order);
    const open = eager;
    ready = true;
    eager = false;
    heads = () => words.length ? t("search.results", "Results") : t("search.recent", "Recent chats");
    parts.heading.textContent = heads();
    parts.hits.removeAttribute("aria-busy");
    show(hits, words);
    const count = hits.length;
    tell(() => [
      failed.length && failed.length === sources.length ? t("search.failed", "Search didn’t work. Try again.")
        : !count ? (words.length ? t("search.none", "Nothing found.") : t("search.none.chats", "No chats yet."))
        : !words.length ? t("search.help", "Type to search. ↑ ↓ to choose, Enter to open.")
        : found.some((list) => list.length > LIMIT) ? t("search.narrow", "Best matches. Add a word to narrow them down.")
        : t("search.count", count === 1 ? "{count} result" : "{count} results", { count }),
      failed.length && failed.length < sources.length
        ? t("search.failed.sources", "Couldn’t search {sources}.", { sources: listed(failed.map(({ name }) => name)) }) : "",
    ].filter(Boolean).join(" · "));
    if (open) options[active]?.click();
  }
  function reset() {
    parts.input.value = "";
    search(0);
    parts.input.focus();
  }

  window.zorroSearch = () => {
    if (!parts) {
      parts = build();
      label();
    }
    const { dialog, input } = parts;
    if (dialog.open) return input.focus();
    const asked = (available = enabledSources());
    asking = [];
    hint();
    void asked.then((sources) => {
      if (asked !== available) return;
      asking = sources.map(({ name }) => name);
      hint();
    });
    dialog.showModal();
    reset();
  };

  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  // On the window and before the page's own listeners, for which Escape closes the chat list or ends dictation.
  window.addEventListener("keydown", (event) => {
    if (event.isComposing) return;
    const open = parts?.dialog.open;
    // Filling in a saved value sends a keydown without a key.
    const shortcut = event.key?.toLowerCase() === "k" && (mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)
      && !event.shiftKey && !event.altKey;
    if (!shortcut && !(open && event.key === "Escape")) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.repeat) return;
    if (open) parts.dialog.close();
    else window.zorroSearch();
  }, true);
})();
