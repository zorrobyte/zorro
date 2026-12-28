/** `zorro.services.goalJobs`: how the goals plugin deletes a goal's own jobs in the commit that deletes the goal. */
import type { GoalJob, GoalJobs } from "../goals/deletion.ts";
import { type Controls, isBusy } from "./controls.ts";
import { type Job, Schedule } from "./state.ts";

const RUNNING = "running now, and may already have changed something";
const UNCLEAR = "an earlier run may already have changed something";

/** Everything stored about a job, except how its delivery task is woken, which changes without the job changing. */
const versionOf = (job: Job) =>
  JSON.stringify(job, (key, value: unknown) => (key === "timer" || key === "wakeKey" ? undefined : value));

export function createGoalJobs(controls: Controls): GoalJobs {
  return {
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
