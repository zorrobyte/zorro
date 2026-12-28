/** Which memories may support a change to a standing file, and in what form a model sees them. */
import type { Memory } from "./claims.ts";
import { sensitive } from "./screen.ts";

const MAX_MEMORIES = 200;
const MAX_CHARS = 40_000;
const HOUR = 3_600_000;

export type Support = Pick<
  Memory,
  | "id"
  | "text"
  | "kind"
  | "salience"
  | "confidence"
  | "quote"
  | "mentioned_at"
  | "reinforcedAt"
  | "validUntil"
> & {
  /** Its time is over. It can show that a line is out of date, but not support new text. */
  lapsed: boolean;
};

const said = (memory: Memory) => Date.parse(memory.mentioned_at);

/** A date without a time lasts until that day is over everywhere, as the owner's time zone is not known here. */
function lapsed(validUntil: string | undefined, at: number): boolean {
  if (!validUntil) return false;
  const end = Date.parse(validUntil) + (/^\d{4}-\d{2}-\d{2}$/.test(validUntil) ? 36 * HOUR : 0);
  return end <= at;
}

/** Corrections and boundaries first, then by salience. */
const rank = ({ kind, salience }: Memory) =>
  kind === "correction" || kind === "boundary" ? 0 : { high: 1, normal: 2, low: 3 }[salience];

/** The memories to work with, oldest first. `omitted` counts those left out for size. */
export function selectSupport(active: readonly Memory[], at: number) {
  const current = active.filter((memory) => memory.status === "active" && Number.isFinite(said(memory)));
  const byId = new Map(current.map((memory) => [memory.id, memory]));
  const replaced = new Set(
    current.flatMap((memory) => {
      const old = memory.supersedes === undefined ? undefined : byId.get(memory.supersedes);
      return old && old.id !== memory.id && said(old) <= said(memory) ? [old.id] : [];
    }),
  );
  const usable = [...byId.values()]
    .filter(({ id, text, quote }) => !replaced.has(id) && !sensitive(text) && !sensitive(quote))
    .sort((a, b) => rank(a) - rank(b) || said(b) - said(a));

  let room = MAX_CHARS;
  const chosen = usable
    .filter(({ text, quote }) => {
      const length = text.length + quote.length;
      if (length > room) return false;
      room -= length;
      return true;
    })
    .slice(0, MAX_MEMORIES)
    .sort((a, b) => said(a) - said(b));
  const memories = chosen.map(
    ({ id, text, kind, salience, confidence, quote, mentioned_at, reinforcedAt, validUntil }): Support => ({
      id,
      text,
      kind,
      salience,
      confidence,
      quote,
      mentioned_at,
      ...(reinforcedAt === undefined ? {} : { reinforcedAt }),
      ...(validUntil === undefined ? {} : { validUntil }),
      lapsed: lapsed(validUntil, at),
    }),
  );
  return { memories, omitted: usable.length - chosen.length };
}
