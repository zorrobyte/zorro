/**
 * Reminders and recurring jobs. A due job lands in the chat as a message to Zorro, who then acts on it.
 * The owner manages them at /tasks, next to what Zorro did, what is running now and what it used.
 */
import { defineDoc, defineTool, section } from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { type Plugin, say } from "../../src/plugin.ts";
import { createControls } from "./controls.ts";
import { createDelivery } from "./delivery.ts";
import { createGoalJobs } from "./goal-jobs.ts";
import { page, post, Refusal, respond } from "./http.ts";
import { History, type Job, logChange, MAX_JOBS, Schedule, sortedJobs, wording } from "./state.ts";
import { firstRun, nextRun, showTime } from "./time.ts";
import { createViews } from "./views.ts";

export { localTime } from "./time.ts";

// The receipt and schedule change commit together. Pi retires the receipt when the tool task ends.
const ScheduleReceipt = defineDoc<{ result?: string }>({
  kind: "zorro.schedule-tool",
  version: 1,
  scope: "task",
  initial: () => ({}),
  checkpointWhen: () => true,
});

const plugin: Plugin = (zorro, options) => {
  const { timezone } = zorro.config;
  const whole = (name: string, value: unknown, most = Number.MAX_SAFE_INTEGER) => {
    const number = Number(value);
    if (!Number.isSafeInteger(number) || number < 1 || number > most)
      throw new Error(
        `schedule.${name} must be a positive whole number${most < Number.MAX_SAFE_INTEGER ? ` of at most ${most}` : ""}.`,
      );
    return number;
  };
  const dailyTokens =
    options.dailyTokens === undefined ? undefined : whole("dailyTokens", options.dailyTokens);
  const warnPercent = Number(options.warnPercent ?? 80);
  if (!(warnPercent > 0 && warnPercent <= 100))
    throw new Error("schedule.warnPercent must be between 1 and 100.");
  const limits = {
    maxAttempts: whole("maxAttempts", options.maxAttempts ?? 8, 20),
    maxFailedRuns: whole("maxFailedRuns", options.maxFailedRuns ?? 3, 100),
  };

  const delivery = createDelivery(zorro, limits);
  const controls = createControls(zorro, delivery);
  const views = createViews(zorro, { ...limits, dailyTokens, warnPercent });
  const show = (at: number) => showTime(at, timezone);
  zorro.services.goalJobs = createGoalJobs(controls);

  return {
    routes: {
      "GET /tasks": page,
      "GET /tasks/data": () => respond(views.overview),
      "GET /tasks/usage": () => respond(views.usage),
      "GET /tasks/activity": (request) =>
        respond(async () => {
          const limit = Number(new URL(request.url).searchParams.get("limit") ?? 50);
          if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500)
            throw new Refusal("The limit must be between 1 and 500.");
          return views.activity(limit);
        }),
      "POST /tasks/edit": post(async (body) => controls.edit(body)),
      "POST /tasks/pause": post(({ id }) => controls.pause(id)),
      "POST /tasks/resume": post(({ id }) => controls.resume(id)),
      "POST /tasks/run": post(({ id }) => controls.runNow(id)),
      "POST /tasks/stop": post(({ id }) => controls.stop(id)),
      "POST /tasks/delete": post(({ id }) => controls.deleteJob(id)),
      "POST /tasks/work/cancel": post(({ id }) => controls.cancelWork(id)),
    },
    extension: {
      tasks: [delivery.task],
      sections: [
        section("schedule", async ({ read }, ctx) => {
          const jobs = sortedJobs(await read.snapshot(Schedule, ctx))
            .filter((job) => job.cron || !job.sent)
            .map((job) => {
              const held = job.held ? "stopped after a problem until the owner retries it, " : "";
              const when = job.cron ? `cron ${job.cron}` : show(job.nextAt);
              return `- ${job.id}: ${job.title} (${job.paused ? "paused, " : ""}${held}${when}): ${job.task}`;
            });
          return `Reminders and recurring jobs, which you set with schedule_add. The time is when you are reminded, not when the event is. Times are ${timezone}. ${zorro.config.owner} can edit, pause, resume and run them at /tasks.\n${jobs.join("\n") || "(none)"}`;
        }),
      ],
      tools: [
        defineTool({
          name: "schedule_add",
          description: "Set a reminder or job, once (at) or repeating (cron). Give exactly one of the two.",
          parameters: obj({
            title: str(),
            task: str({
              description: "What you should do or say when it is due, complete enough to act on alone",
            }),
            at: opt(str({ description: "Local date and time, YYYY-MM-DDTHH:MM" })),
            cron: opt(str({ description: "Five-field cron in local time, e.g. 0 8 * * 1-5" })),
          }),
          replay: "safe",
          execute: async ({ title, task, at, cron }, api, context) =>
            say(
              await api.commit(async (tx) => {
                const receipt = await tx.doc(ScheduleReceipt, api.taskId);
                if (receipt.result) return receipt.result;
                const now = api.now();
                const text = wording(title, task);
                const nextAt = firstRun(at, cron, now, timezone);
                const { jobs } = await tx.doc(Schedule);
                if (Object.keys(jobs).length >= MAX_JOBS)
                  throw new Error(`There are ${MAX_JOBS} jobs already. Cancel one first.`);
                let id = crypto.randomUUID().slice(0, 6);
                while (Object.hasOwn(jobs, id)) id = crypto.randomUUID().slice(0, 6);
                const timer = await delivery.create(tx, id);
                jobs[id] = { id, ...text, nextAt, timer, ...(cron === undefined ? {} : { cron }) };
                logChange(await tx.doc(History), jobs[id]!, now, "zorro", "created");
                receipt.result = `Set (${id}). ${cron === undefined ? "Due" : "First"}: ${show(nextAt)}.`;
                return receipt.result;
              }, context),
            ),
        }),
        defineTool({
          name: "schedule_cancel",
          description: "Cancel a reminder or job by id.",
          parameters: obj({ id: str() }),
          replay: "safe",
          execute: async ({ id }, api, context) =>
            say(
              await api.commit(async (tx) => {
                const receipt = await tx.doc(ScheduleReceipt, api.taskId);
                if (receipt.result) return receipt.result;
                const { jobs } = await tx.doc(Schedule);
                if (!Object.hasOwn(jobs, id)) throw new Error(`No job ${id}.`);
                await controls.remove(tx, jobs, [id], "zorro", api.now());
                receipt.result = "Cancelled.";
                return receipt.result;
              }, context),
            ),
        }),
      ],
    },
    // Upgrade jobs saved by the old interval scheduler and recover any interrupted delivery task.
    async start() {
      await zorro.main.commit(async (tx) => {
        const schedule = await tx.doc(Schedule);
        const { jobs, zone } = schedule;
        const missing: Job[] = [];
        for (const job of sortedJobs({ jobs })) {
          if ((job.paused || job.held) && !job.sent && job.runNow === undefined) continue;
          const timer = job.timer === undefined ? undefined : await tx.task(job.timer);
          if (!timer || timer.state.status === "terminal" || timer.abortRequested) missing.push(job);
        }
        for (const job of missing) {
          delete job.wakeKey;
          job.timer = await delivery.create(tx, job.id);
        }
        if (zone === timezone) return;
        schedule.zone = timezone;
        if (zone === undefined) return;
        // A rule means the owner's clock, which now shows another time. Times that have come already stay due.
        const now = Date.now();
        for (const job of sortedJobs({ jobs })) {
          if (!job.cron || job.nextAt <= now) continue;
          job.nextAt = nextRun(job.cron, now, timezone);
          if (!job.sent && job.runNow === undefined) await delivery.rearm(tx, job);
        }
      }, zorro.ctx);
    },
  };
};
export default plugin;
