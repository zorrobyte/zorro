/**
 * The frame around the chat and the desk: the icon rail, the shortcuts, and what the parts of the app offer each other.
 *
 *   window.zorroDraft(text)          puts text in the chat's message box, unsent. From another page it goes there first.
 *   window.zorroSearch()             finder.js
 *   window.zorroPanel(tab)           agent.js
 *   window.zorroSettings(category)   settings.js
 *   window.zorroCall()               call.js
 *   window.zorroKeys.rows()          keys.js, more shortcuts for the list of them
 *
 * Load this last: what a missing file would have offered then gets a plain replacement, and a key that another part
 * already handled is left alone. A plugin's page can load it too. The links in its #rail are for when this file is not
 * served, and give way to the real rail.
 */
(() => {
  "use strict";
  const byId = (id) => document.getElementById(id);
  const make = (tag, props = {}, ...children) => {
    const element = Object.assign(document.createElement(tag), props);
    element.append(...children);
    return element;
  };

  /** language.js, on a page that loads it. Without it everything is in English. */
  const language = window.zorroLanguage;
  /** A text of the interface. One that language.js does not have is shown in English. */
  function t(key, english) {
    const text = language?.t(key) ?? key;
    return text === key ? english : text;
  }
  /** What writes the words of a part, to run again in another language. The elements stay, and with them the focus. */
  const writers = new Map();
  function write(part, run) {
    writers.set(part, run);
    run();
  }
  window.addEventListener("zorro-language", () => { for (const run of writers.values()) run(); });

  const ICONS = {
    chat: '<path d="M20 11.5a7.5 7.5 0 0 1-7.5 7.5H5l1.4-2.9A7.5 7.5 0 1 1 20 11.5z"/>',
    search: '<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4 4"/>',
    feed: '<rect x="4" y="4.5" width="16" height="6" rx="2"/><path d="M4 15h16M4 19h10"/>',
    ideas: '<path d="M10 20.5h4M8.5 14.5a6 6 0 1 1 7 0c-.6.5-.9 1.2-.9 3H9.4c0-1.8-.3-2.5-.9-3z"/>',
    goals: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="4"/><circle cx="12" cy="12" r=".6" fill="currentColor"/>',
    library: '<rect x="4" y="4" width="16" height="16" rx="3"/><circle cx="9" cy="9" r="1.5"/><path d="M4.5 17L9 13l3.5 3 3-2.5 4 3.5"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    settings: '<path d="M4 7h9M19 7h1M4 17h1M11 17h9"/><circle cx="16" cy="7" r="2.5"/><circle cx="8" cy="17" r="2.5"/>',
    keys: '<rect x="3" y="6" width="18" height="12" rx="2.5"/><path d="M7 10h.01M11 10h.01M15 10h.01M17.5 10h.01M8 14h8"/>',
    side: '<rect x="4" y="5" width="16" height="14" rx="3"/><path d="M9.5 5v14"/>',
    call: '<path d="M6.5 4h2.8l1.5 4-2 1.5a11 11 0 0 0 5.7 5.7l1.5-2 4 1.5v2.8a2 2 0 0 1-2.2 2A15.5 15.5 0 0 1 4.5 6.2 2 2 0 0 1 6.5 4z"/>',
  };
  const icon = (name) =>
    `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;
  for (const element of document.querySelectorAll("[data-icon]"))
    element.insertAdjacentHTML("afterbegin", icon(element.dataset.icon));

  // ---- What the parts offer each other ----

  const DRAFT = "zorro:draft";
  const SEARCH = "zorro:search";
  /** What another page left for this one, once. */
  function take(key) {
    try {
      const waiting = sessionStorage.getItem(key);
      sessionStorage.removeItem(key);
      return waiting;
    } catch {
      return null; // Storage is blocked, so nothing can be waiting.
    }
  }
  /** The chat's message box, on the page that has one. */
  const composer = () => byId("form") && byId("text");
  window.zorroDraft = (draft) => {
    const words = String(draft ?? "");
    if (!words.trim()) return;
    const box = composer();
    if (!box) {
      sessionStorage.setItem(DRAFT, words);
      location.assign("/");
      return;
    }
    // What the owner was writing stays.
    box.value = box.value.trim() ? `${box.value.trimEnd()}\n${words}` : words;
    box.dispatchEvent(new Event("input", { bubbles: true }));
    box.focus();
    box.setSelectionRange(box.value.length, box.value.length);
  };

  /** The search box of the chat list. A page without one goes to the chat, where the search then opens. */
  window.zorroSearch ??= () => {
    const words = byId("words");
    if (!words) {
      try {
        sessionStorage.setItem(SEARCH, "open");
      } catch {
        // Storage is blocked: the owner opens the search there.
      }
      return location.assign("/");
    }
    if (byId("menu").offsetParent && !document.body.classList.contains("browsing")) byId("menu").click();
    fold(false);
    words.focus();
  };
  window.zorroPanel ??= () => location.assign("/desk#activity");
  window.zorroSettings ??= () => location.assign("/desk#settings");
  const canCall = () => typeof window.zorroCall === "function";

  // ---- The chat list beside the conversation ----

  const collapse = byId("collapse");
  const SIDE = "zorro:side";
  function fold(closed) {
    if (!collapse) return;
    document.body.classList.toggle("side-closed", closed);
    collapse.setAttribute("aria-expanded", String(!closed));
    try {
      localStorage.setItem(SIDE, closed ? "closed" : "");
    } catch {
      // Storage is blocked: the choice lasts until the page closes.
    }
  }
  const toggleSide = () => fold(!document.body.classList.contains("side-closed"));
  if (collapse) {
    collapse.onclick = toggleSide;
    try {
      if (localStorage.getItem(SIDE) === "closed") fold(true);
    } catch {
      // It starts open.
    }
  }

  async function newChat() {
    if (byId("new")) return byId("new").click();
    const response = await fetch("/threads", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    location.assign(response.ok ? `/#thread/${(await response.json()).id}` : "/");
  }

  // ---- Shortcuts ----

  const mac = /mac|iphone|ipad/i.test(navigator.platform);
  const SHORTCUTS = [
    { label: () => t("nav.search", "Search"), key: "k", run: () => window.zorroSearch() },
    { label: () => t("chats.new", "New chat"), key: "o", shift: true, run: newChat },
    { label: () => t("shortcut.side", "Show or hide side chats"), key: "b", run: toggleSide, when: () => !!collapse },
    { label: () => t("nav.settings", "Settings"), key: ",", run: () => window.zorroSettings() },
    { label: () => t("shortcut.call", "Start a call"), run: () => window.zorroCall(), when: canCall },
  ];
  const usable = () => SHORTCUTS.filter(({ hidden, when }) => !hidden && (!when || when()));
  const keysOf = (shortcut) => {
    if (shortcut.text) return shortcut.text();
    if (language) return language.shortcut(shortcut, mac);
    const { key, shift } = shortcut;
    return (mac ? `${shift ? "⇧" : ""}⌘` : `Ctrl+${shift ? "Shift+" : ""}`) + key.toUpperCase();
  };

  /** Off the Mac, Ctrl+J shows the browser's downloads. The desktop app has no such command. */
  const downloads = !mac && !/\bElectron\//.test(navigator.userAgent);
  // Before keys.js hears of it, and without preventDefault, so that the browser still does its own.
  if (downloads) window.addEventListener("keydown", (event) => {
    if (event.key?.toLowerCase() === "j" && event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey)
      event.stopImmediatePropagation();
  }, true);

  /** What keys.js adds. It listens for its keys itself, so here they are only listed, written as it writes them. */
  const added = () => (window.zorroKeys?.rows() ?? []).map((row) => {
    // Asked again each time, for the language of the moment.
    const now = () => window.zorroKeys.rows().find(({ id }) => id === row.id) ?? row;
    return {
      label: () => now().label,
      text: row.id === "chat" && downloads ? undefined : () => now().text,
      run: row.run,
    };
  });

  function showShortcuts() {
    byId("shortcuts")?.remove();
    const heading = make("h2", { id: "shortcuts-title" });
    const lines = [...usable(), ...added()].map((shortcut) => (
      { shortcut, name: make("span"), keys: (shortcut.key || shortcut.text) && make("kbd") }));
    const dialog = make("dialog", { id: "shortcuts" }, heading, ...lines.map(({ shortcut, name, keys }) => {
      const button = make("button", { type: "button" }, name);
      if (keys) button.append(keys);
      button.onclick = () => {
        dialog.close();
        void shortcut.run();
      };
      return button;
    }));
    write("shortcuts", () => {
      heading.textContent = t("nav.shortcuts", "Shortcuts");
      for (const { shortcut, name, keys } of lines) {
        name.textContent = shortcut.label();
        if (keys) keys.textContent = keysOf(shortcut);
      }
    });
    dialog.setAttribute("aria-labelledby", "shortcuts-title");
    dialog.addEventListener("click", (event) => { if (event.target === dialog) dialog.close(); });
    document.body.append(dialog);
    dialog.showModal();
  }
  window.addEventListener("keydown", (event) => {
    // On a Mac, Ctrl+K and the like edit text.
    if (event.defaultPrevented || event.isComposing || event.altKey || !(mac ? event.metaKey : event.ctrlKey)) return;
    if (document.querySelector("dialog[open]")) return;
    const pressed = event.key.toLowerCase();
    const shortcut = usable().find(({ key, shift = false }) => key === pressed && shift === event.shiftKey);
    if (!shortcut) return;
    event.preventDefault();
    void shortcut.run();
  });

  // ---- Pages that can be missing ----

  /** Elements that lead to something a plugin serves, with its path. Without the plugin they are hidden. */
  const optional = [];
  const needs = (path, element) => {
    optional.push({ path, element });
    return element;
  };
  /** HEAD asks whether something is there without running it. Offline says nothing about it, so the link stays. */
  const isServed = (path) => fetch(path, { method: "HEAD" }).then(({ status }) => status !== 404, () => true);
  const check = () => Promise.all([...new Set(optional.map(({ path }) => path))].map(async (path) => {
    const served = await isServed(path);
    for (const entry of optional) if (entry.path === path) entry.element.hidden = !served;
  }));
  // One more line in the shortcuts instead of one more icon in the rail. It is `hidden`, as an element would be, until
  // the server has answered.
  SHORTCUTS.push(needs("/help", {
    label: () => t("nav.help", "Help & support"),
    hidden: true,
    run: () => location.assign("/help"),
  }));

  // ---- The rail ----

  const rail = byId("rail");
  const links = []; // { href, element }
  const tabOf = (hash) => /^#([\w-]+)/.exec(hash)?.[1] ?? "feed";
  /** `/desk#goals?goal=7` is still the goals tab, and every view and file of the gallery is still the library. */
  function isCurrent(href) {
    const url = new URL(href, location.href);
    if (url.pathname !== location.pathname) return false;
    if (url.pathname === "/gallery") return true;
    if (url.search !== location.search) return false;
    return url.pathname !== "/desk" || tabOf(url.hash) === tabOf(location.hash);
  }
  function mark() {
    for (const { href, element } of links)
      if (isCurrent(href)) element.setAttribute("aria-current", "page");
      else element.removeAttribute("aria-current");
  }
  /** `label` gives the name in the language of the moment. */
  const named = (element, label) => {
    write(element, () => element.setAttribute("aria-label", label()));
    return element;
  };
  function railLink(label, href) {
    const element = named(make("a", { className: "item", href }), label);
    links.push({ href, element });
    return element;
  }
  const railButton = (label, run) =>
    named(make("button", { className: "item", type: "button", onclick: () => void run() }), label);
  const draw = (element, name) => {
    element.innerHTML = icon(name);
    return element;
  };

  const spaces = make("div", { className: "group" });
  /** An emoji is shown as it is. Anything else, such as the name of an icon, gives way to the title's first letter. */
  const signOf = ({ icon: sign, title }) =>
    typeof sign === "string" && sign && sign.length <= 12 && !/[\w<>/:.]/.test(sign) ? sign : ([...title.trim()][0] ?? "•").toUpperCase();
  async function loadSpaces() {
    const found = await fetch("/spaces/list").then((response) => (response.ok ? response.json() : undefined), () => undefined);
    if (!found) return;
    for (let at = links.length - 1; at >= 0; at--)
      if (links[at].space) for (const { element } of links.splice(at, 1)) writers.delete(element);
    spaces.replaceChildren(...found.spaces.slice(0, 8).map((space) => {
      const titled = () => space.title || t("nav.space.untitled", "Untitled space");
      const element = railLink(titled, `/spaces?id=${encodeURIComponent(space.id)}`);
      links.at(-1).space = true;
      // The sign can be a letter of the name, so the two are written together.
      write(element, () => {
        element.setAttribute("aria-label", titled());
        element.textContent = signOf({ icon: space.icon, title: titled() });
      });
      return element;
    }));
    mark();
  }

  /** What the owner calls it. A name is the same in every language. */
  let agentName = "Zorro";
  const avatar = railButton(() => agentName, () => window.zorroPanel());
  function buildRail() {
    avatar.classList.add("avatar");
    avatar.append(make("img", { src: "/mark.svg", alt: "" }));
    const chat = draw(railLink(() => t("nav.chat", "Chat"), "/"), "chat");
    chat.addEventListener("click", (event) => {
      // In the chat itself this leads to the main chat, without loading the page again.
      if (location.pathname !== "/" || event.metaKey || event.ctrlKey || event.shiftKey) return;
      event.preventDefault();
      location.hash = "#thread/main";
    });
    rail.replaceChildren(
      avatar,
      chat,
      draw(railButton(() => t("nav.search", "Search"), () => window.zorroSearch()), "search"),
      needs("/intelligence", draw(railLink(() => t("nav.feed", "Feed"), "/desk#feed"), "feed")),
      needs("/intelligence", draw(railLink(() => t("nav.ideas", "Ideas"), "/desk#ideas"), "ideas")),
      needs("/goals", draw(railLink(() => t("nav.goals", "Goals"), "/desk#goals"), "goals")),
      needs("/gallery", draw(railLink(() => t("nav.library", "Library"), "/gallery"), "library")),
      needs("/spaces", make("div", { className: "group spaces" }, spaces,
        draw(railLink(() => t("nav.space.add", "Add a space"), "/spaces"), "plus"))),
      make("div", { className: "group last" },
        draw(railButton(() => t("nav.settings", "Settings"), () => window.zorroSettings()), "settings"),
        draw(railButton(() => t("nav.shortcuts", "Shortcuts"), showShortcuts), "keys")),
    );
    // On a phone the rail is part of the drawer, which closes when something in it is chosen.
    rail.addEventListener("click", (event) => {
      point();
      if (event.target.closest(".item") && document.body.classList.contains("browsing")) byId("scrim").click();
    }, true);

    // One tooltip for all: the rail scrolls, so it would cut off any of its own.
    const tip = make("div", { id: "tip", hidden: true });
    tip.setAttribute("aria-hidden", "true");
    document.body.append(tip);
    let pointed;
    const nameTip = () => { if (pointed) tip.textContent = pointed.getAttribute("aria-label"); };
    // After the listener above, which has by then given the item its new name.
    window.addEventListener("zorro-language", nameTip);
    function point(item) {
      pointed = item;
      tip.hidden = !item;
      if (!item) return;
      const box = item.getBoundingClientRect();
      nameTip();
      tip.style.left = `${box.right + 8}px`;
      tip.style.top = `${box.top + box.height / 2}px`;
    }
    rail.addEventListener("pointerover", (event) => { if (event.pointerType !== "touch") point(event.target.closest(".item")); });
    rail.addEventListener("pointerleave", () => point());
    rail.addEventListener("focusin", ({ target }) => { if (target.matches(":focus-visible")) point(target.closest(".item")); });
    rail.addEventListener("focusout", () => point());
    rail.addEventListener("scroll", () => point());

    window.addEventListener("hashchange", mark);
    mark();
  }

  // ---- The header of the chat ----

  const agent = byId("agent"), call = byId("call");
  // agent.js makes this button open and close its panel. Without that file it leads to the desk.
  if (agent) agent.onclick ??= () => window.zorroPanel();
  if (call) {
    call.hidden = !canCall();
    call.onclick = () => window.zorroCall();
  }

  let profileRequest = 0, picture = "/mark.svg";
  const pictureUrl = (version) => version ? `/identity/avatar?v=${encodeURIComponent(version)}` : "/mark.svg";
  function setPicture(version) {
    ++profileRequest;
    const next = pictureUrl(version);
    picture = next;
    for (const image of document.querySelectorAll("#rail .avatar img, #agent > img, #agent-me img, #call-avatar img")) {
      if (image.getAttribute("src") === next) continue;
      image.onerror = () => {
        image.onerror = null;
        image.src = "/mark.svg";
      };
      image.src = picture;
    }
  }
  window.zorroAvatar = { current: () => picture, url: pictureUrl, set: setPicture };
  async function loadProfile() {
    const mine = ++profileRequest;
    const saved = await fetch("/preferences/state").then((response) => (response.ok ? response.json() : undefined)).catch(() => undefined);
    if (mine !== profileRequest || typeof saved?.name !== "string" || !saved.name) return;
    setPicture(saved.avatar?.version);
    agentName = saved.name;
    avatar.setAttribute("aria-label", agentName);
    if (byId("agent-name")) byId("agent-name").textContent = saved.name;
  }

  if (rail) buildRail();
  /** The page can stay open for days, while plugins are switched on or off and spaces come and go. */
  function refresh() {
    if (document.hidden) return;
    void check();
    if (rail) void loadSpaces();
    void loadProfile();
  }
  refresh();
  document.addEventListener("visibilitychange", refresh);
  if (composer()) window.zorroDraft(take(DRAFT));
  if (byId("words") && take(SEARCH)) window.zorroSearch();
})();
