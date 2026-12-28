/** Places and panels of the web client that the native menu can open. */
export interface Command {
  label: string;
  /** Opened directly, or when the page doesn't offer `call`, for example before sign-in. */
  path: string;
  /** A function the web client puts on `window`. */
  call?: "zorroSearch" | "zorroPanel" | "zorroSettings";
  accelerator?: string;
  /** The page listens for these keys itself, so the menu only shows them. */
  pageOwnsKeys?: boolean;
}

export const COMMANDS = {
  search: { label: "Search…", path: "/desk", call: "zorroSearch", accelerator: "CmdOrCtrl+K", pageOwnsKeys: true },
  chat: { label: "Chat", path: "/", accelerator: "CmdOrCtrl+1" },
  goals: { label: "Goals", path: "/desk#goals", accelerator: "CmdOrCtrl+2" },
  feed: { label: "Feed", path: "/desk#feed", accelerator: "CmdOrCtrl+3" },
  ideas: { label: "Ideas", path: "/desk#ideas", accelerator: "CmdOrCtrl+4" },
  gallery: { label: "Gallery", path: "/gallery", accelerator: "CmdOrCtrl+5" },
  activity: { label: "Activity Panel", path: "/desk", call: "zorroPanel", accelerator: "CmdOrCtrl+Shift+A" },
  settings: { label: "Settings…", path: "/preferences", call: "zorroSettings", accelerator: "CmdOrCtrl+," },
} as const satisfies Record<string, Command>;

export type CommandId = keyof typeof COMMANDS;

/** Gives true if the page has the function. Built only from the fixed names above. */
export function callScript(name: NonNullable<Command["call"]>): string {
  return `typeof window.${name} === "function" && (window.${name}(), true)`;
}

/**
 * Quick chat, asked of the page on show. In a chat it goes to the message box the way the client's own key does (keys.js),
 * and gives "here". Elsewhere it only answers: "busy" when leaving could lose something the owner is writing or end a
 * call, or else "leave". It never writes or sends anything.
 */
export const QUICK_CHAT_SCRIPT = `(() => {
  const box = document.getElementById("form") && document.getElementById("text");
  if (box) {
    const own = window.zorroKeys?.rows().find(({ id }) => id === "chat");
    if (own) own.run();
    else box.focus();
    return "here";
  }
  if (document.querySelector("dialog[open], #zorro-call:not([hidden])")) return "busy";
  const field = document.activeElement;
  if (field?.tagName === "IFRAME") return "busy";
  if (field?.isContentEditable && field.textContent.trim()) return "busy";
  const typed = "textarea, input:not([type=checkbox], [type=radio], [type=button], [type=submit], [type=search])";
  if (field?.matches(typed) && field.value.trim()) return "busy";
  const unsaved = (area) => area.value !== area.defaultValue && area.getClientRects().length > 0;
  return [...document.querySelectorAll("textarea")].some(unsaved) ? "busy" : "leave";
})()`;
