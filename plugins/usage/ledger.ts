/**
 * Adds up what models used. Nothing here reads or stores anything, so any plugin can use it.
 *
 * There are two sources, and they are never added together: Pi's own running total per model, for all time, and the
 * transcripts, which also say when and in which chat. Only the total has the use that is no message, such as the
 * summary of a long chat.
 */
import type { Rates } from "../../src/models.ts";

/** What Pi records with an answer, and per model in its running total. */
export interface Spent {
  /** Without the cached tokens. */
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: { total: number };
}

/** One recorded answer. */
export interface UsageRecord {
  entry: number;
  /** The conversation it is in. */
  source: string;
  at: number;
  /** "provider/model", or TOOLS. */
  model: string;
  spent: Spent;
  stopReason?: string;
}

/** Models that a tool asked, which its result does not name. */
export const TOOLS = "tools";

/** The price in the configuration, or undefined when it is not known. */
export type PriceOf = (model: string) => Rates | undefined;

export interface Amount {
  /** With the cached tokens. */
  input: number;
  output: number;
  tokens: number;
  /** US dollars, or null when nothing is known about the cost. Too low while there are unpriced tokens. */
  cost: number | null;
  unpricedTokens: number;
}
export type ModelAmount = Amount & { name: string };

export interface Period {
  id: "today" | "week" | "month";
  /** The first and last day, on the owner's calendar. */
  from: string;
  to: string;
  total: Amount;
  models: ModelAmount[];
}

const PERIODS = [
  ["today", 1],
  ["week", 7],
  ["month", 30],
] as const;
const LONGEST = 30;

/** Pi records an unknown price as zero, so a zero only counts when the configured price also comes to zero. */
function costKnown(spent: Spent, rates: Rates | undefined): boolean {
  if (spent.cost.total > 0) return true;
  if (!rates) return false;
  const { input, output, cacheRead, cacheWrite } = spent;
  return !(
    input * rates.input +
    output * rates.output +
    cacheRead * rates.cacheRead +
    cacheWrite * rates.cacheWrite
  );
}

type Item = Pick<UsageRecord, "model" | "spent">;

export function sum(items: Iterable<Item>, priceOf: PriceOf): Amount {
  const total = { input: 0, output: 0, tokens: 0, unpricedTokens: 0 };
  let cost = 0;
  let priced = false;
  for (const { model, spent } of items) {
    total.input += spent.input + spent.cacheRead + spent.cacheWrite;
    total.output += spent.output;
    total.tokens += spent.totalTokens;
    if (costKnown(spent, priceOf(model))) {
      cost += spent.cost.total;
      // An answer that failed before it used anything says nothing about the cost of the others.
      priced ||= spent.totalTokens > 0 || spent.cost.total > 0;
    } else total.unpricedTokens += spent.totalTokens;
  }
  return { ...total, cost: total.unpricedTokens && !priced ? null : cost };
}

/** The amount of each group, those that used most first. */
const amounts = (groups: ReadonlyMap<string, readonly Item[]>, priceOf: PriceOf) =>
  [...groups]
    .map(([name, group]): ModelAmount => ({ name, ...sum(group, priceOf) }))
    .sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name));

export const groupBy = (records: readonly UsageRecord[], key: "model" | "source", priceOf: PriceOf) =>
  amounts(
    Map.groupBy(records, (record) => record[key]),
    priceOf,
  );

/** Pi's running total. What tools used is kept by tool there, and is one row here as in the periods. */
export function allTime(
  models: Readonly<Record<string, Spent>>,
  priceOf: PriceOf,
  tools: Readonly<Record<string, Spent>> = {},
) {
  const items: Item[] = [
    ...Object.entries(models).map(([model, spent]) => ({ model, spent })),
    ...Object.values(tools).map((spent) => ({ model: TOOLS, spent })),
  ];
  return {
    total: sum(items, priceOf),
    models: amounts(
      Map.groupBy(items, ({ model }) => model),
      priceOf,
    ),
  };
}

/** The date a moment falls on for the owner, as YYYY-MM-DD. */
export function calendar(timeZone: string): (at: number) => string {
  const format = new Intl.DateTimeFormat("sv-SE", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return (at) => format.format(at);
}

const daysBefore = (day: string, days: number) =>
  new Date(Date.parse(`${day}T00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);

/** The first day any period covers. */
export const firstDay = (now: number, timeZone: string) => daysBefore(calendar(timeZone)(now), LONGEST - 1);

/** An entry that is met twice, as in a fork, which shows the entries of its parent, counts once. */
export const unique = (records: readonly UsageRecord[]) => [
  ...new Map(records.map((record) => [record.entry, record])).values(),
];

/** Today, the last 7 days and the last 30, each with today. They overlap, so do not add them up. */
export function periods(
  records: readonly UsageRecord[],
  { now, timeZone, priceOf }: { now: number; timeZone: string; priceOf: PriceOf },
): Period[] {
  const dayOf = calendar(timeZone);
  const to = dayOf(now);
  const dated = unique(records).map((record) => ({ record, day: dayOf(record.at) }));
  return PERIODS.map(([id, days]) => {
    const from = daysBefore(to, days - 1);
    const within = dated.filter(({ day }) => day >= from && day <= to).map(({ record }) => record);
    return { id, from, to, total: sum(within, priceOf), models: groupBy(within, "model", priceOf) };
  });
}

export interface ModelActivity {
  answers: number;
  /** Ended with an error, and stopped before the end. */
  failed: number;
  stopped: number;
  /** Cut off at the longest answer the model may give. */
  cutOff: number;
  lastAnswerAt?: string;
  lastFailureAt?: string;
}

/** How the answers of one model ended. */
export function activityOf(records: readonly UsageRecord[], model: string): ModelActivity {
  const activity: ModelActivity = { answers: 0, failed: 0, stopped: 0, cutOff: 0 };
  let answered = 0;
  let failed = 0;
  for (const record of unique(records)) {
    if (record.model !== model) continue;
    if (record.stopReason === "error") {
      activity.failed++;
      failed = Math.max(failed, record.at);
    } else if (record.stopReason === "aborted") activity.stopped++;
    else {
      activity.answers++;
      if (record.stopReason === "length") activity.cutOff++;
      answered = Math.max(answered, record.at);
    }
  }
  return {
    ...activity,
    ...(answered ? { lastAnswerAt: new Date(answered).toISOString() } : {}),
    ...(failed ? { lastFailureAt: new Date(failed).toISOString() } : {}),
  };
}
