/**
 * Reads what was used from Pi: its running total, and the transcripts back to a given day. Every page and route that
 * shows use gets it from here, so they agree on the day, the tokens and the cost.
 */
import type { Conversation, ConversationId, Cursor } from "@earendil-works/pi-durable";
import { type Config, findModel } from "../../src/config.ts";
import { ratesOf } from "../../src/models.ts";
import type { Zorro } from "../../src/plugin.ts";
import { Threads } from "../chat/threads.ts";
import { type Job as SpecialistJob, Jobs as SpecialistJobs } from "../specialists/index.ts";
import {
  type Amount,
  allTime,
  calendar,
  firstDay,
  groupBy,
  type PriceOf,
  periods,
  TOOLS,
  type UsageRecord,
  unique,
} from "./ledger.ts";

/** The first page is small, as most conversations have nothing new. */
const FIRST_PAGE = 20;
const PAGE = 200;
const MAX_PAGES = 50;
const MAX_CONVERSATIONS = 200;
const MAX_TITLE = 100;

type Job = Pick<SpecialistJob, "id" | "role" | "task" | "status" | "at" | "conversationId">;

export interface Source {
  /** A thread id as in the chat, or the id of a private conversation. */
  id: string;
  kind: "main" | "thread" | "specialist" | "background";
  title: string;
  /** Where the owner can open it. */
  href?: string;
  /** The specialist's job, as listed at /specialists. */
  job?: { id: string; role: string; status: string };
}
export type SourceAmount = Source & Amount & { answers: number; lastAt: string; lastEntry: string };

/** The configured price of a model, by the name Pi gives it: "provider/model", or only the model. */
export const pricesOf =
  (config: Config): PriceOf =>
  (name) => {
    const named = Object.values(config.providers).flatMap(({ models }) =>
      models.filter(({ id }) => id === name),
    );
    const settings = findModel(config, name) ?? (named.length === 1 ? named[0] : undefined);
    return settings?.cost && ratesOf(settings.cost);
  };

const titleOf = (text: string) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > MAX_TITLE ? `${line.slice(0, MAX_TITLE).toWellFormed()}…` : line;
};

/** The records of one conversation since a day, and whether all of them were read. */
async function recordsOf(zorro: Zorro, conversation: Conversation, since: string) {
  const dayOf = calendar(zorro.config.timezone);
  const records: UsageRecord[] = [];
  let cursor: Cursor | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const { items, next } = await conversation.entries(
      { order: "descending" },
      page ? PAGE : FIRST_PAGE,
      cursor,
      zorro.ctx,
    );
    for (const entry of items) {
      const message = entry.model?.[0];
      if (message?.role !== "assistant" && message?.role !== "toolResult") continue;
      if (dayOf(message.timestamp) < since) return { records, complete: true };
      if (!message.usage) continue;
      records.push({
        entry: entry.id,
        // Where it was written, which for a fork can be its parent.
        source: entry.conversationId === zorro.main.id ? "main" : String(entry.conversationId),
        at: message.timestamp,
        spent: message.usage,
        ...(message.role === "assistant"
          ? { model: `${message.provider}/${message.model}`, stopReason: message.stopReason }
          : { model: TOOLS }),
      });
    }
    if (!next) return { records, complete: true };
    cursor = next;
  }
  return { records, complete: false };
}

/**
 * The only reader of the transcripts for use. It goes back from the newest entry of each conversation and stops at the
 * first one before `since`, a day on the owner's calendar.
 */
async function collect(zorro: Zorro, since: string) {
  const { harness, main, ctx, config } = zorro;
  const dayOf = calendar(config.timezone);
  const { items, next } = await harness.commit(
    (tx) => tx.scanConversations({ order: "descending" }, MAX_CONVERSATIONS),
    ctx,
  );
  const jobs = new Map<number, Job>();
  for (const job of Object.values((await harness.snapshot(SpecialistJobs, ctx))?.jobs ?? {}))
    if (job.conversationId !== undefined && dayOf(job.at) >= since) jobs.set(job.conversationId, job);

  const found: UsageRecord[] = [];
  let complete = !next;
  let specialistsWithoutUsage = 0;
  // A set, as a specialist's conversation can be in both lists.
  for (const id of new Set<number>([main.id, ...items.map(({ id }) => id), ...jobs.keys()])) {
    const conversation = id === main.id ? main : await harness.conversation(id as ConversationId, ctx);
    if (!conversation) {
      if (jobs.has(id)) specialistsWithoutUsage++;
      continue;
    }
    const read = await recordsOf(zorro, conversation, since);
    found.push(...read.records);
    complete &&= read.complete;
  }

  const priceOf = pricesOf(config);
  const { models, tools } = await harness.usage(ctx);
  return {
    records: unique(found),
    jobs,
    complete,
    specialistsWithoutUsage,
    priceOf,
    allTime: allTime(models, priceOf, tools),
  };
}

/** Today's use and the running total. It reads no further back than today, so a page may ask for it often. */
export async function readToday(zorro: Zorro, now = Date.now()) {
  const timeZone = zorro.config.timezone;
  const { records, complete, priceOf, allTime } = await collect(zorro, calendar(timeZone)(now));
  const today = periods(records, { now, timeZone, priceOf }).find(({ id }) => id === "today")!;
  return { complete, today: today.total, allTime };
}

/** The last 30 days, with where the use came from, and the running total. */
export async function readUsage(zorro: Zorro, now = Date.now()) {
  const { harness, ctx, config } = zorro;
  const timeZone = config.timezone;
  const { records, jobs, complete, specialistsWithoutUsage, priceOf, allTime } = await collect(
    zorro,
    firstDay(now, timeZone),
  );
  const threads = (await harness.snapshot(Threads, ctx))?.threads ?? {};

  const describe = (id: string): Source => {
    if (id === "main") return { id, kind: "main", title: "Main chat", href: "/" };
    const thread = Object.hasOwn(threads, id) ? threads[id] : undefined;
    if (thread?.deleted) return { id, kind: "thread", title: "Deleted chat" };
    if (thread)
      return { id, kind: "thread", title: titleOf(thread.title) || "New chat", href: `/?thread=${id}` };
    const job = jobs.get(Number(id));
    if (job)
      return {
        id,
        kind: "specialist",
        title: titleOf(job.task),
        job: { id: job.id, role: job.role, status: job.status },
      };
    return { id, kind: "background", title: "Private background work" };
  };

  const bySource = Map.groupBy(records, ({ source }) => source);
  return {
    records,
    report: {
      generatedAt: new Date(now).toISOString(),
      timezone: timeZone,
      /** False when there was more than one request reads, so the periods can be too low. */
      complete,
      /** Specialists of the last 30 days whose conversation is gone, and their use with it. */
      specialistsWithoutUsage,
      /** From the transcripts. */
      periods: periods(records, { now, timeZone, priceOf }),
      /** Where the use of the last 30 days came from. */
      sources: groupBy(records, "source", priceOf).map(({ name, ...amount }): SourceAmount => {
        const own = bySource.get(name)!;
        const last = own.reduce((a, b) => (b.entry > a.entry ? b : a));
        return {
          ...describe(name),
          ...amount,
          answers: own.filter(({ model }) => model !== TOOLS).length,
          lastAt: new Date(last.at).toISOString(),
          lastEntry: String(last.entry),
        };
      }),
      /** From Pi's running total. */
      allTime,
    },
  };
}
