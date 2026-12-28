/** What the owner can do to a job or to running work. Every change is one commit, so a repeated request is harmless. */
import { type ConversationId, LiveDoc, type LiveRun, type TaskId, type Tx } from "@earendil-works/pi-durable";
import type { Zorro } from "../../src/plugin.ts";
import { executionRestriction } from "../goals/execution.ts";
import { createOnce, refusing } from "./create.ts";
import { type Delivery, sideChat, wasStopped } from "./delivery.ts";
import { Refusal } from "./http.ts";
import {
  type Change,
  endRun,
  History,
  type Job,
  type Jobs,
  type Log,
  logChange,
  Schedule,
  wording,
} from "./state.ts";
import { firstRun, localStamp, nextRun } from "./time.ts";

/** Whether an answer for this job is on its way or waits to be recorded. Reads a table, so ask before any write. */
export async function isBusy(tx: Tx, { sent }: Job): Promise<boolean> {
  if (!sent) return false;
  // Until a retry is set, nobody has looked yet at what the attempt did.
  if (sent.retryAt === undefined) return true;
  const last = await tx.submission(sent.id);
  return last !== undefined && (last.status !== "unanswered" || wasStopped(last));
}

export type Controls = ReturnType<typeof createControls>;

/** One job inside a commit of the owner's page. */
type Editing = { tx: Tx; job: Job; log: Log; now: number; busy: boolean };

export function createControls(zorro: Zorro, delivery: Delivery) {
  const { timezone } = zorro.config;
  const { rearm, release } = delivery;

  /** Deletes these jobs, which must exist, each id once. */
  const remove = async (tx: Tx, jobs: Jobs, ids: readonly string[], by: Change["by"], now: number) => {
    if (by === "zorro" && ids.some((id) => jobs[id]!.goalId))
      throw new Refusal("Only the owner can delete a goal execution task.", 409);
    const log = await tx.doc(History);
    for (const id of ids) {
      endRun(log, jobs[id]!, now, "cancelled", { error: "The task was deleted before this run ended." });
      logChange(log, jobs[id]!, now, by, "deleted");
    }
    // Letting go reads a table before it writes, so all of them have to start before the first one writes.
    await Promise.all(ids.map((id) => delivery.detach(tx, jobs[id]!)));
    for (const id of ids) delete jobs[id];
  };

  /** Changes one job for the owner. `busy` means an answer is on its way or waits to be recorded. */
  const change = (id: unknown, work: (state: Editing & { jobs: Jobs }) => Promise<void>) =>
    zorro.harness.commit(async (tx) => {
      const { jobs } = await tx.doc(Schedule);
      if (typeof id !== "string" || !Object.hasOwn(jobs, id))
        throw new Refusal("That task is gone. It finished or was deleted.", 404);
      const job = jobs[id]!;
      const busy = await isBusy(tx, job);
      await work({ tx, jobs, job, log: await tx.doc(History), now: Date.now(), busy });
    }, zorro.ctx);

  /** Refuses to start a job again whose side chat is gone. It could only be held once more. */
  const needsChat = async (tx: Tx, { conversationId }: Job) => {
    if (conversationId !== undefined && (await sideChat(zorro, tx, conversationId)) !== "open")
      throw new Refusal(
        "The side chat of this task is no longer available, so it cannot run. Delete it, or set it again in another chat.",
        409,
      );
  };

  const editIn = async (body: Record<string, unknown>, { tx, job, log, now, busy }: Editing) => {
    const { title, task } = refusing(() => wording(body.title, body.task));
    const { at, cron: rule } = body;
    if ((at !== undefined && typeof at !== "string") || (rule !== undefined && typeof rule !== "string"))
      throw new Refusal("Give a date and time, or a cron expression.");
    const cron = rule?.trim();
    if (job.goalId && cron === undefined)
      throw new Refusal("A goal execution task needs a recurring schedule.");
    const sameTime =
      cron === undefined
        ? job.cron === undefined && at === localStamp(job.nextAt, timezone)
        : at === undefined && cron === job.cron;
    if (job.goalId && sameTime && title === job.title && task === job.task) return;
    if (busy) throw new Refusal("It is running now. Stop it or let it finish, then edit it.", 409);
    await needsChat(tx, job);
    if (!sameTime) job.nextAt = refusing(() => firstRun(at, cron, now, timezone));
    endRun(log, job, now, "cancelled", { error: "The task was edited before this run succeeded." });
    job.title = title;
    job.task = task;
    if (cron === undefined) delete job.cron;
    else job.cron = cron;
    if (!job.goalId) release(job, now);
    // The next run still has to know that an earlier one may have done part of the work.
    if (!job.held && job.problem?.outcome !== "uncertain") delete job.problem;
    logChange(log, job, now, "owner", "edited");
    await rearm(tx, job);
  };

  const pauseIn = async ({ tx, job, log, now, busy }: Editing, by: Change["by"]) => {
    if (job.paused && job.runNow === undefined) return;
    if (!job.paused) logChange(log, job, now, by, "paused");
    job.paused = true;
    delete job.runNow;
    // A run under way finishes and is recorded; the delivery task then stops there.
    if (busy) return;
    endRun(log, job, now, "cancelled", { error: "The task was paused before this run succeeded." });
    await rearm(tx, job);
  };

  const resumeIn = async ({ tx, job, log, now, busy }: Editing) => {
    if (!job.paused && !job.held) return;
    await needsChat(tx, job);
    // Repeats missed during the pause are skipped. A single reminder that was missed is given now.
    // A scheduled occurrence that is not settled yet keeps its time until it is.
    if (job.paused && job.cron && job.nextAt <= now && (!job.sent || job.sent.manual))
      job.nextAt = nextRun(job.cron, now, timezone);
    delete job.paused;
    release(job, now);
    logChange(log, job, now, "owner", "resumed");
    if (!busy) await rearm(tx, job);
  };

  const runIn = async ({ tx, job, log, now, busy }: Editing) => {
    if (busy) throw new Refusal("It is already running.", 409);
    await needsChat(tx, job);
    if (job.sent && !job.paused) job.sent.retryAt = now;
    else {
      endRun(log, job, now, "failed");
      release(job, now);
      job.runNow ??= now;
    }
    await rearm(tx, job);
  };

  const allowExecution = async ({ tx, job }: Editing) => {
    const reason = await executionRestriction(zorro, tx, job);
    if (reason) throw new Refusal(reason, 409);
  };

  /** Aborts the conversation's current run if it is the `wanted` one. A run moves from task to task, so look again. */
  const abortRun = async (id: ConversationId, wanted: (run: LiveRun) => boolean) => {
    for (let tries = 0; tries < 5; tries++) {
      const run = (await zorro.harness.snapshot(LiveDoc, id, zorro.ctx))?.run;
      if (!run || !wanted(run)) return false;
      if ((await zorro.harness.abortTask(run.taskId, zorro.ctx)) === "marked") return true;
    }
    return false;
  };
  const stop = async (id: unknown) => {
    const jobs = (await zorro.harness.snapshot(Schedule, zorro.ctx))?.jobs ?? {};
    const job = typeof id === "string" && Object.hasOwn(jobs, id) ? jobs[id] : undefined;
    const sent = job?.sent;
    const chat = job?.conversationId ?? zorro.main.id;
    if (!sent || !(await abortRun(chat, (run) => run.inputs.includes(sent.id))))
      throw new Refusal("It is not running.", 409);
  };
  /** Stops one thing from the list of running work, by the id that list gave it. */
  const cancelWork = async (id: unknown) => {
    const text = typeof id === "string" ? id : "";
    const run = /^run:(\d{1,15}):(\d{1,15})$/.exec(text);
    const task = /^task:(\d{1,15})$/.exec(text);
    let cancelled = false;
    if (run)
      cancelled = await abortRun(
        Number(run[1]) as ConversationId,
        ({ inputs }) => Number(inputs[0] ?? 0) === Number(run[2]),
      );
    else if (task) {
      const taskId = Number(task[1]) as TaskId;
      const record = await zorro.harness.getTask(taskId, zorro.ctx);
      // Zorro's own loops are not stopped here: nothing would start them again before a restart.
      if (record && ["pi.tool", "pi.compaction"].includes(record.kind))
        cancelled = (await zorro.harness.abortTask(taskId, zorro.ctx)) === "marked";
    } else throw new Refusal("Unknown work.");
    if (!cancelled) throw new Refusal("It has already finished.", 409);
  };

  return {
    remove,
    create: (body: Record<string, unknown>) => createOnce(zorro, delivery, body),
    editIn,
    pauseIn,
    resumeIn,
    runIn,
    edit: (body: Record<string, unknown>) => change(body.id, (state) => editIn(body, state)),
    pause: (id: unknown) => change(id, (state) => pauseIn(state, "owner")),
    resume: (id: unknown) =>
      change(id, async (state) => {
        await allowExecution(state);
        await resumeIn(state);
      }),
    runNow: (id: unknown) =>
      change(id, async (state) => {
        await allowExecution(state);
        await runIn(state);
      }),
    stop,
    cancelWork,
    deleteJob: (id: unknown) =>
      change(id, ({ tx, jobs, job, now, busy }) => {
        if (job.goalId && busy)
          throw new Refusal("Stop the goal execution run or let it finish before deleting.", 409);
        return remove(tx, jobs, [job.id], "owner", now);
      }),
  };
}
