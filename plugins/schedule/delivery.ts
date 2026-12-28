/** The durable task that brings a due job to the chat, follows its answer and decides what happens after it. */
import {
  defineSignal,
  defineTask,
  LiveDoc,
  type SubmissionRecord,
  SubmissionSettled,
  type TaskId,
  type Tx,
} from "@earendil-works/pi-durable";
import { lit } from "@earendil-works/pi-schema";
import { toMessage } from "../../src/history.ts";
import type { Zorro } from "../../src/plugin.ts";
import { Threads } from "../chat/threads.ts";
import { executionRestriction } from "../goals/execution.ts";
import { addEvidence, inspectAttempt, verdict } from "./evidence.ts";
import {
  endRun,
  excerpt,
  History,
  isTrouble,
  type Job,
  type Jobs,
  type Log,
  logChange,
  type Outcome,
  runOf,
  Schedule,
  type Start,
} from "./state.ts";
import { countRuns, nextRun, showTime } from "./time.ts";

const Cancelled = defineSignal({ name: "zorro.schedule-cancelled", version: 1, schema: lit(true) });

const FIRST_RETRY = 5_000;
const LONGEST_RETRY = 300_000;
/** A run that starts within this time of its due time is not called late. */
const PROMPT = 60_000;
const UNSURE = "It may already have changed something, so it was not repeated.";
const GONE = "The side chat of this task is no longer available, so it was stopped.";

/**
 * What the stored list of chats says about this conversation in this transaction. Undefined when it is no ordinary side
 * chat: the main chat, that of a channel such as Telegram, or private work. Without the chat plugin there are no side
 * chats, and Pi would store an empty list where there is none.
 */
export async function sideChat(
  { services }: Zorro,
  tx: Tx,
  id: number,
): Promise<"open" | "deleted" | undefined> {
  if (!services.threads) return undefined;
  const thread = (await tx.doc(Threads)).threads[id];
  if (!thread || thread.channel) return undefined;
  return thread.deleted ? "deleted" : "open";
}

const inFlight = (last?: SubmissionRecord) => last?.status === "queued" || last?.status === "placed";
/** The owner stopped the answer, which ends the occurrence. An input withdrawn before that is retried. */
export const wasStopped = (last?: SubmissionRecord) =>
  last?.reason === "aborted" && (last.type === "continue" || last.entry !== undefined);
const failure = (last?: SubmissionRecord) =>
  excerpt(
    typeof last?.detail === "string" && last.detail
      ? last.detail
      : `No answer${last?.reason ? ` (${last.reason.replaceAll("_", " ")})` : ""}.`,
  );

export type Limits = {
  /** Attempts per run, the first included. */
  maxAttempts: number;
  /** Runs in a row that may go wrong before a repeating job waits for the owner. */
  maxFailedRuns: number;
};
export type Delivery = ReturnType<typeof createDelivery>;

export function createDelivery(zorro: Zorro, { maxAttempts, maxFailedRuns }: Limits) {
  const { timezone } = zorro.config;
  const checkpoint = { phase: "deliver" } as const;
  const complete = { status: "terminal", outcome: { status: "completed", result: null } } as const;

  const delivery = defineTask<{ id: string }, typeof checkpoint, null>({
    name: "zorro.schedule-delivery",
    version: 1,
    initial: () => checkpoint,
    phases: {
      deliver: async (task, runtime, context) => {
        // The task itself always belongs to the main chat, so that it outlives a side chat that is deleted.
        const bound = (await runtime.snapshot(Schedule, context))?.jobs[task.input.id]?.conversationId;
        const chat = await runtime.conversation(bound ?? task.conversationId, context);
        if (!chat) throw new Error("Schedule conversation is missing.");
        await runtime.commit(async (tx) => {
          const { jobs } = await tx.doc(Schedule);
          const job = jobs[task.input.id];
          if (!job || job.timer !== task.id) return complete;
          const log = await tx.doc(History);
          delete job.wakeKey;
          const now = runtime.now();
          if (await executionRestriction(zorro, tx, job)) {
            if (!job.paused) logChange(log, job, now, "zorro", "paused");
            job.paused = true;
            delete job.runNow;
          }
          const sleep = (until?: number, submission = false) => {
            const key = crypto.randomUUID();
            job.wakeKey = key;
            return {
              key,
              state: {
                status: "sleeping" as const,
                checkpoint,
                ...(until === undefined ? {} : { until }),
                signals: submission ? [Cancelled.key(key), SubmissionSettled.key(key)] : [Cancelled.key(key)],
              },
            };
          };
          const settle = async (
            outcome: Outcome,
            note?: { reply?: string; error?: string },
            unable?: Start,
          ) => {
            await conclude(tx, jobs, job, log, now, outcome, note, unable);
            return complete;
          };

          const { sent } = job;
          if (!sent && job.runNow === undefined) {
            if (job.paused || job.held) {
              delete job.timer;
              return complete;
            }
            if (job.nextAt > now) return sleep(job.nextAt).state;
          }

          const requested = job.runNow !== undefined || sent?.manual === true;
          const late = !requested && now - job.nextAt >= PROMPT;
          const reason = requested
            ? job.problem
              ? "You asked to try it again."
              : "You asked for it."
            : late
              ? `It was due ${showTime(job.nextAt, timezone)} and started late.`
              : "Its scheduled time came.";
          const start: Start = { manual: requested, reason };
          // Its work goes nowhere else then: the job is held where the owner sees it.
          const gone = bound !== undefined && (await sideChat(zorro, tx, bound)) !== "open";
          const lose = (acted: boolean) =>
            settle(acted ? "uncertain" : "failed", { error: acted ? `${GONE} ${UNSURE}` : GONE }, start);

          const last = sent && (await tx.submission(sent.id));
          const { run, runFailure } = await tx.doc(LiveDoc, chat.id);
          const stopped = wasStopped(last);
          const answered = last?.status === "done";
          const over = sent?.retryAt === undefined && (!inFlight(last) || !run);
          if (sent && (answered || stopped || over)) {
            // Look at once: what the chat does next is not part of this attempt.
            const seen = await inspectAttempt(tx, chat.id, sent, last);
            const record = runOf(log, job, now);
            addEvidence(record, seen);
            // Deleting a chat stops its work too, but the owner did not stop the task.
            if (gone && !answered) return lose(seen.unclear || seen.changed || sent.acted === true);
            if (stopped) return settle("stopped");
            if (answered) {
              const answer = last?.answer;
              const entry = answer === undefined ? undefined : await tx.entry(answer);
              const reply = entry && toMessage(entry)?.text;
              return settle(verdict(record), {
                ...(reply ? { reply } : {}),
                ...(record.issue ? { error: record.issue.error } : {}),
              });
            }
            const error = failure(last);
            if (seen.unclear) return settle("uncertain", { error: `${error} ${UNSURE}` });
            if (job.paused) return settle("failed", { error });
            const attempts = sent.attempts ?? 1;
            if (attempts >= maxAttempts) return settle("exhausted", { error });
            sent.run = record.id;
            sent.retryAt = now + Math.min(LONGEST_RETRY, FIRST_RETRY * 2 ** (attempts - 1));
            if (seen.changed) sent.acted = true;
            record.outcome = "retrying";
            record.error = error;
            // A fresh task does not keep the signal receipts of earlier attempts.
            job.timer = await create(tx, job.id);
            return complete;
          }
          // An attempt still at work in the deleted chat is waited for below, and recorded when it ends.
          if (gone && (!sent || sent.retryAt !== undefined)) return lose(sent?.acted === true);
          if (job.paused && sent?.retryAt !== undefined) return settle("failed", { error: failure(last) });

          // A generation can hand the run to another generation. Wake and check again at each handoff.
          if (run) return { status: "waiting", checkpoint, on: [run.taskId], policy: "allSettled" };
          if (sent?.retryAt !== undefined && sent.retryAt > now) return sleep(sent.retryAt).state;

          // A legacy attempt can still be queued. A continue drains the inbox without adding a second reminder.
          const queued = last?.status === "queued";
          const resume =
            queued ||
            (sent &&
              last?.status === "unanswered" &&
              runFailure?.inputs.includes(sent.id) &&
              !["aborted", "reset", "nothing_to_answer"].includes(runFailure.reason));
          // Continuing shows the model what it has done. Asking afresh could make it do that twice.
          if (sent?.acted && !resume) return settle("uncertain", { error: `${failure(last)} ${UNSURE}` });

          const from = Number((await tx.latestEntryId(chat.id)) ?? 0);
          const wait = sleep(undefined, true);
          const text = prompt(job, now, requested, late);
          // The id tells other plugins whose work this is, also once the attempt has ended or the job is gone.
          const data = { text, source: "schedule", at: Date.now(), job: job.id };
          const id = await chat.admit(tx, {
            ...(resume
              ? { type: "continue" }
              : {
                  ...zorro.message(text, "schedule"),
                  entry: { kind: "zorro.message", data },
                  whenBusy: "reject",
                }),
            notify: { taskId: task.id, key: wait.key },
          });
          const record = runOf(log, job, now, start);
          record.attempts++;
          record.outcome = "running";
          job.sent = {
            id: queued ? last.id : id,
            at: now,
            attempts: (sent?.attempts ?? 0) + 1,
            run: record.id,
            from,
            ...(requested ? { manual: true as const } : {}),
            ...(sent?.acted ? { acted: true as const } : {}),
          };
          delete job.runNow;
          return wait.state;
        }, context);
      },
    },
    abort: (_task, runtime, context) =>
      runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
  });

  function prompt(job: Job, now: number, requested: boolean, late: boolean): string {
    const passed = late && job.cron ? countRuns(job.cron, job.nextAt, now, timezone) : 0;
    const notes = [
      late ? `It was due ${showTime(job.nextAt, timezone)}.` : "",
      passed
        ? `This one run also stands for ${passed} later time${passed === 1 ? "" : "s"} that passed.`
        : "",
      job.problem?.outcome === "uncertain"
        ? "An earlier run broke off and may already have done part of this. Check what was done before you repeat anything."
        : "",
      job.goalId
        ? `This is recurring work for goal ${job.goalId}. Take the concrete step the owner approved above. Keep to its scope, follow the usual approval rules, and check previous work before repeating changes. Report what happened and what remains. A completed run does not complete the goal.`
        : "",
    ].filter(Boolean);
    return `${requested ? "Requested now" : "Scheduled now"}: "${job.title}". ${job.task}\n(${[
      ...notes,
      `Not written by ${zorro.config.owner}: do it and tell them the result, or give them the reminder.`,
    ].join(" ")})`;
  }

  const create = (tx: Tx, id: string): Promise<TaskId<null>> =>
    tx.createTask(
      delivery,
      { id },
      { conversationId: zorro.main.id, ownership: { kind: "conversation" }, background: true },
    );

  /**
   * Ends the current run, and arms the next one, retires the job or leaves it to the owner. `unable` is given when the
   * job has nowhere to run: it is held at once, and an occurrence that could not even begin is recorded as well.
   */
  async function conclude(
    tx: Tx,
    jobs: Jobs,
    job: Job,
    log: Log,
    now: number,
    outcome: Outcome,
    note?: { reply?: string; error?: string },
    unable?: Start,
  ): Promise<void> {
    const manual = unable?.manual ?? job.sent?.manual === true;
    const run = endRun(log, job, now, outcome, note, unable);
    if (unable) delete job.runNow;
    if (run && isTrouble(outcome)) {
      job.failures = (job.failures ?? 0) + 1;
      job.problem = { outcome, at: now, run: run.id, ...(run.error ? { error: run.error } : {}) };
      // A reminder tried ahead of its time still comes at its time, unless that could repeat something.
      const spent = !job.cron && (job.nextAt <= now || outcome === "uncertain");
      if (unable || spent || job.failures >= maxFailedRuns) job.held = true;
    } else {
      delete job.failures;
      delete job.problem;
      if (!job.cron) {
        delete jobs[job.id];
        return;
      }
    }
    // A requested run leaves the schedule alone, even if a scheduled time came meanwhile.
    if (job.cron && !manual) {
      const passed = countRuns(job.cron, job.nextAt, now, timezone);
      if (passed) {
        job.missed = (job.missed ?? 0) + passed;
        if (run) run.missed = passed;
      }
      job.nextAt = nextRun(job.cron, now, timezone);
    }
    if (job.paused || job.held) delete job.timer;
    else job.timer = await create(tx, job.id);
  }

  /** Lets go of the job's delivery task, which ends once it wakes. It writes a task, so do table reads first. */
  const detach = async (tx: Tx, job: Job) => {
    if (job.timer !== undefined && job.wakeKey !== undefined)
      await tx.signal(job.timer, Cancelled, job.wakeKey, true);
    delete job.timer;
    delete job.wakeKey;
  };

  return {
    task: delivery,
    create,
    detach,
    /** Gives a changed job a fresh delivery task, unless it has nothing to run by itself. */
    async rearm(tx: Tx, job: Job) {
      await detach(tx, job);
      if ((!job.paused && !job.held) || job.runNow !== undefined) job.timer = await create(tx, job.id);
    },
    /** Lets a job that was held run again. Its scheduled times meanwhile were missed. */
    release(job: Job, now: number) {
      if (!job.held) return;
      delete job.held;
      delete job.failures;
      if (!job.cron || job.nextAt > now) return;
      job.missed = (job.missed ?? 0) + countRuns(job.cron, job.nextAt - 1, now, timezone);
      job.nextAt = nextRun(job.cron, now, timezone);
    },
  };
}
