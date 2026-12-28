/**
 * What the owner chose on the preferences page, in a file of its own: config.yaml, persona.md and secrets.env are only
 * ever read. A field that is absent follows those files. Errors here never quote what the file or a request contains.
 */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Config } from "../../src/config.ts";

export type Thinking = Config["thinking"];
export const THINKING: readonly Thinking[] = ["off", "low", "high", "xhigh"];

export interface Preferences {
  name?: string;
  persona?: string;
  /** "provider/model" */
  model?: string;
  thinking?: Thinking;
}

export const DEFAULT_NAME = "Zorro";
export const MAX_NAME = 40;
export const MAX_PERSONA = 20_000;

/** A refusal in words for the owner. */
export class PreferenceError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

const text = (value: unknown, what: string, max: number) => {
  const trimmed = typeof value === "string" ? value.replace(/\r\n?/g, "\n").trim() : "";
  if (!trimmed) throw new PreferenceError(`Enter a ${what}.`);
  if (trimmed.length > max)
    throw new PreferenceError(`Keep the ${what} under ${max.toLocaleString("en-US")} characters.`);
  return trimmed;
};

const FIELDS: Record<keyof Preferences, (value: unknown) => string> = {
  name(value) {
    const name = text(value, "name", MAX_NAME);
    if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(name)) throw new PreferenceError("Keep the name on one line.");
    return name;
  },
  persona: (value) => text(value, "persona", MAX_PERSONA),
  model: (value) => text(value, "model", 500),
  thinking(value) {
    if (!THINKING.includes(value as Thinking)) throw new PreferenceError("Choose a thinking level.");
    return value as Thinking;
  },
};

/** The preferences after a change. `null` returns a field to its default, a field left out stays as it is. */
export function change(saved: Preferences, changes: Record<string, unknown>): Preferences {
  const next = { ...saved };
  for (const [key, value] of Object.entries(changes)) {
    if (!Object.hasOwn(FIELDS, key)) throw new PreferenceError("Unknown preference.");
    const field = key as keyof Preferences;
    if (value === null) delete next[field];
    else Object.assign(next, { [field]: FIELDS[field](value) });
  }
  return next;
}

const fileIn = (home: string) => join(home, "preferences.json");

/** A file that cannot be used counts as empty and is reported, so it never keeps Zorro from starting. */
export function readPreferences(home: string): { saved: Preferences; unreadable: boolean } {
  if (!existsSync(fileIn(home))) return { saved: {}, unreadable: false };
  try {
    const content: unknown = JSON.parse(readFileSync(fileIn(home), "utf8"));
    if (!content || typeof content !== "object" || Array.isArray(content)) throw new Error("Not a mapping");
    return { saved: change({}, content as Record<string, unknown>), unreadable: false };
  } catch {
    return { saved: {}, unreadable: true };
  }
}

/** Replaces the file as a whole, so a crash leaves either the old preferences or the new ones. */
export async function writePreferences(home: string, saved: Preferences): Promise<void> {
  const temporary = `${fileIn(home)}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(saved, null, 2)}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, fileIn(home));
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

/** The main agent's instructions: the chosen persona, or else `persona`, under the chosen name. */
export function instructionsFor(saved: Preferences, persona: string): string {
  const chosen = saved.persona ?? persona;
  return saved.name === undefined
    ? chosen
    : `Your name is ${saved.name}. Use it for yourself, whatever other name you are given below or in your tools.\n\n${chosen}`;
}
