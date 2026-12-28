/**
 * The lines of a dated source. A fact is an ordinary bullet; what the archive needs to know about it follows in an HTML
 * comment, which Markdown does not show. The visible words count, so the owner can edit them. A bullet without a
 * comment is a note, by the owner or from before there were comments.
 */
import { createHash } from "node:crypto";
import type { Claim, Label, Standing } from "./claims.ts";

export const FOLDER = "memory";
export const STANDING: readonly Standing[] = ["MEMORY.md", "USER.md"];

const KINDS: readonly Claim["kind"][] = ["fact", "preference", "boundary", "event", "correction"];
const SALIENCES: readonly Claim["salience"][] = ["high", "normal", "low"];
const LABELS: readonly Label["type"][] = ["person", "group"];
const MAX_TEXT = 2_000;
export const MAX_QUOTE = 8_000;
const MAX_EVIDENCE = 100;
export const MAX_LABELS = 20;
export const MAX_NAME = 100;
/** The year 9999, the last one that a file name has room for. */
const MAX_TIME = Date.UTC(9999, 0, 1);

const DOCUMENT = /^(?:chat|owner|import)-[\w-]{1,128}$/;
const NOTES = /^note-\d{4}-\d{2}-\d{2}$/;
const ID = /^(?:m|note)-[0-9a-f]{32}$/;
const HASH = /^[0-9a-f]{64}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

const START = "<!-- zorro:memory ";

/** What is wrong, never with words out of a memory: errors get logged. */
export class ArchiveError extends Error {}

type Told = { id: string; doc: string; at: number };
export type ClaimMeta = Told & Omit<Claim, "text">;
export type Meta =
  | ({ op: "claim" } & ClaimMeta)
  /** A known fact was said again. */
  | ({ op: "seen" } & Told)
  /** A document is done: the facts it led to, and those that ended with it. */
  | { op: "done"; doc: string; at: number; ids: string[]; ended: string[] }
  /** A line that left a standing file. It is history, not a fact of its own. */
  | { op: "demoted"; id: string; file: Standing; at: number }
  /** All that stays of a forgotten fact. The hash keeps older documents from bringing its words back. */
  | ({ op: "forgotten"; gone: number; block: string } & Told);

export type Entry = { line: number; text: string; meta: Meta } | { line: number; text: string; note: string };

export const digestOf = (text: string) => createHash("sha256").update(text).digest("hex");
const hash = (...parts: (string | number)[]) => digestOf(JSON.stringify(parts));

/** Named after the place in a document, so that an id says nothing about the words. */
export const claimId = (document: string, index: number) =>
  `m-${hash("claim", document, index).slice(0, 32)}`;
export const demotionId = (page: { file: Standing; digest: string }, text: string) =>
  `m-${hash("demoted", page.file, page.digest, text).slice(0, 32)}`;

export const clean = (text: string) =>
  text
    .toWellFormed()
    .replace(/[\s\p{Cc}]+/gu, " ")
    .trim();
/** Two texts are the same when this is. */
export const keyOf = (text: string) => clean(text).normalize("NFKC");
export const blockOf = (text: string) => hash("block", keyOf(text));
/** The words of a Markdown line, without its bullet, number or heading marks. */
export const bare = (line: string) => clean(line.replace(/^\s*(?:(?:[-*+]|\d+[.)]|#{1,6})\s+)+/, ""));

export const isDate = (value: string) => {
  const at = /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(`${value}T00:00:00Z`) : Number.NaN;
  return !Number.isNaN(at) && new Date(at).toISOString().slice(0, 10) === value;
};
/** YYYY-MM-DD in the owner's time zone, matching the calendar of the archive. */
export const localDay = (at: number, timeZone?: string) =>
  new Date(at).toLocaleDateString("sv-SE", { timeZone });

/** A calendar date includes that entire day for the owner. A timestamp expires at the instant it names. */
export function expired(validUntil: string | undefined, now: number, today: string): boolean {
  if (!validUntil) return false;
  if (validUntil.length === 10) return !isDate(validUntil) || today > validUntil;
  return !(now < Date.parse(validUntil));
}
export const isDocument = (value: string) => DOCUMENT.test(value);
export const isTime = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) < MAX_TIME;

const string = (value: unknown): value is string => typeof value === "string";
const id = (value: unknown) => string(value) && ID.test(value);
const ids = (value: unknown) => Array.isArray(value) && value.every(id);
const source = (value: unknown) => string(value) && (DOCUMENT.test(value) || NOTES.test(value));

export const isLabels = (value: unknown): value is Label[] =>
  Array.isArray(value) &&
  value.length <= MAX_LABELS &&
  value.every(
    (label) =>
      LABELS.includes(label?.type) &&
      string(label.name) &&
      clean(label.name) !== "" &&
      label.name.length <= MAX_NAME,
  );
/** Two labels name the same person or group when this is the same. */
export const labelKey = ({ type, name }: Label) => `${type}:${keyOf(name).toLowerCase()}`;
/** Labels as they are stored, each once. */
export function tidyLabels(labels: readonly Label[]): Label[] {
  const found = new Map<string, Label>();
  for (const { type, name } of labels) {
    const label = { type, name: clean(name) };
    if (!found.has(labelKey(label))) found.set(labelKey(label), label);
  }
  return [...found.values()];
}

/** Whether everything about a claim but its text can be kept as it is. */
function sound(claim: Record<string, unknown>): boolean {
  const { kind, salience, confidence, quote, evidence, validUntil, supersedes, about } = claim;
  return (
    KINDS.includes(kind as Claim["kind"]) &&
    SALIENCES.includes(salience as Claim["salience"]) &&
    typeof confidence === "number" &&
    confidence >= 0 &&
    confidence <= 1 &&
    string(quote) &&
    quote.length <= MAX_QUOTE &&
    Array.isArray(evidence) &&
    evidence.length <= MAX_EVIDENCE &&
    evidence.every((item) => string(item) && item.length <= 200) &&
    (validUntil === undefined ||
      (string(validUntil) &&
        (isDate(validUntil) || (INSTANT.test(validUntil) && !Number.isNaN(Date.parse(validUntil)))))) &&
    (supersedes === undefined || id(supersedes)) &&
    (about === undefined || isLabels(about))
  );
}

/** A claim as it will be stored. Fails when it cannot be. */
export function checkClaim(claim: Claim): Claim {
  const text = string(claim.text) ? clean(claim.text) : "";
  if (!text || text.length > MAX_TEXT || !sound(claim)) throw new ArchiveError("A claim is not valid");
  const { kind, salience, confidence, quote, evidence, validUntil, supersedes, about } = claim;
  return {
    text,
    kind,
    salience,
    confidence,
    quote: quote.toWellFormed(),
    evidence: [...evidence],
    ...(validUntil === undefined ? {} : { validUntil }),
    ...(supersedes === undefined ? {} : { supersedes }),
    ...(about?.length ? { about: tidyLabels(about) } : {}),
  };
}

function isMeta(value: unknown): value is Meta {
  if (!value || typeof value !== "object") return false;
  const meta = value as Record<string, unknown>;
  if (!isTime(meta.at)) return false;
  switch (meta.op) {
    case "claim":
      return id(meta.id) && source(meta.doc) && sound(meta);
    case "seen":
      return id(meta.id) && source(meta.doc);
    case "done":
      return source(meta.doc) && ids(meta.ids) && ids(meta.ended);
    case "demoted":
      return id(meta.id) && STANDING.includes(meta.file as Standing);
    case "forgotten":
      return (
        id(meta.id) && source(meta.doc) && isTime(meta.gone) && string(meta.block) && HASH.test(meta.block)
      );
    default:
      return false;
  }
}

/** One line of a source. Neither the words nor the data can end the comment early or open another one. */
export function formatLine(meta: Meta, text = ""): string {
  const data = JSON.stringify(meta)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("--", "-\\u002d");
  return `${text ? `- ${text.replaceAll("<!--", "\\<!--")} ` : ""}${START}${data} -->`;
}

const BULLET = /^ {0,3}[-*+]\s+(.*)$/;

/**
 * Everything in a source that concerns the archive. A damaged comment is an error rather than skipped: it may be what
 * says that a fact ended or was forgotten.
 */
export function parseSource(path: string, day: string, content: string): Entry[] {
  const entries: Entry[] = [];
  let fence: string | undefined;
  let comment = false;
  for (const [index, raw] of content.split("\n").entries()) {
    const text = raw.replace(/\r$/, "");
    const line = index + 1;
    const start = text.search(/(?<!\\)<!--\s*zorro:memory\b/);
    if (start !== -1) {
      const [, data, after = ""] = /^<!-- zorro:memory (\{[^<>]*\}) -->(.*)$/.exec(text.slice(start)) ?? [];
      let meta: unknown;
      try {
        meta = JSON.parse(data ?? "");
      } catch {
        // Reported below, like data of the wrong shape.
      }
      const before = text.slice(0, start);
      // An owner who edits a fact may well type at the very end of its line.
      const words = clean(`${BULLET.exec(before)?.[1] ?? before} ${after}`).replaceAll("\\<!--", "<!--");
      const worded = isMeta(meta) && (meta.op === "claim" || meta.op === "demoted");
      if (!isMeta(meta) || worded !== (words !== "")) throw new ArchiveError(`${path}:${line} is damaged`);
      entries.push({ line, text: words, meta });
      continue;
    }

    // Bullets that Markdown shows as code, or not at all, are no notes.
    const mark = /^ {0,3}(`{3,}|~{3,})/.exec(text)?.[1];
    if (fence !== undefined) {
      if (mark?.startsWith(fence)) fence = undefined;
      continue;
    }
    if (comment) {
      comment = !text.includes("-->");
      continue;
    }
    if (mark) {
      fence = mark;
      continue;
    }
    const shown = text.replace(/<!--.*?-->/g, " ");
    comment = shown.includes("<!--");
    const words = clean(BULLET.exec(shown.replace(/<!--.*$/, ""))?.[1] ?? "");
    if (words)
      entries.push({ line, text: words, note: `note-${hash("note", day, keyOf(words)).slice(0, 32)}` });
  }
  return entries;
}
