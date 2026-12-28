/** Recall over the memories read from the Markdown sources: what is relevant to a query, in a bounded amount. */
import type { Memory } from "./claims.ts";
import { indexTexts } from "./rank-text.ts";
import { compareMeaning, type Embed, keepVectors } from "./rank-vector.ts";
import { hasSecret } from "./screen.ts";

export interface RetrieveOptions {
  /** Rough size of the result as context. A memory that does not fit is left out, never cut. */
  tokens?: number;
  limit?: number;
  /** Pass the same function every time: vectors are reused per function. */
  embed?: Embed;
  now?: number;
}

const DAY = 86_400_000;
const MAX_QUERY = 1_500;
const PARAPHRASES = 2;
const PARAPHRASE_WEIGHT = 0.8;
/** Relevance, as a share of the best hit's, below which a memory is not worth its place. */
const MIN_OF_BEST = 0.35;
const MAX_QUOTE = 300;
const MAX_EVIDENCE = 16;

/** Where a memory is written, as path#line. */
export function cite(item: Memory): string {
  return `${item.path}#${item.line}`;
}

const time = (date: string | undefined) => Date.parse(date ?? "") || 0;
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
const bounded = (value: number | undefined, otherwise: number, most: number) =>
  value === undefined || Number.isNaN(value) ? otherwise : Math.min(most, Math.max(0, Math.trunc(value)));

/** A bare date holds until the end of that day here. A limit that cannot be read cannot be kept, so it has passed. */
function hasExpired(validUntil: string | undefined, now: number): boolean {
  if (!validUntil) return false;
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(validUntil);
  const end = day
    ? new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3]) + 1).getTime()
    : Date.parse(validUntil);
  return !(now < end);
}

/** A hit has to lead back to its line in the memory folder, without telling where that folder is. */
const isLinked = ({ uri, path, line }: Memory) =>
  uri.startsWith("memory://") &&
  Number.isInteger(line) &&
  line > 0 &&
  !/^(?:[/\\~]|[a-z]:)|(?:^|[/\\])\.\.(?:[/\\]|$)/i.test(path);

/** What still holds, newest first, whatever the order it came in. */
function current(items: readonly Memory[], now: number): Memory[] {
  const said = new Map(items.map(({ id, mentioned_at }) => [id, time(mentioned_at)]));
  const gone = new Set<string>();
  for (const { id, status, supersedes, mentioned_at } of items) {
    if (status === "forgotten" || status === "superseded") gone.add(id);
    // Also when the correction itself no longer holds: what it corrected must not come back.
    if (supersedes && supersedes !== id && time(mentioned_at) >= (said.get(supersedes) ?? 0))
      gone.add(supersedes);
  }
  const seen = new Set<string>();
  return items
    .filter(
      (item) =>
        item.status === "active" && !gone.has(item.id) && !hasExpired(item.validUntil, now) && isLinked(item),
    )
    .sort(
      (a, b) =>
        time(b.mentioned_at) - time(a.mentioned_at) || compare(a.id, b.id) || compare(cite(a), cite(b)),
    )
    .filter(({ id }) => !seen.has(id) && seen.add(id));
}

/** How much a memory is to be trusted and preferred. Small next to relevance: it orders memories that fit alike. */
function standing(item: Memory, now: number): number {
  const authority = item.document_id.startsWith("owner-")
    ? 0.1
    : item.document_id.startsWith("chat-")
      ? 0.05
      : 0;
  const salience = { high: 0.08, normal: 0, low: -0.08 }[item.salience] ?? 0;
  const confidence = 0.08 * Math.min(1, Math.max(0, item.confidence || 0));
  // The same message cited twice is one piece of evidence.
  const evidence = 0.025 * Math.min(3, Math.max(0, new Set(item.evidence).size - 1));
  const age = now - Math.max(time(item.mentioned_at), time(item.reinforcedAt));
  // A date in the future is a wrong clock, not news.
  const recency = age < -DAY ? 0 : 0.08 * 2 ** (-Math.max(0, age) / (90 * DAY));
  const kind = item.kind === "correction" || item.kind === "boundary" ? 0.03 : 0;
  return 1 + authority + salience + confidence + evidence + recency + kind;
}

/** Only the fields of the contract, each of limited size. The text stays on one line, so it cannot pose as others. */
function shown(item: Memory): Memory {
  const quote = hasSecret(item.quote) ? "" : oneLine(item.quote);
  return {
    id: item.id,
    text: oneLine(item.text),
    type: item.type,
    kind: item.kind,
    salience: item.salience,
    confidence: item.confidence,
    quote: quote.length > MAX_QUOTE ? `${quote.slice(0, MAX_QUOTE - 1).toWellFormed()}…` : quote,
    evidence: item.evidence.slice(0, MAX_EVIDENCE),
    document_id: item.document_id,
    mentioned_at: item.mentioned_at,
    uri: item.uri,
    path: item.path,
    line: item.line,
    status: item.status,
    ...(item.validUntil ? { validUntil: item.validUntil } : {}),
    ...(item.supersedes ? { supersedes: item.supersedes } : {}),
    ...(item.reinforcedAt ? { reinforcedAt: item.reinforcedAt } : {}),
  };
}

/** About four bytes a token, and a few tokens for the date and the marks around it. */
const cost = (item: Memory) => Math.ceil(Buffer.byteLength(`${item.text}${item.quote}${cite(item)}`) / 4) + 8;

/**
 * The memories that fit the queries, best first. The first query is what was asked, and up to two more may say the same
 * in other words. Finds nothing rather than something unrelated. The order of `items` does not matter.
 */
export async function retrieve(
  items: Memory[],
  queries: string[],
  options: RetrieveOptions = {},
): Promise<Memory[]> {
  const { embed, now = Date.now() } = options;
  const limit = bounded(options.limit, 8, 50);
  const budget = bounded(options.tokens, 1_500, 20_000);
  const rows = current(items, now);
  const texts = rows.map(({ text }) => text);
  // Before anything can end this early: what is forgotten must not stay behind as a vector.
  const keys = embed ? keepVectors(texts, embed) : [];

  const [asked = "", ...others] = queries;
  // The other queries come from the first, so a secret in it can be in them too.
  if (!rows.length || !limit || !budget || !asked.trim() || hasSecret(asked)) return [];
  const wanted = [
    asked,
    ...others.slice(0, PARAPHRASES).filter((query) => query.trim() && !hasSecret(query)),
  ].map((query) => query.slice(0, MAX_QUERY).toWellFormed());

  const index = indexTexts(rows);
  const meanings = embed ? await compareMeaning(texts, keys, wanted, embed) : [];
  const relevance = new Float64Array(rows.length);
  for (const [at, query] of wanted.entries()) {
    const words = index.score(query);
    for (let row = 0; row < rows.length; row++) {
      const word = words[row]!;
      const meaning = meanings[at]?.[row] ?? 0;
      // Either way of matching is enough, and both together are better.
      const found = Math.max(word, meaning) + Math.min(word, meaning) / 4;
      relevance[row] = Math.max(relevance[row]!, found * (at ? PARAPHRASE_WEIGHT : 1));
    }
  }

  const found = rows
    .map((item, row) => ({ item, relevance: relevance[row]! }))
    .filter((hit) => hit.relevance > 0 && !hasSecret(hit.item.text));
  const best = found.reduce((most, hit) => Math.max(most, hit.relevance), 0);
  const ranked = found
    .filter((hit) => hit.relevance >= best * MIN_OF_BEST)
    .map((hit) => ({ item: hit.item, score: hit.relevance * standing(hit.item, now) }))
    // Equal scores keep the order of `current`.
    .sort((a, b) => b.score - a.score);

  const result: Memory[] = [];
  let left = budget;
  for (const { item } of ranked) {
    if (result.length >= limit) break;
    const hit = shown(item);
    const size = cost(hit);
    if (size > left) continue;
    left -= size;
    result.push(hit);
  }
  return result;
}
