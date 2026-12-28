/**
 * What the owner chose on the preferences page. The model and thinking level are kept in preferences.json; a field that
 * is absent follows config.yaml, which is only ever read. The name and persona live in IDENTITY.md and SOUL.md, see
 * identity.ts. Errors here never quote what a file or a request contains.
 */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Config } from "../../src/config.ts";

export type Thinking = Config["thinking"];
export const THINKING: readonly Thinking[] = ["off", "low", "high", "xhigh"];

export interface Preferences {
  /** In the file only from before IDENTITY.md. It is adopted from there once. */
  name?: string;
  /** In the file only from before SOUL.md. It is adopted from there once. */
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

export function checkName(value: unknown): string {
  const name = text(value, "name", MAX_NAME);
  if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(name)) throw new PreferenceError("Keep the name on one line.");
  return name;
}

const FIELDS: Record<keyof Preferences, (value: unknown) => string> = {
  name: checkName,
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

export const writePreferences = (home: string, saved: Preferences): Promise<void> =>
  replaceWhole(fileIn(home), `${JSON.stringify(saved, null, 2)}\n`);

/**
 * Replaces a file as a whole, privately, so a crash leaves either the old content or the new one. `check` runs last and
 * stops the change by throwing.
 */
export async function replaceWhole(
  path: string,
  content: string,
  check?: () => Promise<void>,
): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(content);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await check?.();
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}
