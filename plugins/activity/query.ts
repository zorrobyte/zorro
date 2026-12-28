/** Which entries were asked for, and one page of them. */
import { type Entry, KINDS, type Kind, SOURCE_IDS, type SourceId, STATES, type State } from "./types.ts";

export const MAX_LIMIT = 100;
const LIMIT = 30;

/** Where a page ended. The next one goes on with what is older, however much was added since. */
type Position = Pick<Entry, "at" | "key">;

export type Query = {
  kinds?: Kind[];
  states?: State[];
  sources?: SourceId[];
  /** Both ends count. */
  from?: number;
  to?: number;
  key?: string;
  after?: Position;
  limit: number;
};

const NAMES = ["kind", "state", "source", "from", "to", "key", "cursor", "limit"];

/** Newest first. Entries of the same moment keep one order, so that no page repeats or skips one. */
const newestFirst = (a: Position, b: Position) => b.at - a.at || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

const cursorOf = ({ at, key }: Position) => `${at}~${key}`;

/** The query, or a sentence that says what is wrong with it. A filter is never dropped silently. */
export function parseQuery(params: URLSearchParams): Query | string {
  for (const name of params.keys()) {
    if (!NAMES.includes(name)) return `There is no filter "${name.slice(0, 40).toWellFormed()}".`;
    if (params.getAll(name).length > 1) return `Give ${name} once.`;
  }
  const query: Query = { limit: LIMIT };

  const list = <T extends string>(name: string, allowed: readonly T[]): T[] | string | undefined => {
    const text = params.get(name);
    if (text === null) return undefined;
    const values = text.split(",");
    return values.every((value): value is T => allowed.includes(value as T))
      ? values
      : `Expected ${name} to be one or more of ${allowed.join(", ")}.`;
  };
  const kinds = list("kind", KINDS);
  if (typeof kinds === "string") return kinds;
  if (kinds) query.kinds = kinds;
  const states = list("state", STATES);
  if (typeof states === "string") return states;
  if (states) query.states = states;
  const sources = list("source", SOURCE_IDS);
  if (typeof sources === "string") return sources;
  if (sources) query.sources = sources;

  for (const name of ["from", "to"] as const) {
    const text = params.get(name);
    if (text === null) continue;
    const at = /^\d{1,15}$/.test(text) ? Number(text) : Number.NaN;
    if (!Number.isSafeInteger(at)) return `Expected ${name} to be a time in milliseconds.`;
    query[name] = at;
  }

  const key = params.get("key");
  if (key !== null) {
    if (!key || key.length > 300) return "Expected the key of one entry.";
    query.key = key;
  }

  const cursor = params.get("cursor");
  if (cursor !== null) {
    const parts = /^(\d{1,15})~(.{1,300})$/.exec(cursor);
    if (!parts) return "Expected the cursor that came with the page before.";
    query.after = { at: Number(parts[1]), key: parts[2]! };
  }

  const limit = params.get("limit");
  if (limit !== null) {
    query.limit = /^\d{1,3}$/.test(limit) ? Number(limit) : 0;
    if (query.limit < 1 || query.limit > MAX_LIMIT) return `The limit must be between 1 and ${MAX_LIMIT}.`;
  }
  return query;
}

/** One page, with how many entries match in all, and the cursor of the next page if there is one. */
export function pageOf(entries: readonly Entry[], query: Query) {
  const { kinds, states, sources, from, to, key, after, limit } = query;
  const matching = entries
    .filter(
      (entry) =>
        (!kinds || kinds.includes(entry.kind)) &&
        (!states || states.includes(entry.state)) &&
        (!sources || sources.includes(entry.source)) &&
        (from === undefined || entry.at >= from) &&
        (to === undefined || entry.at <= to) &&
        (key === undefined || entry.key === key),
    )
    .sort(newestFirst);
  const rest = after ? matching.filter((entry) => newestFirst(after, entry) < 0) : matching;
  const items = rest.slice(0, limit);
  const last = items.at(-1);
  return {
    items,
    total: matching.length,
    ...(last && rest.length > limit ? { next: cursorOf(last) } : {}),
  };
}
