/** Making a job. Zorro's tool and the owner's page share one routine, so both accept and refuse the same things. */
import { createHash } from "node:crypto";
import { type ConversationId, defineDocFamily, type Tx } from "@earendil-works/pi-durable";
import type { Zorro } from "../../src/plugin.ts";
import { type Delivery, sideChat } from "./delivery.ts";
import { Refusal } from "./http.ts";
import { type Change, History, type Job, logChange, MAX_JOBS, Schedule, wording } from "./state.ts";
import { firstRun, showTime } from "./time.ts";

/** What a job is made from, as it came in. */
export type JobInput = { title?: unknown; task?: unknown; at?: unknown; cron?: unknown };
export type Created = { id: string; title: string; nextAt: number };
type Making = {
  by: Change["by"];
  now: number;
  timezone: string;
  runNow?: boolean;
  goalId?: string;
  /** From `targetOf` in the same commit, and never from the input. */
  conversationId?: ConversationId;
};

/**
 * The side chat a job set in this conversation belongs to. Undefined means the main chat, which also takes what is set
 * in the chat of a channel or in private work. One set in a deleted chat is refused, as nobody would expect it elsewhere.
 */
export async function targetOf(
  zorro: Zorro,
  tx: Tx,
  id: ConversationId,
): Promise<ConversationId | undefined> {
  const chat = await sideChat(zorro, tx, id);
  if (chat === "deleted") throw new Error("This side chat was deleted, so nothing was set.");
  return chat && id;
}

/**
 * One for each request of the page that made a job, in the same commit as the job. They are kept for good, so a
 * repeated request finds its answer even after the job is gone. Only a digest of the contents is stored.
 */
type Receipt = { contents: string; created?: Created };
const Receipts = defineDocFamily<Receipt, { contents: string }>({
  kind: "zorro.schedule-created",
  version: 1,
  scope: "session",
  family: true,
  initial: ({ contents }) => ({ contents }),
  checkpointWhen: () => true,
});

const REQUEST_ID = /^[\w-]{8,100}$/;
/** A time that names its own offset from UTC. Without one it is a time on the owner's clock. */
const INSTANT = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

/** Turns what a check finds wrong with the input into an answer for the page. */
export function refusing<T>(check: () => T): T {
  try {
    return check();
  } catch (error) {
    throw new Refusal(error instanceof Error ? error.message : String(error));
  }
}

function instantOf(text: string, wall: string, now: number, timezone: string): number {
  const at = Date.parse(text);
  const day = Date.parse(`${wall}Z`);
  // Date.parse moves February 30 into March instead of refusing it.
  if (Number.isNaN(at) || Number.isNaN(day) || new Date(day).toISOString().slice(0, 16) !== wall)
    throw new Error(`Not a date and time: ${text}.`);
  if (at <= now) throw new Error(`${showTime(at, timezone)} has passed. It is ${showTime(now, timezone)}.`);
  return at;
}

/** The text and times of a new job. Throws a sentence that says what is wrong. */
function plan(input: JobInput, now: number, timezone: string) {
  const text = wording(input.title, input.task);
  const { at, cron: rule } = input;
  if ((at !== undefined && typeof at !== "string") || (rule !== undefined && typeof rule !== "string"))
    throw new Error("Give a date and time, or a cron expression.");
  const cron = rule?.trim();
  const wall = cron === undefined && at !== undefined ? INSTANT.exec(at)?.[1] : undefined;
  const nextAt = wall === undefined ? firstRun(at, cron, now, timezone) : instantOf(at!, wall, now, timezone);
  return { ...text, nextAt, ...(cron === undefined ? {} : { cron }) };
}

/** Adds a job within a commit. With `runNow` it also runs once at once, which leaves its schedule as it is. */
export async function addJob(
  tx: Tx,
  delivery: Delivery,
  input: JobInput,
  { by, now, timezone, runNow = false, conversationId, goalId }: Making,
): Promise<Created> {
  const planned = refusing(() => plan(input, now, timezone));
  if (runNow && planned.cron === undefined)
    throw new Refusal("Running a one-time task now would use it up. Only a repeating task can also run now.");
  const { jobs } = await tx.doc(Schedule);
  if (Object.keys(jobs).length >= MAX_JOBS)
    throw new Refusal(`There are ${MAX_JOBS} jobs already. Cancel one first.`, 409);
  let id = crypto.randomUUID().slice(0, 6);
  while (Object.hasOwn(jobs, id)) id = crypto.randomUUID().slice(0, 6);
  const timer = await delivery.create(tx, id);
  const job: Job = {
    id,
    ...planned,
    timer,
    ...(goalId === undefined ? {} : { goalId }),
    ...(conversationId === undefined ? {} : { conversationId }),
    ...(runNow ? { runNow: now } : {}),
  };
  jobs[id] = job;
  logChange(await tx.doc(History), job, now, by, "created");
  return { id, title: planned.title, nextAt: planned.nextAt };
}

/** The owner's request to make a job. The same request makes it once, however often and whenever it arrives. */
export async function createOnce(
  zorro: Zorro,
  delivery: Delivery,
  body: Record<string, unknown>,
): Promise<Created> {
  const { requestId, at, cron, runNow } = body;
  if (typeof requestId !== "string" || !REQUEST_ID.test(requestId)) throw new Refusal("Invalid request id.");
  if (runNow !== undefined && typeof runNow !== "boolean")
    throw new Refusal("Expected runNow to be true or false.");
  const { title, task } = refusing(() => wording(body.title, body.task));
  const contents = createHash("sha256")
    .update(JSON.stringify([title, task, at ?? null, cron ?? null, runNow === true]))
    .digest("hex");
  return zorro.harness.commit(async (tx) => {
    // Before anything else: a repeated request gets its answer also when its time has passed since.
    const receipt = await tx.doc(Receipts, requestId, { contents });
    if (receipt.contents !== contents)
      throw new Refusal(
        "This request already created a task with other details. Look for it in the list before you create another.",
        409,
      );
    if (receipt.created) return { ...receipt.created };
    const created = await addJob(
      tx,
      delivery,
      { title, task, at, cron },
      { by: "owner", now: Date.now(), timezone: zorro.config.timezone, runNow: runNow === true },
    );
    receipt.created = { ...created };
    return created;
  }, zorro.ctx);
}
