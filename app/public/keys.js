/**
 * The shortcuts that no other part of the client has. Optional: without this file only they are missing.
 *
 *   Cmd+J         the chat, ready to write in
 *   Cmd+Shift+K   search in the open chat
 *   Shift+Esc     back to the message box
 *   Esc           stops the answer being written, when it has nothing else to close or cancel
 *   Cmd+P         files, only in the desktop app: in a browser these keys print
 *
 * Off the Mac it is Ctrl instead of Cmd. A key that another part has handled is left alone.
 *
 *   window.zorroKeys.rows()   those that work on this page, for a list of shortcuts:
 *                             { id, label, keys: ["⇧", "⌘", "K"], text: "⇧⌘K", run }
 *
 * Load it before shell.js, which can then list the rows.
 */
(() => {
  "use strict";
  // In a frame the keys would act on the frame and not on what the owner sees around it.
  if (window.zorroKeys || window.parent !== window) return;
  const byId = (id) => document.getElementById(id);
  const mac = /mac|iphone|ipad/i.test(navigator.platform);
  /** The desktop app has no command to print. A browser has, and it is the only way to print or save a chat as PDF. */
  const desktop = /\bElectron\//.test(navigator.userAgent);

  /** A text of the interface. One that language.js does not have is shown in English. */
  function t(key, english) {
    const text = window.zorroLanguage?.t(key) ?? key;
    return text === key ? english : text;
  }

  // ---- What is going on in the page ----

  /** The chat's message box, on the page that has one. */
  const composer = () => byId("form") && byId("text");
  const searchBox = () => composer() && byId("here") && byId("words");
  const editable = (element) =>
    !!element && (element.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(element.tagName));

  /** Something lies over the page and has the keys. The search of finder.js is in a shadow root of its own. */
  const covered = () => !!document.fullscreenElement
    || !!document.querySelector("dialog[open], [popover]:popover-open, details.menu[open]")
    || !!document.querySelector("zorro-finder")?.shadowRoot?.querySelector("dialog[open]");
  /** What nav.js, voice.js and call.js close or end with Escape. */
  const ESCAPABLE = ["body.browsing", "#voice-ask:not([hidden])", "#voice-panel:not([hidden])", "#voice-mic.on",
    "#voice-live.on", "#zorro-call:not([hidden])"].join(", ");

  /** Text is selected, or the owner is searching, replying or writing somewhere else. */
  function occupied() {
    const active = document.activeElement, box = composer();
    if (editable(active) && active !== box) return true;
    if (box.selectionStart !== box.selectionEnd || String(window.getSelection() ?? "")) return true;
    return !!byId("words")?.value.trim() || byId("replying")?.hidden === false;
  }
  /** The page's own button offers to stop, and an answer is being written: not one that waits for the owner. */
  function stoppable() {
    const go = byId("go");
    return !!go && !go.hidden && !go.disabled && go.classList.contains("stop")
      && byId("status")?.dataset.state === "working"
      && !byId("media-list")?.childElementCount; // With files the same button is about those.
  }

  // ---- What the keys do ----

  function openChat() {
    if (!composer()) return location.assign("/");
    if (document.body.classList.contains("browsing")) byId("scrim").click();
    composer().focus();
  }
  function searchHere() {
    const words = searchBox(), here = byId("here"), menu = byId("menu"), { classList } = document.body;
    // On a narrow screen the search is in the drawer, on a wide one in a column that can be folded.
    if (menu?.offsetParent && !classList.contains("browsing")) menu.click();
    if (classList.contains("side-closed")) byId("collapse")?.click();
    if (!here.checked) {
      here.checked = true;
      // What was found in all chats is searched again.
      if (words.value.trim()) here.dispatchEvent(new Event("change", { bubbles: true }));
    }
    words.focus();
    words.select();
  }
  function findFiles() {
    const field = ["/gallery", "/files"].includes(location.pathname) && document.querySelector("input#find");
    if (field && field.offsetParent) field.focus();
    else window.zorroSearch();
  }

  /** `when` says whether the page has it at all, `ready` whether it may be used at this moment. */
  const SHORTCUTS = [
    { id: "chat", label: () => t("shortcut.chat", "Open the chat"), key: "j", run: openChat,
      // Leaving the page would lose what is being written on it.
      ready: () => !!composer() || !editable(document.activeElement) },
    { id: "here", label: () => t("shortcut.here", "Search in this chat"), key: "k", shift: true, run: searchHere,
      when: () => !!searchBox() },
    { id: "compose", label: () => t("shortcut.compose", "Go to the message box"), key: "escape", shift: true,
      run: openChat, when: () => !!composer() },
    { id: "stop", label: () => t("shortcut.stop", "Stop the answer"), key: "escape",
      run: () => { if (stoppable()) byId("go").click(); }, when: () => !!composer(),
      ready: () => stoppable() && !occupied() },
    { id: "files", label: () => t("shortcut.files", "Search files"), key: "p", run: findFiles,
      when: () => desktop && typeof window.zorroSearch === "function",
      // A document on show may be what the owner wants to print.
      ready: () => !document.querySelector("iframe") },
  ];
  const usable = () => SHORTCUTS.filter(({ when }) => !when || when());

  function keysOf({ key, shift }) {
    const shifted = shift ? [mac ? "⇧" : t("key.shift", "Shift")] : [];
    if (key === "escape") return [...shifted, t("key.escape", "Esc")];
    return mac ? [...shifted, "⌘", key.toUpperCase()] : [t("key.ctrl", "Ctrl"), ...shifted, key.toUpperCase()];
  }
  function matches({ key, shift = false }, event) {
    // Filling in a saved value sends a keydown without a key.
    if (event.key?.toLowerCase() !== key || event.shiftKey !== shift || event.altKey) return false;
    if (key === "escape") return !event.metaKey && !event.ctrlKey;
    // On a Mac, Ctrl+K and the like edit text.
    return mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  }

  /**
   * The Escape that had nothing to close when it was pressed. Asked before the other parts hear of it: voice.js ends a
   * dictation without marking the event as handled, and afterwards nothing shows that there was one.
   */
  let free;
  window.addEventListener("keydown", (event) => {
    free = event.key === "Escape" && !covered() && !document.querySelector(ESCAPABLE) ? event : undefined;
  }, true);
  // On the window and not in the capture phase, so that every other part comes first.
  window.addEventListener("keydown", (event) => {
    // 229 is a key that an input method uses. Safari sends it after the composition has ended.
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || document.hidden) return;
    const shortcut = usable().find((one) => matches(one, event));
    if (!shortcut || (shortcut.key === "escape" ? free !== event : covered())) return;
    if (shortcut.ready && !shortcut.ready()) return;
    event.preventDefault();
    if (!event.repeat) shortcut.run();
  });

  window.zorroKeys = Object.freeze({
    rows: () => usable().map((shortcut) => {
      const keys = keysOf(shortcut);
      return { id: shortcut.id, label: shortcut.label(), keys, text: keys.join(mac ? "" : "+"), run: shortcut.run };
    }),
  });
})();
