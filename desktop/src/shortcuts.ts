/** The keys that work in every app, and which ones the owner may choose. No Electron, so plain Node can test it. */

export const SHOW_HIDE_KEYS = "Ctrl+Alt+Z";

/** Offered in the menu for quick chat, the default first. `settings.json` can hold others. */
export const QUICK_CHAT_KEYS = ["Ctrl+Alt+J", "Ctrl+Shift+Space", "Alt+Shift+J"] as const;

const MODIFIERS = ["Ctrl", "Alt", "Shift"];

/**
 * Keys in the one way they are written here, or undefined when they can't be used. These keys are taken away from every
 * other app, so they need two modifiers, and a letter or digit needs Alt: Ctrl+Shift+A and the like are ordinary
 * commands, also of Zorro.
 */
export function parseKeys(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const parts = raw.split("+").map((part) => part.trim().toLowerCase());
  const key = parts.pop() ?? "";
  const held = MODIFIERS.filter((modifier) => parts.includes(modifier.toLowerCase()));
  if (held.length < 2 || held.length !== parts.length || !/^([a-z0-9]|space)$/.test(key)) return undefined;
  if (key !== "space" && !held.includes("Alt")) return undefined;
  const keys = [...held, key === "space" ? "Space" : key.toUpperCase()].join("+");
  return keys === SHOW_HIDE_KEYS ? undefined : keys;
}
