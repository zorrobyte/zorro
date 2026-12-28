/**
 * Everything around the conversation: the chat list, search, menus, approvals and messages on their way.
 * Runs after the script in page.html and uses its names: thread, items, marks, busy, text, drafts, post, get, say,
 * visit, setReply, latest, older, log, live, atLatest.
 */
(() => {
  "use strict";
  const byId = (id) => document.getElementById(id);
  const EMOJI = { "👍": "Thumbs up", "❤️": "Heart", "😂": "Laughing", "🎉": "Celebrate", "🤔": "Thinking", "👎": "Thumbs down" };
  const make = (tag, props = {}, ...children) => {
    const element = Object.assign(document.createElement(tag), props);
    element.append(...children);
    return element;
  };
  /** A text of the interface in the chosen language, or the English one on a page without language.js. */
  const t = (key, english, vars) => window.zorroLanguage?.t(key, vars) ?? english;
  /** Gives an element a text that `reword` can write again in another language. */
  const worded = (element, wording) => Object.assign(element, { wording, textContent: wording() });
  function reword(root) {
    for (const element of root.querySelectorAll("b, button, div, p, span"))
      if (element.wording) element.textContent = element.wording();
  }

  // ---- Welcome ----

  const prompts = ["Help me plan my day. ", "Remind me to ", "My goal is to "];
  document.querySelectorAll("#welcome button").forEach((button, index) => {
    button.type = "button";
    button.onclick = () => {
      if (!text.value) text.value = prompts[index];
      text.focus();
      text.dispatchEvent(new Event("input"));
    };
  });

  // ---- Approvals ----

  /** Whether approvals.js, which has run by now if the server has it, counts the requests of every plugin. */
  const counted = () => !!window.zorroApprovals?.served;
  let shownCount = 0;
  function showCount(count) {
    shownCount = count;
    const all = counted();
    const label = (id, name, mine) => {
      const link = byId(id); // The server leaves out the link to a page it does not have.
      if (!link) return;
      link.textContent = mine && count ? `${name} (${count})` : name;
      link.className = mine && count ? "urgent" : "";
    };
    label("approvals", t("nav.actions", "Actions"), !all);
    label("approvals-page", t("nav.approvals", "Approvals"), all);
    const what = all ? "request" : "action", waiting = byId("waiting");
    waiting.href = all ? "/approvals" : "/desk#actions";
    waiting.hidden = !count;
    waiting.textContent = t(all ? "chat.approvals.count" : "chat.actions.count",
      `${count === 1 ? `1 ${what} needs` : `${count} ${what}s need`} your approval`, { count });
  }
  /** Counts the local actions here, only while approvals.js cannot. */
  async function refresh() {
    if (document.hidden || counted()) return;
    try {
      const response = await fetch("/actions");
      if (!response.ok) return;
      const { actions } = await response.json();
      if (!counted()) showCount(actions.filter((action) => action.status === "pending").length);
    } catch {
      // The next round tries again.
    }
  }
  function follow() {
    showCount(window.zorroApprovals?.count ?? 0);
    refresh();
    // The plugin may have been switched off, or on again, since the page was made.
    const link = window.zorroApprovals && byId("approvals-page");
    if (link && (link.hidden || !counted())) checkPage(link);
  }
  follow();
  window.addEventListener("zorro-approvals", follow);
  function showAges() {
    for (const element of document.querySelectorAll("#chats .when")) {
      const at = Number(element.dataset.at);
      Object.assign(element, { textContent: ago(at), title: moment(at) });
    }
  }
  setInterval(() => {
    refresh();
    showAges();
  }, 30000);
  document.addEventListener("visibilitychange", refresh);

  // ---- Pages ----

  /**
   * The server leaves out links to pages it does not have. This page can stay open for days, though, while plugins are
   * switched off. HEAD asks whether a page is there without loading it.
   */
  async function checkPage(link) {
    const [path] = link.getAttribute("href").split("#");
    if (path === "/desk") return;
    try {
      link.hidden = (await fetch(path, { method: "HEAD" })).status === 404;
    } catch {
      // Offline says nothing about the page, so the link stays.
    }
  }
  byId("more").addEventListener("toggle", () => {
    if (byId("more").open) document.querySelectorAll("#pages a").forEach(checkPage);
  });

  // ---- One sheet for every menu, question and form ----

  const sheet = byId("sheet");
  /**
   * Shows choices and resolves to the value of the one taken, or undefined when dismissed.
   * With an `input`, resolves to `{ value, input }`.
   */
  function ask({ title, about, emoji, input, actions }) {
    const form = make("form", { method: "dialog" });
    if (emoji) {
      const row = make("div", { className: "emoji" });
      row.setAttribute("role", "group");
      row.setAttribute("aria-label", "React");
      for (const [sign, name] of Object.entries(EMOJI)) {
        const button = make("button", { className: "plain", value: `react ${sign}`, textContent: sign });
        button.setAttribute("aria-label", name);
        button.setAttribute("aria-pressed", String(emoji.current === sign));
        row.append(button);
      }
      form.append(row);
    }
    let field;
    if (input) {
      field = make(input.long ? "textarea" : "input", { value: input.value ?? "", maxLength: input.long ? 4000 : 120, placeholder: input.placeholder ?? "" });
      field.setAttribute("aria-label", input.label);
    }
    const buttons = actions.map(({ value, label, danger, disabled = false }) =>
      make("button", { className: danger ? "plain danger" : "plain", value, textContent: label, disabled }));
    // The first submit button is what Enter in the field presses.
    form.append(...(field ? [field] : []), ...buttons, make("button", { className: "plain", value: "", textContent: t("action.cancel", "Cancel") }));
    const heading = make("h2", { id: "sheet-title", textContent: title });
    sheet.replaceChildren(heading, ...(about ? [make("p", { textContent: about })] : []), form);
    sheet.returnValue = "";
    const place = placeInList(document.activeElement);
    return new Promise((resolve) => {
      sheet.onclose = () => {
        // The browser gives the focus back to what opened the sheet, unless the list was redrawn meanwhile. Until it
        // draws again, it can still name a button in the closed sheet. Anywhere else is where the owner went.
        const active = document.activeElement;
        if (place && (!active || active === document.body || active.closest?.("#sheet"))) focusInList(place);
        const value = sheet.returnValue || undefined;
        resolve(value && field ? { value, input: field.value.trim() } : value);
      };
      sheet.showModal();
      field?.select();
    });
  }
  sheet.addEventListener("click", (event) => { if (event.target === sheet) sheet.close(""); });

  /** Posts a change and says what went wrong, if anything. Returns the response when it went through. */
  async function change(path, body) {
    const response = await post(path, body).catch(() => undefined);
    if (response?.ok) return response;
    const reason = response && response.status < 500 ? await response.text().catch(() => "") : "";
    say(reason || t("state.failed", "That didn’t go through. Try again."), true);
    return undefined;
  }

  // ---- Chats ----

  let chats = [];
  /** The provider of the open chat, when that belongs to a messaging channel. page.html then has no message box. */
  const openChannel = () => chats.find((chat) => chat.id === thread)?.channel;
  /**
   * The server names the main chat, which cannot be renamed, so its name is a text of the interface. Every other title
   * is the owner's and stays as it is, also when it reads like one of those texts.
   */
  const nameOf = ({ id, title }) =>
    id === "main" ? t("chats.main", title || "New chat") : title || t("chats.new", "New chat");
  /** How long ago, as short as it gets. After a week, the date. */
  const ago = (at) => {
    if (window.zorroLanguage) return window.zorroLanguage.age(at);
    const minutes = Math.floor((Date.now() - at) / 60e3);
    if (minutes < 1) return "now";
    if (minutes < 60) return `${minutes}m`;
    if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}h`;
    if (minutes < 7 * 24 * 60) return `${Math.floor(minutes / (24 * 60))}d`;
    return new Date(at).toLocaleDateString([], { month: "short", day: "numeric" });
  };
  const moment = (at) => window.zorroLanguage?.dateTime(at) ?? new Date(at).toLocaleString();
  /** The time beside a name or a search result, which the interval above keeps up to date. */
  function when(at) {
    const element = make("span", { className: "when", textContent: ago(at), title: moment(at) });
    element.dataset.at = String(at);
    return element;
  }
  /**
   * The words of a message without the Markdown around them. The server sends an excerpt on one line, which can end in
   * the middle of a link or of bold text. Code keeps its signs, and so do sums and names_like_this.
   */
  function plain(source) {
    const kept = [];
    let line = source.replace(/\s+/g, " ").trim()
      .replace(/```\w*/g, " ")
      .replace(/`([^`]+)`/g, (_, code) => `\u0000${kept.push(code) - 1}\u0000`)
      .replace(/!?\[([^\]]*)\]\((?:https?:\/\/|\/)[^\s)]*\)?/g, "$1")
      .replace(/\[\[([^[\]]+)\]\]/g, "$1")
      .replace(/\[\^[\w-]+\]:?/g, "")
      .replace(/(^|\s)[-*+] \[[ xX]\] /g, "$1")
      .replace(/(^|\s)#{1,6} /g, "$1")
      .replace(/^(?:>|[-*+]) /, "");
    // A table on one line: the row of dashes says nothing, and spaces are enough between the cells.
    if (line.split("|").length > 3) line = line.replace(/\|(?:\s*:?-+:?\s*\|)+/g, " ").replaceAll("|", " ");
    line = line
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/~~([^~]+)~~/g, "$1")
      .replace(/(^|[^\w*])\*([^*\s](?:[^*]*[^*\s])?)\*(?![\w*])/g, "$1$2")
      .replace(/(^|[^\w])_([^_\s](?:[^_]*[^_\s])?)_(?!\w)/g, "$1$2");
    if (line.endsWith("…")) line = line
      .replace(/(^|[\s(])(?:\*{1,3}|~~|`|_)(?=[^\s*~`_])/g, "$1")
      .replace(/[*~`_]+…$/, "…")
      .replace(/!?\[([^\][]*…)$/, "$1");
    return line.replace(/\u0000(\d+)\u0000/g, (_, i) => kept[i]).replace(/\s+/g, " ").trim();
  }
  const showUnread = (count) => ({
    textContent: count > 99 ? "99+" : String(count),
    ariaLabel: t("chats.unread", `${count} unread`, { count }),
  });
  const spoken = (words) => make("span", { className: "spoken", textContent: words });
  /** Only the title shows, and the time of a side chat while it is pointed at. The rest is for screen readers. */
  function chatRow(chat) {
    const own = chat.id !== "main", title = nameOf(chat);
    const link = make("a", { href: `#thread/${chat.id}`, title },
      make("b", { textContent: title }),
      ...(chat.pinned ? [spoken(t("chats.pinned", "Pinned"))] : []),
      ...(chat.busy ? [spoken(t("chats.working", "Working…"))] : []),
      ...(chat.unread ? [make("span", { className: "badge spoken", ...showUnread(chat.unread) })] : []),
      ...(own && chat.last?.at ? [when(chat.last.at)] : []));
    if (chat.id === thread) link.setAttribute("aria-current", "page");
    const row = make("li", { className: chat.unread ? "unread" : "" }, link);
    if (own) {
      const menu = make("button", { type: "button", className: "plain icon", textContent: "⋯" });
      menu.setAttribute("aria-label", t("chats.options", `Options for ${title}`, { title }));
      menu.onclick = () => chatMenu(chat.id);
      row.append(menu);
    }
    return row;
  }
  /** What this browser remembers about the list. When storage is blocked, that lasts until the page closes. */
  function recall(key) {
    try {
      return globalThis.localStorage?.getItem(key);
    } catch {
      return undefined;
    }
  }
  function remember(key, value) {
    try {
      globalThis.localStorage?.setItem(key, value);
    } catch {
      // See above.
    }
  }

  const FOLDED = "zorro:side-folded";
  let folded = false, searching = false, inArchive = false;
  /** Shows one of three: the results of a search, the archived chats, or the main chat and the side chats. */
  function arrange() {
    const archived = chats.filter((chat) => chat.archived).length;
    if (!archived) inArchive = false;
    byId("threads").hidden = searching || inArchive;
    byId("archive").hidden = searching || !inArchive;
    byId("show-archived").hidden = !archived;
  }
  function showArchive(open) {
    byId("list-menu").hidePopover?.();
    inArchive = open;
    arrange();
    byId(inArchive ? "back" : "list-options").focus();
  }
  byId("show-archived").onclick = () => showArchive(true);
  byId("back").onclick = () => showArchive(false);

  const unreadIn = (list) => list.reduce((sum, chat) => sum + chat.unread, 0);
  /** Folded away, the side chats still say that something in them is unread. */
  function showFold() {
    const unread = unreadIn(chats.filter((chat) => chat.id !== "main" && !chat.archived));
    byId("side-chats").setAttribute("aria-expanded", String(!folded));
    byId("side-list").hidden = folded;
    Object.assign(byId("side-unread"), showUnread(unread), { hidden: !folded || !unread });
  }
  /** How much is unread in the archive: in the menu that leads there, and above the archived chats. */
  const archiveBadges = [];
  /** Archived chats are in no other count. The badges are made for the first unread message, and stay the same elements. */
  function showArchiveUnread() {
    const unread = unreadIn(chats.filter((chat) => chat.archived));
    if (unread && !archiveBadges.length) {
      const badge = (edge) => make("span", { className: "badge", style: `flex: none; margin: 0 ${edge} 0 auto; padding: 0 7px;
        border-radius: 9px; color: #fff; background: var(--edge); font-size: 12px; font-weight: 600; line-height: 18px` });
      archiveBadges.push(badge("0"), badge("12px"));
      // language.js leaves the text of an element with children alone, so the words need an element of their own.
      const words = make("span", { textContent: t("chats.archived.region", "Archived chats") });
      words.setAttribute("data-t", "chats.archived.region");
      byId("show-archived").replaceChildren(words, archiveBadges[0]);
      byId("back").parentElement?.append(archiveBadges[1]);
    }
    for (const badge of archiveBadges) Object.assign(badge, showUnread(unread), { hidden: !unread });
  }
  function fold(closed) {
    folded = closed;
    remember(FOLDED, closed ? "yes" : "");
    showFold();
  }
  byId("side-chats").onclick = () => fold(!folded);
  if (recall(FOLDED)) {
    folded = true;
    showFold();
  }

  /** Whether files wait in a chat. media.js knows, and until it has run, what it noted before a reload. */
  function hasFiles(id) {
    if (window.zorroHasFiles) return window.zorroHasFiles(id);
    try {
      return !!JSON.parse(globalThis.sessionStorage?.getItem("zorro.media") ?? "{}")[id]?.length;
    } catch {
      return false;
    }
  }
  const hasDraft = (id) => (typeof drafts !== "undefined" && drafts.has(id)) || (id === thread && !!text.value) || hasFiles(id);
  /**
   * A side chat with nothing in it, which the owner has not named, pinned, archived or begun to write in. One that
   * continues from a message is never blank, also when that message is gone, and neither is one of a channel.
   */
  const isBlank = (chat) => chat.id !== "main" && !chat.channel && !chat.title && !chat.pinned && !chat.archived && !chat.busy
    && !chat.source && !chat.sourceUnavailable && !chat.unread && !chat.last && !hasDraft(chat.id) && !outbox.some((sent) => sent.thread === chat.id);
  let before; // while a new chat is being made: the ids of the chats there were
  /** Blank chats stay out of the list, except the open one and the one being made. "New chat" uses them again. */
  const isListed = (chat) => chat.id === thread || !isBlank(chat) || (!!before && !before.has(chat.id));

  /** Says above the messages where the open chat continues from. The link stays the same element, to keep the focus. */
  function showSource({ source, sourceUnavailable } = {}) {
    const link = byId("branch-link");
    byId("branch").hidden = !source && !sourceUnavailable;
    link.hidden = !source;
    byId("branch-label").textContent = source ? t("chat.branch.from", "Continued from")
      : sourceUnavailable ? t("chat.branch.gone", "The message this chat continues from is no longer available.") : "";
    const title = source ? nameOf({ id: source.thread, title: source.title }) : "";
    Object.assign(link, { textContent: title, title, href: source ? `#thread/${source.thread}/message/${source.message}` : "" });
  }

  /** Which chat in the list an element belongs to, and whether it is its menu. This outlasts the element itself. */
  function placeInList(element) {
    const href = element?.closest?.("#threads li, #archived li")?.querySelector("a").getAttribute("href");
    return href ? { href, onMenu: element.localName === "button" } : undefined;
  }
  function focusInList({ href, onMenu }) {
    const link = document.querySelector(`#threads a[href="${href}"], #archived a[href="${href}"]`);
    const target = (onMenu && link?.nextElementSibling) || link;
    target?.focus();
    // The chat went to the other view or is gone, so the focus goes to the button above where it was.
    if (!target || document.activeElement !== target) byId(inArchive ? "back" : "side-chats").focus();
  }

  /**
   * "yes" when the owner wants the name of the open chat in the title of the page. Otherwise it stays out, because the
   * browser keeps titles in its history, may sync them, and shows them in tabs and windows that others can see.
   */
  const TITLED = "zorro:title-chat";
  let manage; // the channel's chat for which the page to manage channels was looked for
  function showChats() {
    const shown = chats.filter((chat) => !chat.archived);
    // A list that is redrawn under the keyboard focus must not lose it, neither from a chat nor from its menu.
    const place = placeInList(document.activeElement);
    byId("main-chat").replaceChildren(...shown.filter((chat) => chat.id === "main").map(chatRow));
    byId("side-list").replaceChildren(...shown.filter((chat) => chat.id !== "main" && isListed(chat)).map(chatRow));
    byId("archived").replaceChildren(...chats.filter((chat) => chat.archived).map(chatRow));
    arrange();
    showFold();
    showArchiveUnread();
    if (place) focusInList(place);
    const current = chats.find((chat) => chat.id === thread);
    byId("title").textContent = current ? nameOf(current) : "";
    showSource(current);
    const channel = current?.channel ? current.id : undefined;
    if (channel && channel !== manage) checkPage(byId("channel-link"));
    manage = channel;
    const unread = unreadIn(shown);
    const name = current && recall(TITLED) === "yes" ? `${nameOf(current)} · Zorro` : "Zorro";
    document.title = unread ? `(${unread}) ${name}` : name;
  }

  /**
   * Chats made here that no list from the server has had yet, by id. The answer to "New chat", the event stream and the
   * first request overtake each other, so a list without such a chat may only be older than the chat.
   */
  const made = new Map();
  let heard = false; // whether the event stream has sent a list, which is newer than what the first request brings
  /** Shows a list from the server, with every chat once. */
  function take(list) {
    const known = new Map(list.map((chat) => [chat.id, chat]));
    for (const [id, chat] of made)
      if (known.has(id)) made.delete(id);
      else known.set(id, chat);
    chats = [...known.values()];
    showChats();
  }
  window.addEventListener("zorro-event", ({ detail: event }) => {
    if (event.type === "message" && event.message.role === "zorro") refresh();
    if (event.type !== "threads") return;
    heard = true;
    take(event.threads);
    // Deleted on another device.
    if (!chats.some((chat) => chat.id === thread)) visit("main");
  });
  window.addEventListener("zorro-thread", () => {
    showChats();
    browse(false);
  });

  // The list also comes over the event stream, but possibly before this script has loaded.
  get("/threads", {}).then(({ threads }) => {
    if (heard) return;
    take(threads);
    // page.html takes the channels from the stream itself, but does not see this answer.
    if (typeof learnChannels === "function") learnChannels(threads);
  }, () => {});

  /** The id of a blank chat to use again, the open one first. */
  async function findBlank() {
    const blank = chats.filter(isBlank).sort((a, b) => Number(b.id === thread) - Number(a.id === thread));
    for (const { id } of blank) {
      try {
        // The list can be older than a message from another device, and does not tell of notes.
        const { messages } = await get("/history", { thread: id, limit: 1 });
        // Meanwhile the owner may have written in it.
        if (!messages.length && chats.some((chat) => chat.id === id && isBlank(chat))) return id;
      } catch (error) {
        if (error.status !== 404) return undefined; // 404: deleted since
      }
    }
    return undefined;
  }
  /** Lists a chat that was just made here, unless the event stream has brought it already. */
  function addMade(chat) {
    if (chats.some(({ id }) => id === chat.id)) return;
    made.set(chat.id, { unread: 0, ...chat });
    take(chats);
  }
  async function makeChat() {
    const response = await change("/threads", {});
    if (!response) return undefined;
    const { id } = await response.json();
    addMade({ id, title: "" });
    return id;
  }
  /** Opens a new chat to write in. */
  function openNew(id) {
    // Opening the chat that is open already changes neither the view nor the drawer. Closing that moves the focus.
    inArchive = false;
    arrange();
    fold(false);
    browse(false);
    // From a chat without a message box, there is one to focus only once the new chat is open.
    if (openChannel()) window.addEventListener("zorro-thread", () => text.focus(), { once: true });
    visit(id);
    text.focus();
  }
  byId("new").onclick = async () => {
    byId("new").disabled = true;
    before = new Set(chats.map((chat) => chat.id));
    let id;
    try {
      id = (await findBlank()) ?? (await makeChat());
    } finally {
      before = undefined;
      byId("new").disabled = false;
    }
    // It may have been made although the answer got lost. Then it is a blank chat for the next time.
    if (!id) return showChats();
    openNew(id);
  };

  async function chatMenu(id) {
    const chat = chats.find((chat) => chat.id === id);
    if (!chat) return;
    const own = id !== "main", open = id === thread, title = nameOf(chat);
    const taken = await ask({
      title,
      // Without a mouse the list does not show it.
      about: chat.last?.at && `Last message: ${moment(chat.last.at)}`,
      actions: [
        ...(open ? [
          { value: "reset", label: t("chats.menu.fresh", "Start a fresh context") },
          { value: "compact", label: t("chats.menu.summarise", "Summarise earlier messages for Zorro") },
        ] : []),
        ...(own ? [{ value: "rename", label: t("chats.menu.rename", "Rename") }] : []),
        ...(own && !chat.archived ? [{ value: "pin", label: chat.pinned ? t("chats.menu.unpin", "Unpin") : t("chats.menu.pin", "Pin") }] : []),
        { value: "unread", label: t("chats.menu.unread", "Mark as unread") },
        ...(own ? [
          { value: "archive", label: chat.archived ? t("chats.menu.restore", "Restore from archive") : t("chats.menu.archive", "Archive") },
          { value: "delete", label: t("chats.menu.delete", "Delete chat"), danger: true },
        ] : []),
      ],
    });
    if (taken === "rename") {
      const answer = await ask({
        title: t("chats.rename.title", "Rename chat"),
        input: { label: t("chats.rename.label", "Name"), value: chat.title },
        actions: [{ value: "save", label: t("action.save", "Save") }],
      });
      if (answer?.input) await change("/threads/update", { id, title: answer.input });
    } else if (taken === "pin") await change("/threads/update", { id, pinned: !chat.pinned });
    else if (taken === "unread") await change("/threads/read", { id, unread: true });
    else if (taken === "archive") {
      if ((await change("/threads/update", { id, archived: !chat.archived })) && !chat.archived && open) visit("main");
    } else if (taken === "delete") {
      const sure = await ask({
        title: t("chats.delete.title", `Delete “${title}”?`, { title }),
        about: t("chats.delete.about", "It leaves every list and search, and anything Zorro is doing in it stops. This cannot be undone."),
        actions: [{ value: "yes", label: t("chats.menu.delete", "Delete chat"), danger: true }],
      });
      if (!sure) return;
      made.delete(id); // From here on, a list without it is right.
      if ((await change("/threads/update", { id, deleted: true })) && id === thread) visit("main");
    } else if (taken === "reset") {
      const answer = await ask({
        title: t("chats.menu.fresh", "Start a fresh context"),
        about: "Zorro stops seeing the messages so far. You keep them here, and long-term memory stays.",
        // Zorro would read the note as a message.
        input: chat.channel ? undefined : { long: true, label: "Note to start from", placeholder: "Optional: what should Zorro still know?" },
        actions: [{ value: "reset", label: "Start fresh" }],
      });
      if (answer) await change("/context", { thread: id, action: "reset", note: answer.input || undefined });
    } else if (taken === "compact") {
      const response = await change("/context", { thread: id, action: "compact" });
      if (response && !(await response.json()).compacted) say("There is not enough to summarise yet.");
    }
  }
  byId("options").onclick = () => chatMenu(thread);

  // ---- Messages ----

  /** Changes what Zorro can see. If Zorro is working, asks before stopping that. */
  async function changeContext(id, action, turn) {
    const body = { thread, id, action, turn };
    if (busy) {
      const sure = await ask({
        title: "Zorro is working",
        about: "It has already read this message for what it is doing now, so that has to stop first.",
        actions: [{ value: "yes", label: "Stop and continue", danger: true }],
      });
      if (!sure) return;
      body.stop = true;
    }
    await change("/messages/context", body);
  }
  let branching = false; // while the server makes a side chat about a message
  let unsure; // { key, requestId } of the last one that got no clear answer
  /**
   * How to list a side chat that the server just made about a message. The list here can be older than the name of the
   * chat it continues from, or than that chat. Then the server tells, and without its answer the line that says where
   * the side chat continues from waits for the next list.
   */
  async function branched(id, source) {
    const title = chats.find((chat) => chat.id === source.thread)?.title;
    if (title) return { id, title: "Side chat", source: { ...source, title } };
    const listed = await get("/threads", {}).then(({ threads }) => threads.find((chat) => chat.id === id), () => undefined);
    return listed ?? { id, title: "Side chat" };
  }
  /**
   * Makes a side chat that continues from a message, and opens it once the server says that it is there. Nothing is
   * sent in it. After a lost answer the chat may exist, so nothing is tried again by itself. When the owner asks again
   * for the same message, that is the same request, which cannot make a second chat.
   */
  async function branch(message) {
    if (branching) return;
    branching = true;
    const from = thread, key = `${from}/${message}`;
    const requestId = unsure?.key === key ? unsure.requestId : crypto.randomUUID();
    say(() => t("chat.branch.opening", "Opening a side chat…"));
    const response = await post("/threads", { source: { thread: from, message }, requestId }).catch(() => undefined);
    const refused = response?.status >= 400 && response.status < 500;
    const answer = await (refused ? response.text() : response?.json())?.catch(() => undefined);
    const confirmed = response?.ok && answer?.ok && /^\d+$/.test(answer.id);
    const chat = confirmed ? await branched(answer.id, { thread: from, message }) : undefined;
    branching = false;
    if (refused) return say(answer || (() => t("state.failed", "That didn’t go through. Try again.")), true);
    if (!chat) {
      unsure = { key, requestId };
      return say(() => t("chat.branch.unsure", "Couldn’t confirm the side chat. Check the chat list before trying again."), true);
    }
    unsure = undefined;
    addMade(chat);
    // Someone who went to another chat meanwhile stays there. The new one is in the list.
    if (thread === from) openNew(chat.id);
  }
  window.addEventListener("zorro-menu", async ({ detail: id }) => {
    const item = items.get(id);
    if (!item) return;
    const from = thread, hidden = marks.hidden.includes(id), mine = item.role === "owner", current = marks.reactions[id];
    // Zorro reads replies and reactions, and a channel's chat takes neither from here.
    const silent = hidden || !!openChannel();
    const taken = await ask({
      title: mine ? "Your message" : "Zorro’s message",
      emoji: silent ? undefined : { current },
      actions: [
        ...(silent ? [] : [{ value: "reply", label: t("chat.reply", "Reply") }]),
        ...(hidden || item.role === "note" ? []
          : [{ value: "branch", label: t("chat.branch", "Continue in side chat"), disabled: branching }]),
        { value: "copy", label: t("chat.message.copy", "Copy text") },
        hidden ? { value: "show", label: t("chat.message.show", "Let Zorro see it again") }
          : { value: "hide", label: t("chat.message.hide", "Hide from Zorro") },
        ...(mine ? [{ value: "delete turn", label: "Delete with Zorro’s replies", danger: true }] : []),
        { value: "delete", label: mine ? "Delete only this message" : t("chat.message.delete", "Delete message"), danger: true },
      ],
    });
    if (!taken || from !== thread) return;
    if (taken.startsWith("react ")) {
      const emoji = taken.slice(6);
      await change("/messages/react", { thread, id, emoji: emoji === current ? undefined : emoji });
    } else if (taken === "reply") setReply(id);
    else if (taken === "branch") await branch(id);
    else if (taken === "copy") {
      const copied = await navigator.clipboard?.writeText(item.text).then(() => true, () => false);
      say(copied ? t("chat.message.copied", "Copied.") : "This browser doesn’t allow copying here.", !copied);
    } else if (taken === "hide" || taken === "show") await changeContext(id, taken, false);
    else {
      const turn = taken === "delete turn";
      const sure = await ask({
        title: turn ? "Delete this message and its replies?" : "Delete this message?",
        about: "Zorro no longer sees it in this chat. What long-term memory already learned from it stays until you ask Zorro to forget it.",
        actions: [{ value: "yes", label: "Delete", danger: true }],
      });
      if (sure) await changeContext(id, "delete", turn);
    }
  });
  byId("replying").querySelector("button").onclick = () => {
    setReply(undefined);
    text.focus();
  };
  byId("latest").onclick = () => latest();
  byId("older").onclick = () => older();

  // ---- Messages on their way: shown from the moment they are sent until the server's copy is in the chat ----

  let outbox = []; // { id, thread, text, after, label, row }
  /** Puts them after everything the server sent. An older part of the chat is no place for them. */
  function showOutbox() {
    for (const { row } of outbox) row.remove();
    if (atLatest) live.before(...outbox.filter((sent) => sent.thread === thread).map(({ row }) => row));
  }
  function forget(sent) {
    sent?.row.remove();
    outbox = outbox.filter((other) => other !== sent);
  }
  const sentWith = (id) => outbox.find((sent) => sent.id === id);
  /**
   * Whether this is the server's copy. `clientId` is the id it was posted with, so the same words from another device are
   * told apart. Without one, as from an older server, it is told by the words and by being newer.
   */
  const isCopy = (message, sent) => message.role === "owner" && (message.clientId
    ? message.clientId === sent.id
    : message.text === sent.text && Number(message.id) > sent.after);
  let attempt = {}; // the message sent last, and the newest one in the chat when it was first tried
  window.addEventListener("zorro-sending", ({ detail: { id, thread, text, attachments } }) => {
    forget(sentWith(id));
    if (attempt.id !== id) attempt = { id, after: Number([...items.keys()].at(-1) ?? 0) };
    const label = worded(make("span"), () => t("chat.sending", "Sending…"));
    const bubble = make("div", { className: "bubble", textContent: text });
    if (!text) worded(bubble, () => t("chat.files", `${attachments} ${attachments === 1 ? "file" : "files"}`, { count: attachments }));
    const row = make("div", { className: "owner sending" }, bubble, make("div", { className: "tools" }, label));
    // The log is read out as it grows, and the server's copy follows.
    row.setAttribute("aria-hidden", "true");
    // Told by its words, only something newer can be this message. The owner may have written the same words before.
    outbox.push({ id, thread, text, after: attempt.after, label, row });
    showOutbox();
    if (atLatest) log.scrollTop = log.scrollHeight;
  });
  window.addEventListener("zorro-accepted", ({ detail: { id } }) => {
    const sent = sentWith(id);
    if (!sent) return;
    worded(sent.label, () => t("chat.sent", "Sent"));
    // Sent again after only the answer got lost: the server's copy is in the chat already and will not come again.
    if (sent.thread === thread && [...items.values()].some((item) => isCopy(item, sent))) forget(sent);
  });
  window.addEventListener("zorro-unsent", ({ detail: { id } }) => forget(sentWith(id)));
  window.addEventListener("zorro-event", ({ detail: event }) => {
    // The page announces a made-up history, without marks, when it opens another chat.
    const arrived = event.type === "message" ? [event.message] : event.type === "history" && event.marks ? event.messages : [];
    if (!outbox.length || !arrived.length) return;
    for (const message of arrived) forget(outbox.find((sent) => sent.thread === thread && isCopy(message, sent)));
    // The page draws what arrived right after this.
    queueMicrotask(showOutbox);
  });
  window.addEventListener("zorro-thread", showOutbox);

  // ---- Search ----

  const words = byId("words"), results = byId("results"), here = byId("here");
  let searches = 0, typing;
  /** The text with each word marked. */
  function marked(content, query) {
    const parts = query.toLowerCase().split(/\s+/).filter(Boolean).map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    const found = make("span");
    for (const [i, part] of content.split(new RegExp(`(${parts.join("|")})`, "gi")).entries())
      found.append(i % 2 ? make("mark", { textContent: part }) : part);
    return found;
  }
  /** Who wrote a hit, and in which chat. */
  function source(hit) {
    const title = nameOf({ id: hit.thread, title: hit.title });
    return hit.role === "owner" ? t("search.by.you", `You in ${title}`, { title }) : t("search.by.zorro", `Zorro in ${title}`, { title });
  }
  async function search(before) {
    const query = words.value.trim(), mine = ++searches;
    searching = !!query;
    byId("scope").hidden = results.hidden = !query;
    arrange();
    if (!query) return;
    let page;
    try {
      page = await get("/search", { q: query, thread: here.checked ? thread : undefined, before });
    } catch {
      if (mine === searches) results.replaceChildren(worded(make("p"), () => t("search.failed", "Search didn’t work. Try again.")));
      return;
    }
    if (mine !== searches) return;
    const list = make("ul", {}, ...page.results.map((hit) =>
      make("li", {}, make("a", { href: `#thread/${hit.thread}/message/${hit.id}` },
        make("span", { className: "name" }, worded(make("b"), () => source(hit)), ...(hit.at ? [when(hit.at)] : [])),
        make("small", {}, marked(plain(hit.text), query))))));
    // A hit that is already the address does not change it, so the page would not hear about the tap.
    list.onclick = (event) => {
      const link = event.target.closest("a");
      if (!link) return;
      event.preventDefault();
      const [, id, , message] = link.hash.split("/");
      browse(false);
      visit(id, message);
    };
    if (!before) results.replaceChildren();
    results.querySelector("button")?.remove();
    results.append(page.results.length || before ? list : worded(make("p"), () => t("search.none.messages", "No messages found.")));
    if (page.more) {
      const more = worded(make("button", { type: "button", className: "plain" }), () => t("search.more", "More results"));
      more.onclick = () => search(page.results.at(-1).id);
      results.append(more);
    }
  }
  words.oninput = () => {
    clearTimeout(typing);
    typing = setTimeout(search, 250);
  };
  here.onchange = () => search();
  byId("find").onsubmit = (event) => {
    event.preventDefault();
    clearTimeout(typing);
    search();
  };

  // ---- Another language: the same things again in other words, without asking the server ----

  window.addEventListener("zorro-language", () => {
    showCount(shownCount);
    // Until the list is there, the page shows the title it came with.
    if (chats.length) showChats();
    for (const root of [results, ...outbox.map(({ row }) => row)]) reword(root);
    showAges();
  });

  // ---- The width of the chat list ----

  const WIDTH = "zorro:side-width", LEAST = 196, USUAL = 240, MOST = 320;
  const grip = byId("grip");
  let width = USUAL, drag;
  function resize(to) {
    width = Math.min(MOST, Math.max(LEAST, Math.round(to)));
    byId("side").style.setProperty("--side-width", `${width}px`);
    grip.setAttribute("aria-valuenow", String(width));
  }
  const keepWidth = () => remember(WIDTH, width === USUAL ? "" : String(width));
  const chosen = Number(recall(WIDTH));
  if (chosen) resize(chosen);
  grip.addEventListener("keydown", (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const to = { ArrowLeft: width - 8, ArrowRight: width + 8, Home: LEAST, End: MOST, Enter: USUAL }[event.key];
    if (!to) return;
    event.preventDefault();
    resize(to);
    keepWidth();
  });
  grip.addEventListener("dblclick", () => {
    resize(USUAL);
    keepWidth();
  });
  grip.addEventListener("pointerdown", (event) => {
    if (event.button) return;
    grip.setPointerCapture(event.pointerId);
    drag = { from: event.clientX, width };
  });
  grip.addEventListener("pointermove", (event) => { if (drag) resize(drag.width + event.clientX - drag.from); });
  // Also when the pointer is lost in the middle of it.
  grip.addEventListener("lostpointercapture", () => {
    drag = undefined;
    keepWidth();
  });

  // ---- The chat list on a narrow screen ----

  function browse(open) {
    const was = document.body.classList.contains("browsing");
    document.body.classList.toggle("browsing", open);
    byId("menu").setAttribute("aria-expanded", String(open));
    if (open) {
      inArchive = false;
      arrange();
      (searching ? words : byId("new")).focus();
    } else if (was) byId("menu").focus();
  }
  byId("menu").onclick = () => browse(!document.body.classList.contains("browsing"));
  byId("scrim").onclick = () => browse(false);
  for (const id of ["threads", "archived"])
    byId(id).addEventListener("click", (event) => { if (event.target.closest("a")) browse(false); });
  // Before voice.js, for which Escape ends dictation.
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.isComposing) return;
    // The browser closes this menu itself, and only the menu.
    if (byId("list-menu").matches(":popover-open")) return;
    if (document.body.classList.contains("browsing")) browse(false);
    else if (reply && document.activeElement === text) setReply(undefined);
    else if (inArchive && !document.querySelector("dialog[open]") && document.activeElement?.closest?.("#archive")) showArchive(false);
    else return;
    event.preventDefault();
  }, true);
})();
