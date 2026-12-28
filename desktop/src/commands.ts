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
  network: { label: "Network", path: "/network", accelerator: "CmdOrCtrl+6" },
  activity: { label: "Activity Panel", path: "/desk", call: "zorroPanel", accelerator: "CmdOrCtrl+Shift+A" },
  settings: { label: "Settings…", path: "/preferences", call: "zorroSettings", accelerator: "CmdOrCtrl+," },
} as const satisfies Record<string, Command>;

export type CommandId = keyof typeof COMMANDS;

/** Gives true if the page has the function. Built only from the fixed names above. */
export function callScript(name: NonNullable<Command["call"]>): string {
  return `typeof window.${name} === "function" && (window.${name}(), true)`;
}
