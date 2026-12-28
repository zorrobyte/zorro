/** What the trace is made of. Everything here is derived when it is asked for, and none of it is stored. */
import type { Zorro } from "../../src/plugin.ts";

export const KINDS = ["job", "notice", "specialist", "approval", "action"] as const;
export type Kind = (typeof KINDS)[number];

/**
 * What an entry's own status means to the owner. "waiting": for a decision, a turn or another attempt. "attention": it
 * went wrong, or nobody knows whether it worked. "ended": it was declined, stopped or lapsed, so nothing came of it.
 */
export const STATES = ["waiting", "active", "done", "attention", "ended"] as const;
export type State = (typeof STATES)[number];

export const SOURCE_IDS = [
  "jobs",
  "notices",
  "alerts",
  "specialists",
  "actions",
  "connections",
  "workspace",
  "computer",
  "machines",
] as const;
export type SourceId = (typeof SOURCE_IDS)[number];

/** Who it traces back to, as far as that was recorded. */
export type Origin = { by: "owner" | "schedule" | "zorro" | "unknown"; text: string };
export const UNRECORDED: Origin = { by: "unknown", text: "What led to it was not recorded" };

/** One recorded fact. */
export type Evidence =
  | { type: "time"; label: string; at: number }
  | { type: "count"; label: string; count: number }
  | { type: "fact"; label: string; text: string };

export type Link =
  /** Where the plugin itself shows it, on this server. */
  | { type: "page"; label: string; href: string }
  /** Another entry of the trace. */
  | { type: "entry"; label: string; key: string };

export type Entry = {
  /** Unique over all sources, and the same at every look. */
  key: string;
  kind: Kind;
  source: SourceId;
  at: number;
  title: string;
  /** The word the plugin itself uses. */
  status: string;
  state: State;
  /** What that status does and does not say, in a sentence of our own. */
  summary: string;
  origin: Origin;
  evidence: Evidence[];
  links: Link[];
};

/** What a status means. */
export type Meaning = { state: State; summary: string };

export type Reading = {
  zorro: Zorro;
  now: number;
  /** Reads a fixed GET route. Undefined when no plugin serves it; throws when the plugin fails. */
  get<T>(path: string): Promise<T | undefined>;
};

export type Source = {
  id: SourceId;
  name: string;
  /** The folder in plugins/ whose records these are. When the configuration has it off, nothing is read. */
  plugin: string;
  /** How far back it goes. */
  keeps: string;
  /** "off": the plugin runs, but this part of it is switched off. "missing": no plugin answers. */
  read(reading: Reading): Promise<Entry[] | "off" | "missing">;
};

export type SourceReport = Pick<Source, "id" | "name" | "keeps"> & {
  state: "on" | "off" | "missing" | "error";
};

export const time = (label: string, at: number): Evidence => ({ type: "time", label, at });
export const count = (label: string, value: number): Evidence => ({ type: "count", label, count: value });
export const fact = (label: string, text: string): Evidence => ({ type: "fact", label, text: brief(text) });
export const page = (label: string, href: string): Link => ({ type: "page", label, href });
export const entryLink = (label: string, key: string): Link => ({ type: "entry", label, key });

const BRIEF = 200;
/** One short line. Only names and titles go through here; longer texts stay with the plugin that has them. */
export function brief(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > BRIEF ? `${line.slice(0, BRIEF).toWellFormed()}…` : line;
}

/** The meaning of a status. One that a later version of the plugin adds is shown as it is and not guessed at. */
export const meaningOf = (known: Readonly<Record<string, Meaning>>, status: string): Meaning =>
  Object.hasOwn(known, status)
    ? known[status]!
    : { state: "attention", summary: "This page does not know this status. See where it was recorded." };
