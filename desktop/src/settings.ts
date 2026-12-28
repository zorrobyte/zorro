/**
 * The shell's own settings, in one JSON file. Nothing about Zorro's content or sign-in is stored here.
 * The atomic write is adapted from Friday's desktop shell (MIT, see NOTICE.md).
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseKeys, QUICK_CHAT_KEYS } from "./shortcuts.ts";
import { parseWindowState, type WindowState } from "./window-state.ts";

export interface Settings {
  origin: string | null;
  window: WindowState | null;
  closeToTray: boolean;
  keepAwake: boolean;
  globalShortcut: boolean;
  quickChat: boolean;
  /** Kept while quick chat is off. Always keys that parseKeys accepts. */
  quickChatKeys: string;
  /** The answer for each origin, so another server never inherits it. */
  notifications: Answers;
  /** Also for each origin. */
  microphone: Answers;
}

type Answers = Record<string, boolean>;

function parseAnswers(raw: unknown): Answers {
  const entries = Object.entries(typeof raw === "object" && raw !== null ? raw : {});
  return Object.fromEntries(entries.filter((entry): entry is [string, boolean] => typeof entry[1] === "boolean"));
}

/** Unknown or damaged fields fall back to their defaults. */
export function parseSettings(raw: unknown): Settings {
  const from = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  return {
    origin: typeof from.origin === "string" ? from.origin : null,
    window: parseWindowState(from.window),
    closeToTray: from.closeToTray !== false,
    keepAwake: from.keepAwake === true,
    globalShortcut: from.globalShortcut === true,
    quickChat: from.quickChat === true,
    quickChatKeys: parseKeys(from.quickChatKeys) ?? QUICK_CHAT_KEYS[0],
    notifications: parseAnswers(from.notifications),
    microphone: parseAnswers(from.microphone),
  };
}

export class SettingsStore {
  readonly #file: string;
  #value: Settings;

  /** Throws on a file that is not JSON: starting with defaults could silently connect to another server. */
  constructor(file: string) {
    this.#file = file;
    let text = "{}";
    try {
      text = readFileSync(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    try {
      this.#value = parseSettings(JSON.parse(text));
    } catch {
      throw Error(`The settings file is not valid JSON: ${file}`);
    }
  }

  get value(): Readonly<Settings> {
    return this.#value;
  }

  /** The change applies to this run even if it can't be saved. */
  update(change: Partial<Settings>): void {
    this.#value = { ...this.#value, ...change };
    const draft = `${this.#file}.${process.pid}.tmp`;
    try {
      mkdirSync(dirname(this.#file), { recursive: true });
      writeFileSync(draft, `${JSON.stringify(this.#value, null, 2)}\n`, { mode: 0o600 });
      renameSync(draft, this.#file); // A crash never leaves half a file.
    } catch (error) {
      console.error("Settings were not saved:", (error as Error).message);
    }
  }
}
