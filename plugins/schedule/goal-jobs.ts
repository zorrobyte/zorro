/** Lets goal execution share the scheduler's tasks, controls and run history. */
import type { Tx } from "@earendil-works/pi-durable";
import type { Zorro } from "../../src/plugin.ts";
import type { GoalJob, GoalJobs } from "../goals/deletion.ts";
import { fail } from "../goals/model.ts";
import { type Controls, isBusy } from "./controls.ts";
import { addJob } from "./create.ts";
import type { Delivery } from "./delivery.ts";
import { Refusal } from "./http.ts";
import { History, type Job, Schedule } from "./state.ts";

const RUNNING = "running now, and may already have changed something";
const UNCLEAR = "an earlier run may already have changed something";

/** Everything stored about a job, except how its delivery task is woken, which changes without the job changing. */
const versionOf = (job: Job) =>
  JSON.stringify(job, (key, value: unknown) => (key === "timer" || key === "wakeKey" ? undefined : value));

const executionJob = async (tx: Tx, goalId: string, id: string) => {
  const job = (await tx.doc(Schedule)).jobs[id];
  return job?.goalId === goalId ? job : undefined;
};

async function attempt<T>(work: () => Promise<T>) {
  try {
    return await work();
  } catch (error) {
    if (error instanceof Refusal) return fail(error.message, error.status);
    throw error;
  }
}

export function createGoalJobs(zorro: Zorro, delivery: Delivery, controls: Controls): GoalJobs {
  return {
    execution: {
      async view(tx, goalId, id) {
        const job = id === undefined ? undefined : await executionJob(tx, goalId, id);
        const task = job && {
          id: job.id,
          task: job.task,
          cron: job.cron,
          nextAt: job.nextAt,
          paused: job.paused,
          held: job.held,
          retryAt: job.sent?.retryAt,
          busy: await isBusy(tx, job),
          waiting: job.runNow !== undefined,
        };
        const { runs } = await tx.doc(History);
        const recent = runs
          .filter((run) => run.goalId === goalId)
          .slice(-5)
          .reverse();
        return {
          task,
          runs: recent.map((run) => ({ ...run, requests: run.requests?.map((request) => ({ ...request })) })),
        };
      },
      create: (tx, goalId, title, input, now) =>
        attempt(() =>
          addJob(
            tx,
            delivery,
            { title, ...input },
            { by: "owner", now, timezone: zorro.config.timezone, goalId },
          ),
        ),
      async change(tx, goalId, id, action, now) {
        const job = await executionJob(tx, goalId, id);
        if (!job) return fail("The task was deleted.", 404);
        const state = { tx, job, now, busy: await isBusy(tx, job), log: await tx.doc(History) };
        return attempt(async () => {
          switch (action.action) {
            case "save":
              await controls.editIn({ title: job.title, task: action.task, cron: action.cron }, state);
              break;
            case "pause":
              await controls.pauseIn(state, "owner");
              break;
            case "resume":
              await controls.resumeIn(state);
              break;
            case "run":
              await controls.runIn(state);
              break;
          }
          return { ok: true as const };
        });
      },
      async pause(tx, ids, now, by) {
        const { jobs } = await tx.doc(Schedule);
        const log = await tx.doc(History);
        const states = await Promise.all(
          ids.flatMap((id) => {
            const job = jobs[id];
            return job?.goalId ? [isBusy(tx, job).then((busy) => ({ tx, job, log, now, busy }))] : [];
          }),
        );
        await Promise.all(states.map((state) => controls.pauseIn(state, by)));
      },
    },
    async find(tx, ids) {
      const { jobs } = await tx.doc(Schedule);
      const found: GoalJob[] = [];
      for (const id of new Set(ids)) {
        if (!Object.hasOwn(jobs, id)) continue;
        const job = jobs[id]!;
        const unclear = job.sent?.acted || job.problem?.outcome === "uncertain";
        found.push({
          id,
          title: job.title,
          version: versionOf(job),
          ...((await isBusy(tx, job)) ? { busy: RUNNING } : unclear ? { note: UNCLEAR } : {}),
        });
      }
      return found;
    },
    async remove(tx, ids) {
      const { jobs } = await tx.doc(Schedule);
      const wanted = [...new Set(ids)];
      for (const id of wanted) {
        if (!Object.hasOwn(jobs, id)) throw new Error(`Task ${id} is gone. It finished or was deleted.`);
        if (await isBusy(tx, jobs[id]!)) throw new Error(`Task ${id} is ${RUNNING}.`);
      }
      await controls.remove(tx, jobs, wanted, "owner", Date.now());
    },
  };
}
