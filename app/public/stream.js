// Feed and Ideas for the desk: `await window.zorroStream(root, "feed" | "ideas", tools)` fills `root`, or throws when
// the entries cannot be loaded. Buttons for the whole tab go in `tools`, or above the entries without it. Only "Start in
// chat" and the buttons that repeat it send anything. The other buttons that lead to the chat prepare a message, which
// the owner sends or discards. The desk has the styles for `.tools`, `.icon` and `.menu`, and closes the menus.
(() => {
  /** A colour and a drawing for each kind of update and each category of ideas. */
  const LOOKS = {
    update: ["#f5b942", '<path d="M12 3.5l2.2 6.3 6.3 2.2-6.3 2.2L12 20.500l-2.2-6.300L3.500 12l6.300-2.200z" fill="currentColor" fill-opacity=".3"/>'],
    chat: ["#5cc8ff", '<path d="M20 11.500a7.500 7.500 0 0 1-7.500 7.500H5l1.400-2.900A7.500 7.500 0 1 1 20 11.500z" fill="currentColor" fill-opacity=".25"/><path d="M9 10h7M9 13.500h4.500"/>'],
    web: ["#7aa2ff", '<circle cx="12" cy="12" r="8.500" fill="currentColor" fill-opacity=".22"/><path d="M3.500 12h17M12 3.500c5 5.500 5 11.500 0 17M12 3.500c-5 5.500-5 11.500 0 17"/>'],
    briefing: ["#ff8a65", '<circle cx="11.500" cy="12.500" r="8" fill="currentColor" fill-opacity=".22"/><circle cx="11.500" cy="12.500" r="3.500"/><path d="M11.500 12.500L20 4M17 4h3v3"/>'],
    productivity: ["#4fd08a", '<rect x="4.500" y="4" width="15" height="16" rx="3" fill="currentColor" fill-opacity=".22"/><path d="M8 9l1.300 1.300L11.500 8M8 15l1.300 1.300 2.200-2.300M14 9.500h2.500M14 15.500h2.500"/>'],
    learning: ["#a78bfa", '<path d="M12 7c-2-1.700-4.700-2-8-2v13c3.300 0 6 .3 8 2 2-1.700 4.700-2 8-2V5c-3.300 0-6 .3-8 2z" fill="currentColor" fill-opacity=".25"/><path d="M12 7v13"/>'],
    creative: ["#f472b6", '<path d="M12 4a8 8 0 1 0 0 16c1.600 0 2-1 1.600-2.200-.5-1.600.4-2.800 2-2.800H18c1.300 0 2-1.200 2-3a8 8 0 0 0-8-8z" fill="currentColor" fill-opacity=".25"/><path d="M8 10h.01M12 8h.01M16 10h.01M8 14h.01" stroke-width="2.600"/>'],
    wellbeing: ["#fb7185", '<path d="M12 20C5 15.500 3.500 12 3.500 9A4.500 4.500 0 0 1 12 7a4.500 4.500 0 0 1 8.500 2c0 3-1.500 6.500-8.500 11z" fill="currentColor" fill-opacity=".28"/>'],
    home: ["#fbbf24", '<path d="M4 11l8-7 8 7v8a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z" fill="currentColor" fill-opacity=".25"/><path d="M10 20v-5.500h4V20"/>'],
    money: ["#34d399", '<ellipse cx="12" cy="7" rx="7.500" ry="3" fill="currentColor" fill-opacity=".35"/><path d="M4.500 7v5c0 1.700 3.300 3 7.500 3s7.500-1.300 7.500-3V7M4.500 12v5c0 1.700 3.300 3 7.500 3s7.500-1.300 7.500-3v-5"/>'],
    people: ["#38bdf8", '<circle cx="9" cy="8.500" r="3.500" fill="currentColor" fill-opacity=".3"/><path d="M2.500 19.500a6.500 6.500 0 0 1 13 0zM15.500 5.500a3.300 3.300 0 0 1 0 6.200M18 14.500a6 6 0 0 1 3.500 5"/>'],
    other: ["#facc15", '<path d="M8.500 14.500a6 6 0 1 1 7 0c-.6.5-.9 1.200-.9 3H9.400c0-1.800-.3-2.500-.9-3z" fill="currentColor" fill-opacity=".28"/><path d="M10 20.500h4"/>'],
  };
  const SIGNS = {
    search: '<circle cx="11" cy="11" r="6.500"/><path d="M16 16l4 4"/>',
    sliders: '<path d="M4 7h9M19 7h1M4 17h1M11 17h9"/><circle cx="16" cy="7" r="2.500"/><circle cx="8" cy="17" r="2.500"/>',
    close: '<path d="M6 6l12 12M18 6L6 18"/>',
  };
  const svg = (drawing, size) =>
    `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.700" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${drawing}</svg>`;

  const CSS = `
.zstream{--zs-heart:#fb7185}
.zstream article{position:relative;display:flex;align-items:flex-start;gap:12px;margin:0;padding:18px 0;border:0;border-radius:0;background:none}
.zstream .zs-list>div+div>article{border-top:1px solid var(--line)}
.zstream article.zs-row{padding:12px;border-radius:14px}
.zstream .zs-list>div+div>article.zs-row{border-top:0}
.zstream article.zs-row:hover{background:var(--paper)}
.zstream article.zs-empty{display:block;padding:32px 0;text-align:center}
.zstream article.zs-gone{align-items:center;justify-content:space-between}
.zstream .zs-look{flex:none;display:grid;place-items:center;width:38px;height:38px;border-radius:12px;color:var(--zs-look);background:color-mix(in srgb,var(--zs-look) 16%,transparent)}
.zstream .zs-main{flex:1;min-width:0}
.zstream h2,.zstream h3{font-size:16px;line-height:1.35;letter-spacing:-.1px;overflow-wrap:anywhere}
.zstream p{margin:4px 0}
.zstream small{margin:0;font-size:13px}
.zstream .zs-group{margin-top:22px}
.zstream .zs-group>h2{margin:0 0 4px 12px;color:var(--dim);font-size:13px;font-weight:600}
.zstream .zs-row p{color:var(--dim);font-size:14px;line-height:1.45}
.zstream .zs-row .zs-main>p{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden}
.zstream button.zs-open{all:unset;cursor:pointer;overflow-wrap:anywhere}
.zstream button.zs-open::after{content:"";position:absolute;inset:0;border-radius:14px}
.zstream button.zs-open:focus-visible::after{outline:2px solid var(--accent);outline-offset:-2px}
.zstream .zs-side,.zstream .zs-run,.zstream .zs-talk{position:relative}
.zstream .zs-side{display:flex;flex:none;margin:-4px -6px 0 0}
.zstream .zs-heart[aria-pressed=true]{color:var(--zs-heart)}
.zstream .zs-actions,.zstream .zs-filters{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.zstream .zs-actions{margin-top:10px}
.zstream .zs-filters{margin:4px 0 0}
.zstream .zs-actions>button:not(.icon),.zstream .zs-filters button,.zstream .zs-gone button{margin:0;min-height:36px;padding:6px 14px;border-radius:999px}
.zstream .zs-filters button[aria-pressed=true],.zstream .zs-talk button[aria-pressed=true]{border-color:var(--accent);color:var(--accent)}
.zstream .zs-sort{display:flex;align-items:center;justify-content:flex-end;gap:8px;margin:0;font-size:13px}
.zstream .zs-sort select{margin:0;min-height:36px;padding:4px 10px}
.zstream .zs-why{color:var(--dim);font-size:14px}
.zstream .zs-from{margin:6px 0 0}
.zstream .zs-from>summary{font-size:13px}
.zstream .zs-source{margin:10px 0}
.zstream .zs-run{margin-top:8px}
.zstream .zs-search{display:flex;align-items:flex-end;gap:8px;margin:0 0 8px;padding:0;border:0;background:none}
.zstream .zs-search label{flex:1;min-width:0;margin:0}
.zstream .zs-search button{margin:0}
.zstream .zs-notice:empty{display:none}
.zstream .zs-notice,.zstream .zs-off{color:var(--dim);font-size:14px}
.zstream .zs-start{padding:14px 16px;border:1px dashed var(--line);border-radius:17px}
.zstream .zs-start-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}
.zstream .zs-start ul{list-style:none;margin:0;padding:0}
.zstream .zs-start li{display:flex;align-items:flex-start;gap:12px;padding:14px 0}
.zstream .zs-start li+li{border-top:1px solid var(--line)}
.zstream .zs-start li p{color:var(--dim);font-size:14px;line-height:1.45}
.zstream .zs-start .zs-actions>a{display:inline-flex;align-items:center;min-height:36px;padding:6px 14px;border:1px solid var(--line);border-radius:999px;font-size:14px;font-weight:550;line-height:1.55;text-decoration:none}
.zstream .zs-problem{color:var(--bad)}
.zstream .zs-problem:empty{display:none}
.zstream dialog{width:min(520px,calc(100vw - 24px));max-height:calc(100dvh - 48px);padding:24px;overflow:auto;overflow-wrap:anywhere;border:1px solid var(--line);border-radius:22px;background:var(--paper);color:var(--fg)}
.zstream dialog::backdrop{background:rgb(0 0 0/.6)}
.zstream dialog h2{margin:12px 0 6px;font-size:20px}
.zstream dialog h3{margin:20px 0 4px;font-size:15px}
.zstream dialog ul{margin:0;padding-left:20px}
.zstream dialog form{margin:0;padding:0;border:0;background:none}
.zstream dialog .zs-cta{position:sticky;bottom:-24px;margin:20px -24px -24px;padding:14px 24px;border-top:1px solid var(--line);background:var(--paper)}
@media(max-width:720px){.zstream dialog{padding:18px}.zstream dialog .zs-cta{bottom:-18px;margin:18px -18px -18px;padding:12px 18px}}
@media(pointer:coarse){.zstream .zs-actions>button:not(.icon),.zstream .zs-filters button,.zstream .zs-gone button,.zstream .zs-start .zs-actions>a,.zstream .zs-sort select{min-height:44px}}
${Object.entries(LOOKS)
  .map(([name, [colour]]) => `.zs-${name}{--zs-look:${colour}}`)
  .join("\n")}`;

  const kinds = { feed: "Update", briefing: "Goal briefing" };
  const categories = {
    productivity: "Productivity",
    learning: "Learning",
    creative: "Creative",
    wellbeing: "Wellbeing",
    home: "Home",
    money: "Money",
    people: "People",
    other: "Other",
  };
  const categoryOf = ({ category }) => (Object.hasOwn(categories, category) ? category : "other");
  /** Ideas look like their category, and updates like where they come from. */
  function lookOf(item) {
    if (item.kind === "idea") return categoryOf(item);
    if (item.kind === "briefing") return "briefing";
    const href = item.sources[0]?.href ?? "";
    if (href.startsWith("https://")) return "web";
    return href.startsWith("/#thread/") ? "chat" : "update";
  }

  function node(parent, tag, text, className) {
    const el = document.createElement(tag);
    if (text !== undefined) el.textContent = text;
    if (className) el.className = className;
    parent.append(el);
    return el;
  }
  /** Only drawings from this file become markup. */
  function look(parent, name) {
    const el = node(parent, "span", undefined, `zs-look zs-${name}`);
    el.setAttribute("aria-hidden", "true");
    el.innerHTML = svg(LOOKS[name][1], 22);
  }

  async function api(path, body) {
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

  const midnight = (at) => new Date(at).setHours(0, 0, 0, 0);
  /** "5 minutes ago", "yesterday". From a month on, the date itself says more. */
  function relative(at, now = Date.now()) {
    const words = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
    const minutes = Math.floor((now - at) / 60_000);
    if (minutes < 1) return "just now";
    if (minutes < 60) return words.format(-minutes, "minute");
    // Rounded because a day can have 23 or 25 hours.
    const days = Math.round((midnight(now) - midnight(at)) / 86_400_000);
    if (days < 1) return words.format(-Math.floor(minutes / 60), "hour");
    if (days < 7) return words.format(-days, "day");
    if (days < 30) return words.format(-Math.floor(days / 7), "week");
    return new Date(at).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
  }
  function time(parent, at) {
    const el = node(parent, "time", relative(at));
    el.dateTime = new Date(at).toISOString();
    el.title = new Date(at).toLocaleString();
  }

  function outward(link, href) {
    link.href = href;
    link.target = "_blank";
    link.rel = "noreferrer";
  }
  /** Without the punctuation of the sentence around it. A closing bracket stays when the address opens it. */
  function addressIn(raw) {
    let address = raw;
    while (/[.,;:!?)\]}*]$/.test(address)) {
      if (address.endsWith(")") && address.split("(").length === address.split(")").length) break;
      address = address.slice(0, -1);
    }
    return address;
  }
  /** "https://bank.example@elsewhere.example" leads elsewhere, so an address with a user name is only text. */
  function isPlain(address) {
    if (!URL.canParse(address)) return false;
    const { protocol, username, password } = new URL(address);
    return protocol === "https:" && !username && !password;
  }
  /** A paragraph in which secure addresses are links. They show where they lead, and all else stays text. */
  function prose(parent, text) {
    const el = node(parent, "p");
    let from = 0;
    for (const { 0: raw, index } of text.matchAll(/https:\/\/[^\s<>"'`]+/g)) {
      const address = addressIn(raw);
      if (!isPlain(address)) continue;
      if (index > from) node(el, "span", text.slice(from, index));
      outward(node(el, "a", address.slice("https://".length)), address);
      from = index + address.length;
    }
    if (!from) el.textContent = text;
    else if (from < text.length) node(el, "span", text.slice(from));
  }

  /** Hands a message to the chat box. The owner reads it there and decides whether to send it. */
  function draft(text) {
    if (typeof window.zorroDraft === "function") return window.zorroDraft(text);
    sessionStorage.setItem("zorro:draft", text);
    location.assign("/");
  }
  const CAREFULLY = "Tell me what you would do first, and ask before you change or send anything.";
  /** A model wrote these paragraphs. As a quotation they do not count as the owner's own words in a later review. */
  const quoted = (paragraphs) =>
    paragraphs
      .join("\n\n")
      .split("\n")
      .map((line) => `> ${line}`.trimEnd())
      .join("\n");
  /** The pages an entry cites, so that the talk can go back to them. Links to this site mean nothing to Zorro. */
  const cited = ({ sources }) => {
    const pages = sources.map(({ href }) => href).filter((href) => href?.startsWith("https://"));
    return [...new Set(pages)].slice(0, 3).map((href) => `Source: ${href}`);
  };
  const discussText = (item) =>
    `Let's talk about "${item.title}":\n\n${quoted([item.text, ...cited(item)])}\n\n`;
  const doText = ({ title, text }) => `Let's act on "${title}":\n\n${text}\n\n${CAREFULLY}`;
  const ideaText = ({ title, text, includes }) => {
    const list = includes.map((entry) => `- ${entry}`).join("\n");
    return [`I'd like to try this idea: ${title}`, quoted([text, ...(list ? [list] : [])]), CAREFULLY].join("\n\n");
  };

  /** An answer in the chat is Zorro's word. Only the owner can tell whether the work was really done. */
  const progress = {
    prepared: "Not sent to the chat yet.",
    queued: "Sent. It waits in the chat until Zorro gets to it.",
    working: "Zorro is working on it in the chat.",
    answered: "Zorro has answered. That does not prove that anything was carried out, so check it in the chat.",
    stopped: "Stopped before Zorro finished.",
    failed: "Zorro could not finish this.",
  };
  const isActive = (run) => run?.state === "queued" || run?.state === "working";
  const canStart = ({ run, expiresAt }) =>
    !(expiresAt <= Date.now()) && (!run || ["prepared", "stopped", "failed"].includes(run.state));

  async function check(item) {
    const { run } = await api(`/intelligence/idea/run?id=${item.id}`);
    if (run) item.run = run;
  }
  /** Sends an idea to the main chat. The server names the request, so doing this twice still makes one message. */
  async function start(item) {
    const { run } = await api("/intelligence/idea/start", { id: item.id });
    item.run = run;
    if (run.state !== "prepared") return;
    let failure;
    try {
      await api("/send", { id: run.request, text: run.text });
      item.run = { ...run, state: "queued" };
    } catch (error) {
      failure = error;
    }
    // Only the answer may have been lost, with the message safely in the chat.
    await check(item).catch(() => {});
    if (failure && item.run.state === "prepared") throw failure;
  }

  /** What only this browser remembers. Without storage it forgets, and everything else works the same. */
  function recall(key) {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  }
  function keep(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch {
      // Storage is blocked.
    }
  }

  /** The ids of entries opened in the chat from this browser. It says nothing about whether a message was sent. */
  const OPENED = "zorro:stream:opened";
  function openedHere() {
    try {
      const ids = JSON.parse(recall(OPENED));
      return Array.isArray(ids) ? ids : [];
    } catch {
      return [];
    }
  }
  const setOpened = (id) => keep(OPENED, JSON.stringify([...new Set([...openedHere(), id])].slice(-50)));

  const SORT = "zorro:stream:sort";
  const sorts = { newest: "Newest first", attention: "New and waiting first" };
  const RECENT = 3 * 86_400_000;
  /** A briefing suggests a next step, and a started idea that Zorro is done with needs the owner's word. */
  const isWaiting = ({ kind, run }) => kind === "briefing" || (Boolean(run) && !isActive(run));
  /** The server lists the newest first, and both parts keep that order. */
  function arrange(items, sort) {
    if (sort !== "attention") return items;
    const since = Date.now() - RECENT;
    const isFirst = (item) => item.at >= since && (item.unread || isWaiting(item));
    return [...items.filter(isFirst), ...items.filter((item) => !isFirst(item))];
  }

  /** Set once this browser is done with "Getting started": the owner dismissed it, or their feed had an entry. */
  const STARTED = "zorro:feed:started";
  function isStarted() {
    try {
      return localStorage.getItem(STARTED) !== null;
    } catch {
      return true; // A dismissal could not be kept here, and the group would come back every time.
    }
  }
  const setStarted = () => keep(STARTED, "1");

  function styles() {
    if (document.getElementById("zorro-stream-style")) return;
    node(document.head, "style", CSS).id = "zorro-stream-style";
  }

  /** One rendering of a tab. It keeps its own container, since the desk may pass a fragment that it empties later. */
  function view(root, tab, place) {
    const box = node(root, "div", undefined, "zstream");
    const tools = place ?? node(box, "div", undefined, "tools");
    const notice = node(box, "p", undefined, "zs-notice");
    notice.setAttribute("role", "status");
    const tell = (text) => {
      notice.textContent = text;
    };

    function button(parent, label, act, className) {
      const el = node(parent, "button", label, className);
      el.type = "button";
      el.onclick = async () => {
        const focused = document.activeElement === el;
        el.disabled = true;
        tell("");
        try {
          await act();
        } catch (error) {
          tell(error.message);
        } finally {
          el.disabled = false;
          // A disabled button loses the focus. Give it back unless the action moved it elsewhere.
          if (focused && document.activeElement === document.body) el.focus();
        }
      };
      return el;
    }
    /** A round button with only a sign, so its name is a label. */
    function signButton(parent, sign, label, act) {
      const el = button(parent, "", act, "icon");
      el.innerHTML = svg(sign, 20);
      el.setAttribute("aria-label", label);
      el.title = label;
      return el;
    }

    let openSettings;
    let intro;
    /** `whole` is false while the owner searches, and when the whole feed could not be read again. */
    const shown = { enabled: true, whole: true };
    function showIntro(change) {
      Object.assign(shown, change);
      if (intro) intro.hidden = !(shown.enabled && shown.whole);
    }
    /** What the owner can do before there is anything personal to show. The same for everyone, and nothing runs by itself. */
    function gettingStarted(parent) {
      intro = node(parent, "div", undefined, "zs-start");
      intro.setAttribute("role", "region");
      intro.setAttribute("aria-label", "Getting started");
      const head = node(intro, "div", undefined, "zs-start-head");
      const title = node(head, "div");
      node(title, "h2", "Getting started");
      node(title, "small", "Built-in tips, not personal updates.");
      signButton(head, SIGNS.close, "Dismiss getting started", () => {
        setStarted();
        intro.remove();
        intro = undefined;
        document.querySelector("h1")?.focus();
      });
      const list = node(intro, "ul");
      list.setAttribute("role", "list");
      const card = (name, heading, text) => {
        const item = node(list, "li");
        look(item, name);
        const main = node(item, "div", undefined, "zs-main");
        node(main, "h3", heading);
        node(main, "p", text);
        return { item, actions: node(main, "div", undefined, "zs-actions") };
      };
      const brief = card(
        "productivity",
        "Say what your feed should cover",
        "Describe it in a few sentences. Nightly reviews use your brief to choose and word updates.",
      );
      button(brief.actions, "Open feed brief", () => openSettings());
      const chat = card(
        "chat",
        "Talk about a topic",
        "Reviews read your main chat, so what you discuss there can lead to an update. This only starts a message, and you decide whether to send it.",
      );
      button(chat.actions, "Start a message", () => draft("Let's talk about "));
      const goal = card(
        "briefing",
        "Add a goal",
        "Zorro studies active goals in the background. When it finds a useful next step, a briefing appears here.",
      );
      node(goal.actions, "a", "Go to Goals").href = "/desk#goals";
      // The goals plugin can be off. HEAD asks without running anything, and without an answer the card stays away.
      goal.item.hidden = true;
      fetch("/goals", { method: "HEAD" }).then(
        ({ ok }) => {
          goal.item.hidden = !ok;
        },
        () => {},
      );
      showIntro();
    }

    /** Closing it, also with Escape, removes it. The browser then gives the focus back to what opened it. */
    function modal(label) {
      const dialog = node(box, "dialog");
      dialog.setAttribute("aria-label", label);
      dialog.onclose = () => dialog.remove();
      return dialog;
    }

    function sources(parent, item) {
      for (const { label, href, at, quote } of item.sources) {
        const block = node(parent, "div", undefined, "zs-source");
        const line = node(block, "small");
        // Only this site and secure pages. "//host" would be another site.
        if (href?.startsWith("https://")) outward(node(line, "a", label), href);
        else if (href?.startsWith("/") && !href.startsWith("//")) node(line, "a", label).href = href;
        else node(line, "span", label);
        if (at) {
          node(line, "span", " · ");
          time(line, at);
        }
        node(block, "blockquote", quote);
      }
    }
    function versions(parent, { previous }) {
      if (!previous.length) return;
      const old = node(parent, "details");
      node(old, "summary", "Earlier versions");
      for (const version of previous) {
        time(node(old, "small"), version.at);
        prose(old, version.text);
      }
    }

    function heart(parent, item) {
      const el = button(
        parent,
        "",
        async () => {
          const { hearted } = await api("/intelligence/heart", { id: item.id, hearted: !item.hearted });
          item.hearted = hearted;
          show();
        },
        "icon zs-heart",
      );
      el.setAttribute("aria-label", "Like");
      el.title = "Like";
      const show = () => {
        el.textContent = item.hearted ? "♥" : "♡";
        el.setAttribute("aria-pressed", String(item.hearted));
      };
      show();
    }

    /** Where each entry asks whether talking about it was worth it, by id. */
    const asks = new Map();
    /** Hands an entry to the chat box, and from then on offers to say how the talk was. */
    function discuss(item, text) {
      const block = asks.get(item.id);
      if (block) {
        setOpened(item.id);
        block.hidden = false;
      }
      return draft(text);
    }
    /** Opening the chat is no opinion, so nothing is stored for reviews before the owner presses this. */
    function feedback(parent, item) {
      if (item.kind === "briefing") return; // Reviews learn from updates and ideas only.
      const block = node(parent, "div", undefined, "zs-actions zs-talk");
      block.hidden = !item.discussed && !openedHere().includes(item.id);
      asks.set(item.id, block);
      const note = node(block, "small");
      const el = button(block, "Worth discussing", async () => {
        const wanted = { id: item.id, discussed: !item.discussed };
        ({ discussed: item.discussed } = await api("/intelligence/discuss", wanted));
        show();
      });
      const show = () => {
        note.textContent = item.discussed
          ? "Later reviews take this into account."
          : "You opened this in the chat. If you talked about it, was it worth it?";
        el.setAttribute("aria-pressed", String(Boolean(item.discussed)));
      };
      show();
    }

    /** Where an update comes from, folded to one line. */
    function provenance(parent, item) {
      const block = node(parent, "details", undefined, "zs-from");
      const from = [...new Set(item.sources.map(({ label }) => label))].join(", ");
      const summary = node(block, "summary", `Based on: ${from || "no recorded source"}`);
      const newest = Math.max(0, ...item.sources.map(({ at }) => at ?? 0));
      if (newest) {
        node(summary, "span", " · ");
        time(summary, newest);
      }
      sources(block, item);
      versions(block, item);
    }

    /** The brief and the switch of the feed. Nothing changes before Save, which sends only what is different. */
    function preferences(saved, nextReviewAt, enabled) {
      let brief = saved?.text ?? "";
      const off = node(
        box,
        "p",
        "The feed is off. What is here stays, and nothing new is added.",
        "zs-off",
      );
      off.hidden = enabled;
      showIntro({ enabled });

      openSettings = () => {
        const dialog = modal("Feed settings");
        node(dialog, "h2", "Feed settings");
        const form = node(dialog, "form");
        const input = node(node(form, "label", "What should your feed cover?"), "textarea");
        input.maxLength = 2000;
        input.value = brief;
        input.placeholder = "For example: progress on my projects, in two sentences each. No small talk.";
        const next = nextReviewAt ? ` The next one is planned for ${new Date(nextReviewAt).toLocaleString()}.` : "";
        node(form, "small", `Used from the next nightly review on. Entries you already have do not change.${next}`);
        const holder = node(form, "label");
        const adding = node(holder, "input");
        adding.type = "checkbox";
        adding.checked = enabled;
        node(holder, "span", "Add new entries to the feed");
        const problem = node(form, "p", undefined, "zs-problem");
        problem.setAttribute("role", "alert");
        const actions = node(form, "div", undefined, "zs-actions");
        button(actions, "Cancel", () => dialog.close());
        const save = node(actions, "button", "Save", "main");
        save.type = "submit";
        form.onsubmit = async (event) => {
          event.preventDefault();
          save.disabled = true;
          problem.textContent = "";
          const news = [];
          try {
            if (input.value.trim() !== brief) {
              const result = await api("/intelligence/brief", { text: input.value });
              brief = result.brief?.text ?? "";
              news.push(brief ? "Brief saved for future reviews." : "Brief cleared.");
            }
            if (adding.checked !== enabled) {
              ({ enabled } = await api("/intelligence/feed", { enabled: adding.checked }));
              off.hidden = enabled;
              showIntro({ enabled });
              if (enabled) news.push("The feed is on again.");
            }
            dialog.close();
            tell(news.join(" "));
          } catch (error) {
            problem.textContent = error.message;
          } finally {
            save.disabled = false;
          }
        };
        dialog.showModal();
      };
      signButton(tools, SIGNS.sliders, "Feed settings", openSettings);
    }

    /** Searches everything in the feed, also earlier versions of an entry. Closing it brings the whole feed back. */
    function search(show) {
      const form = node(box, "form", undefined, "zs-search");
      form.setAttribute("role", "search");
      form.hidden = true;
      const input = node(node(form, "label", "Search earlier updates"), "input");
      input.type = "search";
      input.maxLength = 200;
      node(form, "button", "Search").type = "submit";
      let latest = 0;
      /** Whether the list is anything but the whole feed as it was last read. */
      let stale = false;
      const settle = () => showIntro({ whole: form.hidden && !stale });
      const find = async (words) => {
        const turn = ++latest;
        tell("");
        try {
          const query = words ? `&q=${encodeURIComponent(words)}` : "";
          const { items } = await api(`/intelligence/stream?tab=feed${query}`);
          if (turn !== latest) return;
          stale = words !== "";
          show(items, stale);
        } catch (error) {
          if (turn !== latest) return;
          stale = true;
          tell(error.message);
        }
        settle();
      };
      const open = (expanded) => {
        form.hidden = !expanded;
        toggle.setAttribute("aria-expanded", String(expanded));
        settle();
        (expanded ? input : toggle).focus();
      };
      const close = async () => {
        open(false);
        input.value = "";
        latest++; // What was still being looked for is not wanted any more.
        if (stale) await find("");
      };
      const toggle = signButton(tools, SIGNS.search, "Search updates", () => (form.hidden ? open(true) : close()));
      toggle.setAttribute("aria-expanded", "false");
      signButton(form, SIGNS.close, "Close search", close);
      form.onsubmit = (event) => {
        event.preventDefault();
        return find(input.value.trim());
      };
      form.onkeydown = (event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        return close();
      };
    }

    /** How far a started idea is, and what the owner can do about it. */
    function follow(parent, item, act, retire) {
      const { run } = item;
      if (!run) return;
      const block = node(parent, "div", undefined, "zs-run");
      node(block, "p", progress[run.state] ?? "");
      const actions = node(block, "div", undefined, "zs-actions");
      if (canStart(item))
        button(actions, run.state === "prepared" ? "Send to chat" : "Try again", () => act(() => start(item)));
      if (isActive(run))
        button(actions, "Stop", async () => {
          if (!confirm("This stops everything Zorro is doing in the main chat. Stop it?")) return;
          await act(async () => {
            await api("/stop", { thread: "main" });
            await check(item);
          });
        });
      if (run.state === "answered") button(actions, "It worked, retire this idea", retire);
      if (run.state !== "prepared")
        node(actions, "a", "Open chat").href = run.message ? `/#thread/main/message/${run.message}` : "/";
    }

    function openIdea(item, act) {
      const dialog = modal(item.title);
      look(dialog, lookOf(item));
      node(dialog, "h2", item.title);
      node(dialog, "small", categories[categoryOf(item)]);
      prose(dialog, item.text);
      if (item.includes.length) {
        node(dialog, "h3", "What's included");
        const list = node(dialog, "ul");
        for (const entry of item.includes) node(list, "li", entry);
      }
      node(dialog, "h3", "How it works");
      if (item.how) node(dialog, "p", item.how);
      node(
        dialog,
        "p",
        "Looking at an idea starts nothing. “Start in chat” sends it to Zorro right away. “Use this idea” puts a message in your chat box, and you decide whether to send it.",
      );
      if (item.reason) {
        node(dialog, "h3", "Why you see this");
        node(dialog, "p", item.reason);
      }
      node(dialog, "h3", "Where it comes from");
      sources(dialog, item);
      versions(dialog, item);
      const actions = node(dialog, "div", undefined, "zs-actions zs-cta");
      if (canStart(item))
        button(
          actions,
          "Start in chat",
          () => {
            // Closed first, since a problem is told on the page behind it.
            dialog.close();
            return act(() => start(item));
          },
          "main",
        );
      button(actions, "Use this idea", () => {
        dialog.close();
        return discuss(item, ideaText(item));
      });
      button(actions, "Close", () => dialog.close());
      dialog.onclick = (event) => {
        if (event.target === dialog) dialog.close();
      };
      dialog.showModal();
    }

    function empty(parent, found) {
      const block = node(parent, "article", undefined, "zs-empty");
      node(block, "h2", found ? "Nothing found" : "Nothing here yet");
      node(
        block,
        "p",
        found
          ? "No update has all of these words."
          : "New entries appear after Zorro has enough information to complete a review.",
      );
    }

    /** An update in full. Returns its main button, which only fills the chat box. */
    function update(parent, item) {
      time(node(parent, "small", `${item.unread ? "New · " : ""}${kinds[item.kind]} · `), item.at);
      node(parent, "h2", item.title);
      prose(parent, item.text);
      if (item.reason) node(parent, "p", `Why you see this: ${item.reason}`, "zs-why");
      const actions = node(parent, "div", undefined, "zs-actions");
      // A briefing on a goal suggests what to do next, and an update is something to talk about.
      const main =
        item.kind === "briefing"
          ? button(actions, "Let's do it", () => draft(doText(item)), "main")
          : button(actions, "Discuss", () => discuss(item, discussText(item)), "main");
      if (item.kind !== "briefing") main.setAttribute("aria-label", "Discuss in chat");
      heart(actions, item);
      provenance(parent, item);
      return main;
    }
    /** An idea in short. Its title opens it, and so does the rest of the row. */
    function row(parent, item, act) {
      const open = button(node(parent, "h3"), item.title, () => openIdea(item, act), "zs-open");
      open.setAttribute("aria-label", `View idea: ${item.title}`);
      open.setAttribute("aria-haspopup", "dialog");
      node(parent, "p", item.text);
      const meta = node(parent, "small", item.unread ? "New · " : "");
      time(meta, item.at);
      if (item.expiresAt)
        node(meta, "span", ` · Offered until ${new Date(item.expiresAt).toLocaleDateString()}`);
      return open;
    }

    let body;
    /** Lists these entries in place of the ones before. `found` says that they are search results. */
    function entries(items, found = false) {
      body?.remove();
      intro = undefined;
      body = node(box, "div");
      const slots = new Map();
      const groups = new Map();
      const watched = new Set();
      let selected;
      let filters;
      let chips = [];
      const mark = () => {
        for (const { key, chip } of chips) chip.setAttribute("aria-pressed", String(key === selected));
      };
      let sort = "newest";
      let sorter;
      // Search results stay newest first.
      if (items.length > 1 && !found) {
        if (recall(SORT) === "attention") sort = "attention";
        sorter = node(body, "label", "Order", "zs-sort");
        const choice = node(sorter, "select");
        for (const [value, label] of Object.entries(sorts)) node(choice, "option", label).value = value;
        choice.value = sort;
        choice.onchange = () => {
          sort = choice.value;
          keep(SORT, sort);
          // Moved and not drawn again, so that an open part or an undo button stays as it is.
          for (const item of arrange(items, sort)) {
            const slot = slots.get(item.id);
            if (slot) placeOf(item).append(slot.el);
          }
        };
      }
      const list = node(body, "div", undefined, "zs-list");
      const placeOf = (item) => groups.get(categoryOf(item)) ?? list;
      const refresh = () => {
        if (!slots.size) {
          filters?.remove();
          sorter?.remove();
          list.replaceChildren();
          empty(list, found);
          return;
        }
        const left = new Set([...slots.values()].map(({ item }) => categoryOf(item)));
        // The last entry of the chosen category may just have been removed.
        if (!left.has(selected)) selected = undefined;
        for (const [key, group] of groups)
          group.hidden = !left.has(key) || (selected !== undefined && key !== selected);
        mark();
      };
      const remove = (ids) => {
        for (const id of ids) {
          slots.get(id)?.el.remove();
          slots.delete(id);
        }
        refresh();
        // The control that was used is gone, so keyboard and screen reader users continue from the heading.
        document.querySelector("h1")?.focus();
      };

      /** Puts a line with an undo button in the place of an entry. */
      function fold(el, item, text, undo) {
        item.folded = true;
        el.replaceChildren();
        const gone = node(el, "article", undefined, "zs-gone");
        node(gone, "small", text);
        button(gone, "Undo", async () => {
          await undo();
          fill(el, item).focus();
        }).focus();
      }

      /** Looks again every few seconds while Zorro has a started idea, for as long as this list is on the page. */
      function watch(el, item) {
        if (!isActive(item.run) || watched.has(item.id)) return;
        watched.add(item.id);
        setTimeout(async () => {
          watched.delete(item.id);
          if (!list.isConnected || !slots.has(item.id)) return;
          const { state } = item.run;
          await check(item).catch(() => {});
          if (item.run.state !== state && !item.folded) fill(el, item);
          else watch(el, item);
        }, 3000);
      }

      function overflow(parent, el, item) {
        const menu = node(parent, "details", undefined, "menu");
        node(menu, "summary", "⋯").setAttribute("aria-label", `More for ${item.title}`);
        const choices = node(menu, "div");
        // An update has this as its main button.
        if (item.kind !== "feed")
          button(choices, "Discuss in chat", () => discuss(item, discussText(item)));
        const setDismissed = (dismissed) => api("/intelligence/dismiss", { id: item.id, dismissed });
        button(choices, "Dismiss", async () => {
          await setDismissed(true);
          fold(el, item, `Dismissed “${item.title}”`, () => setDismissed(false));
        });
        button(choices, "Remove", async () => {
          if (!confirm("Remove this entry and related insights based on the same evidence?")) return;
          const { removed } = await api("/intelligence/remove", { id: item.id });
          remove(removed);
        });
      }

      /** Shows an entry in its place in the list and returns its main button. */
      function fill(el, item) {
        item.folded = false;
        el.replaceChildren();
        const isIdea = item.kind === "idea";
        const card = node(el, "article", undefined, isIdea ? "zs-row" : "zs-entry");
        look(card, lookOf(item));
        const text = node(card, "div", undefined, "zs-main");
        /** Does something about a started idea and shows how far it is then, also when that failed. */
        const act = async (work) => {
          try {
            await work();
          } finally {
            fill(el, item).focus();
          }
        };
        const main = isIdea ? row(text, item, act) : update(text, item);
        const setCompleted = (completed) => api("/intelligence/idea/complete", { id: item.id, completed });
        follow(text, item, act, async () => {
          await setCompleted(true);
          fold(el, item, `Retired “${item.title}”`, () => setCompleted(false));
        });
        feedback(text, item);
        const side = node(card, "div", undefined, "zs-side");
        if (isIdea) heart(side, item);
        overflow(side, el, item);
        watch(el, item);
        return main;
      }

      const used = tab === "ideas" ? Object.keys(categories).filter((key) => items.some((item) => categoryOf(item) === key)) : [];
      for (const key of used) {
        const group = node(list, "div", undefined, "zs-group");
        node(group, "h2", categories[key]);
        groups.set(key, group);
      }
      for (const item of arrange(items, sort)) {
        const el = node(placeOf(item), "div");
        slots.set(item.id, { el, item });
        fill(el, item);
      }

      if (used.length > 1) {
        filters = node(body, "div", undefined, "zs-filters");
        filters.setAttribute("role", "group");
        filters.setAttribute("aria-label", "Categories");
        list.before(filters);
        const choices = [[undefined, "All"], ...used.map((key) => [key, categories[key]])];
        chips = choices.map(([key, label]) => {
          const chip = button(filters, label, () => {
            selected = key;
            refresh();
          });
          return { key, chip };
        });
      }
      refresh();
      if (tab !== "feed" || found) return;
      if (items.length) setStarted();
      else if (!isStarted()) gettingStarted(body);
    }

    return { preferences, search, entries };
  }

  /** Tells the server how far the owner has seen a tab, so that nothing counts as new again on another device. */
  function markSeen(tab, items) {
    const fresh = items.filter(({ unread }) => unread).map(({ at }) => at);
    if (fresh.length) api("/intelligence/seen", { tab, through: Math.max(...fresh) }).catch(() => {});
  }

  window.zorroStream = async (root, tab, tools) => {
    if (tab !== "feed" && tab !== "ideas") throw Error("Unknown tab.");
    const { items, brief, nextReviewAt, enabled = true } = await api(`/intelligence/stream?tab=${tab}`);
    styles();
    const page = view(root, tab, tools);
    if (tab === "feed") {
      page.search(page.entries);
      page.preferences(brief, nextReviewAt, enabled);
    }
    page.entries(items);
    markSeen(tab, items);
  };
})();
