/** Line edits to a standing file: what a model may propose, and what the file looks like with them. */
import type { Standing } from "./claims.ts";
import type { Support } from "./reconciliation-evidence.ts";
import { sensitive } from "./screen.ts";

export const MAX_EDITS = 15;
export const MAX_LINE = 400;
export const LIMITS: Record<Standing, { lines: number; bytes: number }> = {
  "MEMORY.md": { lines: 120, bytes: 12_000 },
  "USER.md": { lines: 40, bytes: 4_000 },
};
export const WITHHELD = "[withheld]";

export type Edit = {
  /** Given here, in the order of the proposal. Reviews name edits by it. */
  id: string;
  /** Counted from 1 in the file as it was. An insertion goes below this line, or is at 0 in an empty file. */
  line: number;
  /** That line, word for word. */
  old: string;
  /** Ids of the memories behind the edit. */
  support: string[];
} & ({ op: "replace" | "insert"; text: string } | { op: "demote" });

export type Staged = {
  edits: readonly Edit[];
  lines: string[];
  text: string;
  /** The exact lines that leave the file, for the daily log. */
  demoted: string[];
  /** At least as much is touched as is kept. */
  broad: boolean;
};

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const body = (line: string) => line.replace(/^\s*(?:[-*+]\s+)?/, "").trimEnd();
const wording = (line: string) => body(line).replace(/\s+/g, " ").toLowerCase();
/** Never shown to a model, changed, or copied to the log. */
const denied = (line: string) => sensitive(body(line));
/** Blank lines, headings and other structure stay as the file has them. */
const structural = (line: string) => /^\s*(?:$|#|```|~~~|<!--|-{3,}\s*$)/.test(line);

export function toLines(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/** The lines as a model sees them. */
export const numbered = (lines: readonly string[]) =>
  lines.map((line, index) => ({ line: index + 1, text: denied(line) ? WITHHELD : line }));

const writable = (text: unknown): text is string =>
  typeof text === "string" &&
  text.length <= MAX_LINE &&
  /^ {0,8}- \S/.test(text) &&
  !/[\p{Cc}\p{Zl}\p{Zp}]|<!--/u.test(text) &&
  !denied(text);

function readEdit(
  value: unknown,
  id: string,
  lines: readonly string[],
  support: ReadonlyMap<string, Support>,
): Edit | undefined {
  if (!isRecord(value)) return undefined;
  const { op, line, old, text } = value;
  if (op !== "replace" && op !== "insert" && op !== "demote") return undefined;
  if (typeof line !== "number" || !Number.isInteger(line) || typeof old !== "string") return undefined;
  const target = op === "insert" && line === 0 && !lines.length ? "" : lines[line - 1];
  if (target === undefined || target !== old || denied(target)) return undefined;
  if (op !== "insert" && structural(target)) return undefined;

  if (!Array.isArray(value.support) || !value.support.length) return undefined;
  const cited = value.support.map((key: unknown) => (typeof key === "string" ? support.get(key) : undefined));
  if (!cited.every((memory) => memory !== undefined)) return undefined;
  const base = { id, line, old, support: [...new Set(cited.map((memory) => memory.id))] };
  if (op === "demote") return { ...base, op };
  if (!writable(text) || text === old || cited.some((memory) => memory.lapsed)) return undefined;
  return { ...base, op, text };
}

/** Drops edits that compete for a line, and new text that the file would then say twice. */
export function settle(lines: readonly string[], edits: readonly Edit[]): Edit[] {
  const changes = new Map<number, number>();
  for (const { op, line } of edits) if (op !== "insert") changes.set(line, (changes.get(line) ?? 0) + 1);
  const seen = new Set(lines.flatMap((line, index) => (changes.get(index + 1) === 1 ? [] : [wording(line)])));
  return edits.filter((edit) => {
    if (edit.op !== "insert" && changes.get(edit.line) !== 1) return false;
    if (edit.op === "demote") return true;
    const said = wording(edit.text);
    if (seen.has(said)) return false;
    seen.add(said);
    return true;
  });
}

/** The proposal's sound edits. Undefined when the answer as a whole cannot be used. */
export function readEdits(
  answer: unknown,
  lines: readonly string[],
  memories: readonly Support[],
): Edit[] | undefined {
  if (!isRecord(answer)) return undefined;
  const proposed: unknown = answer.edits;
  if (!Array.isArray(proposed) || proposed.length > MAX_EDITS) return undefined;
  const support = new Map(memories.map((memory) => [memory.id, memory]));
  return settle(
    lines,
    proposed.flatMap((value: unknown, index) => readEdit(value, `e${index + 1}`, lines, support) ?? []),
  );
}

export const byteLength = (text: string) => Buffer.byteLength(text, "utf8");

/** The file with these edits, or undefined when it would be too large. A file that already is may shrink in steps. */
export function stage(
  file: Standing,
  text: string,
  lines: readonly string[],
  edits: readonly Edit[],
): Staged | undefined {
  const added = (line: number) =>
    edits.flatMap((edit) => (edit.op === "insert" && edit.line === line ? [edit.text] : []));
  const demoted: string[] = [];
  const next = added(0);
  lines.forEach((line, index) => {
    const change = edits.find((edit) => edit.op !== "insert" && edit.line === index + 1);
    if (!change) next.push(line);
    else if (change.op === "demote") demoted.push(line);
    else next.push(change.text);
    next.push(...added(index + 1));
  });
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const result = next.map((line) => line + eol).join("");

  const limit = LIMITS[file];
  const fits = (after: number, before: number, max: number) => after <= max || after < before;
  if (!fits(next.length, lines.length, limit.lines)) return undefined;
  if (!fits(byteLength(result), byteLength(text), limit.bytes)) return undefined;

  const content = lines.filter((line) => !structural(line)).length;
  const kept = content - edits.filter(({ op }) => op !== "insert").length;
  return { edits, lines: next, text: result, demoted, broad: edits.length >= kept };
}
