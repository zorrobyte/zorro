/** Reminders and recurring jobs. A due job lands in the chat as a message to Zorro, who then acts on it. */
import { defineDoc, defineTool, section } from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { CronExpressionParser } from "cron-parser";
import { type Plugin, say } from "../../src/plugin.ts";

type Job = {
  id: string;
  title: string;
  task: string;
  cron?: string;
  nextAt: number;
};

const Schedule = defineDoc<{ jobs: Record<string, Job> }>({
  kind: "zorro.schedule",
  version: 1,
  scope: "session",
  initial: () => ({ jobs: {} }),
  checkpointWhen: () => true,
});

/** "2026-12-28T09:00" as the owner's clock shows it, in epoch milliseconds. */
export function localTime(text: string, timeZone: string): number {
  const wall = Date.parse(`${text.replace(" ", "T").replace(/(Z|[+-]\d\d:?\d\d)$/, "")}Z`);
  if (Number.isNaN(wall)) throw new Error(`Not a date and time: ${text}. Use YYYY-MM-DDTHH:MM.`);
  const offset = (at: number) => {
    const shown = new Date(at).toLocaleString("sv-SE", { timeZone }).replace(" ", "T");
    return Date.parse(`${shown}Z`) - Math.floor(at / 1000) * 1000;
  };
  const guess = wall - offset(wall);
  return wall - offset(guess);
}

const plugin: Plugin = (zorro) => {
  const { timezone } = zorro.config;
  const nextRun = (cron: string, after = Date.now()) =>
    CronExpressionParser.parse(cron, { tz: timezone, currentDate: new Date(after) })
      .next()
      .getTime();
  const show = (at: number) =>
    new Date(at).toLocaleString("en-US", { timeZone: timezone, dateStyle: "medium", timeStyle: "short" });
  const sorted = (doc?: { readonly jobs: Readonly<Record<string, Job>> }) =>
    Object.values(doc?.jobs ?? {}).sort((a, b) => a.nextAt - b.nextAt);
  const all = async () => sorted(await zorro.harness.snapshot(Schedule, zorro.ctx));

  let timer: ReturnType<typeof setInterval> | undefined;
  /** Moving a job on and putting its message in the chat is one commit: a crash can neither lose nor repeat it. */
  const tick = async () => {
    for (const due of (await all()).filter((job) => job.nextAt <= Date.now()))
      await zorro.harness.commit(async (tx) => {
        const { jobs } = await tx.doc(Schedule);
        const job = jobs[due.id];
        if (!job || job.nextAt !== due.nextAt) return;
        await zorro.main.admit(
          tx,
          zorro.message(
            `Scheduled now: "${job.title}". ${job.task}\n(Not written by ${zorro.config.owner}: do it and tell them the result, or give them the reminder.)`,
            "schedule",
          ),
        );
        if (job.cron) job.nextAt = nextRun(job.cron);
        else delete jobs[due.id];
      }, zorro.ctx);
  };

  return {
    extension: {
      sections: [
        section("schedule", async ({ read }, ctx) => {
          const jobs = sorted(await read.snapshot(Schedule, ctx)).map(
            (job) =>
              `- ${job.id}: ${job.title} (${job.cron ? `cron ${job.cron}` : show(job.nextAt)}): ${job.task}`,
          );
          return `Reminders and recurring jobs, which you set with schedule_add. The time is when you are reminded, not when the event is. Times are ${timezone}.\n${jobs.join("\n") || "(none)"}`;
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
          execute: async ({ title, task, at, cron }) => {
            if (!at === !cron) throw new Error("Give either at or cron.");
            const nextAt = cron ? nextRun(cron) : localTime(at!, timezone);
            if (nextAt <= Date.now()) throw new Error(`${show(nextAt)} has passed. It is ${zorro.now()}.`);
            const id = crypto.randomUUID().slice(0, 6);
            await zorro.harness.commit(async (tx) => {
              (await tx.doc(Schedule)).jobs[id] = { id, title, task, nextAt, ...(cron ? { cron } : {}) };
            }, zorro.ctx);
            return say(`Set (${id}). ${cron ? "First" : "Due"}: ${show(nextAt)}.`);
          },
        }),
        defineTool({
          name: "schedule_cancel",
          description: "Cancel a reminder or job by id.",
          parameters: obj({ id: str() }),
          execute: async ({ id }) => {
            const found = (await all()).some((job) => job.id === id);
            if (!found) throw new Error(`No job ${id}.`);
            await zorro.harness.commit(async (tx) => {
              delete (await tx.doc(Schedule)).jobs[id];
            }, zorro.ctx);
            return say("Cancelled.");
          },
        }),
      ],
    },
    routes: { "GET /schedule": async () => Response.json(await all()) },
    start() {
      const run = () => tick().catch((error) => zorro.log("schedule", String(error)));
      timer = setInterval(run, 5_000);
    },
    stop: () => clearInterval(timer),
  };
};
export default plugin;
