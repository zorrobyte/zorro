/**
 * Reminders and recurring jobs. A due job lands in the chat as a message to Zorro, who then acts on it.
 * The owner manages them at /tasks, next to what Zorro did, what is running now and what it used.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type Conversation,
  type ConversationId,
  type Cursor,
  defineDoc,
  defineSignal,
  defineTask,
  defineTool,
  LiveDoc,
  type LiveRun,
  type SubmissionId,
  type SubmissionRecord,
  SubmissionSettled,
  section,
  type TaskId,
  type Tx,
} from "@earendil-works/pi-durable";
import { lit, obj, opt, str } from "@earendil-works/pi-schema";
import { CronExpressionParser } from "cron-parser";
import { toMessage } from "../../src/history.ts";
import { type Plugin, say } from "../../src/plugin.ts";

type Job = {
  id: string;
  title: string;
  task: string;
  cron?: string;
  nextAt: number;
  /** The last attempt to have a due job answered. */
  sent?: {
    id: SubmissionId;
    at: number;
    attempts?: number;
    retryAt?: number;
    /** Its record in the history. Absent on jobs saved before there was one. */
    run?: string;
    /** Asked for with "run now", so it leaves the schedule as it is. */
    manual?: true;
  };
  timer?: TaskId<null>;
  wakeKey?: string;
  /** Neither starts nor retries by itself. */
  paused?: true;
  /** When the owner asked for a run outside the schedule that has not started yet. */
  runNow?: number;
};

const Schedule = defineDoc<{ jobs: Record<string, Job> }>({
  kind: "zorro.schedule",
  version: 1,
  scope: "session",
  initial: () => ({ jobs: {} }),
  checkpointWhen: () => true,
});

type RunOutcome = "running" | "retrying" | "done" | "stopped" | "failed" | "cancelled";
/** One occurrence of a job, however many attempts it takes. */
type Run = {
  id: string;
  jobId: string;
  title: string;
  trigger: "schedule" | "manual";
  dueAt: number;
  startedAt: number;
  endedAt?: number;
  attempts: number;
  outcome: RunOutcome;
  /** The start of Zorro's answer. */
  reply?: string;
  error?: string;
};
type Change = {
  id: string;
  jobId: string;
  title: string;
  at: number;
  by: "owner" | "zorro";
  what: "created" | "edited" | "paused" | "resumed" | "deleted";
};
type Log = { runs: Run[]; changes: Change[] };
/** One job inside a commit of the owner's page. */
type Editing = { tx: Tx; jobs: Record<string, Job>; job: Job; log: Log; now: number; busy: boolean };

// Kept apart from the schedule, which every prompt reads. Both lists are oldest first.
const History = defineDoc<Log>({
  kind: "zorro.schedule-history",
  version: 1,
  scope: "session",
  initial: () => ({ runs: [], changes: [] }),
  checkpointWhen: () => true,
});

// The receipt and schedule change commit together. Pi retires the receipt when the tool task ends.
const ScheduleReceipt = defineDoc<{ result?: string }>({
  kind: "zorro.schedule-tool",
  version: 1,
  scope: "task",
  initial: () => ({}),
  checkpointWhen: () => true,
});

const Cancelled = defineSignal({ name: "zorro.schedule-cancelled", version: 1, schema: lit(true) });

const KEEP_RUNS = 500;
const KEEP_CHANGES = 300;
const MAX_TITLE = 200;
const MAX_TASK = 20_000;
const MAX_EXCERPT = 500;
/** Entries read per request, and how many such pages one overview may read of a conversation. */
const PAGE = 200;
const MAX_PAGES = 50;
const MAX_CONVERSATIONS = 50;

/** "2026-12-28T09:00" as the owner's clock shows it, in epoch milliseconds. */
export function localTime(text: string, timeZone: string): number {
  const stamp = text.replace(" ", "T");
  const wall = Date.parse(`${stamp}Z`);
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(stamp) ||
    Number.isNaN(wall) ||
    new Date(wall).toISOString().slice(0, 16) !== stamp
  )
    throw new Error(`Not a date and time: ${text}. Use YYYY-MM-DDTHH:MM.`);
  const format = (at: number) => {
    const shown = new Date(at).toLocaleString("sv-SE", { timeZone }).replace(" ", "T");
    return Date.parse(`${shown}Z`);
  };
  const day = 86_400_000;
  const matches = [wall - day, wall + day]
    .map((reference) => wall - (format(reference) - reference))
    .filter((candidate) => format(candidate) === wall);
  if (matches.length === 0) throw new Error(`${text} does not exist in ${timeZone}.`);
  // When the clock repeats a minute, use its first occurrence.
  return Math.min(...matches);
}

/** The reverse of `localTime`, to the minute. */
const localStamp = (at: number, timeZone: string) =>
  new Date(at).toLocaleString("sv-SE", { timeZone }).replace(" ", "T").slice(0, 16);

/** When the owner's current day began. A few zones skip midnight when the clocks change. */
function dayStart(now: number, timeZone: string): number {
  const date = localStamp(now, timeZone).slice(0, 10);
  try {
    return localTime(`${date}T00:00`, timeZone);
  } catch {
    return localTime(`${date}T01:00`, timeZone);
  }
}

const excerpt = (text: string) =>
  text.length > MAX_EXCERPT ? `${text.slice(0, MAX_EXCERPT).toWellFormed()}…` : text;

const inFlight = (last?: SubmissionRecord) => last?.status === "queued" || last?.status === "placed";
/** The owner stopped the answer, which ends the occurrence. An input withdrawn before that is retried. */
const wasStopped = (last?: SubmissionRecord) =>
  last?.reason === "aborted" && (last.type === "continue" || last.entry !== undefined);
const failure = (last?: SubmissionRecord) =>
  excerpt(
    typeof last?.detail === "string" && last.detail
      ? last.detail
      : `No answer${last?.reason ? ` (${last.reason.replaceAll("_", " ")})` : ""}.`,
  );

/** The history record of the job's current occurrence, added when it has none yet. */
function runOf(log: Log, job: Job, now: number, manual = job.sent?.manual === true): Run {
  const known = log.runs.find((run) => run.id === job.sent?.run);
  if (known) return known;
  log.runs.push({
    id: crypto.randomUUID(),
    jobId: job.id,
    title: job.title,
    trigger: manual ? "manual" : "schedule",
    dueAt: manual ? (job.runNow ?? now) : job.nextAt,
    startedAt: job.sent?.at ?? now,
    attempts: job.sent ? (job.sent.attempts ?? 1) : 0,
    outcome: "running",
  });
  if (log.runs.length > KEEP_RUNS) log.runs.splice(0, log.runs.length - KEEP_RUNS);
  return log.runs[log.runs.length - 1]!;
}

/** Ends the current occurrence, if there is one, and records how. */
function endRun(
  log: Log,
  job: Job,
  now: number,
  outcome: RunOutcome,
  note: { reply?: string; error?: string } = {},
) {
  if (!job.sent) return;
  const run = runOf(log, job, now);
  run.outcome = outcome;
  run.endedAt = now;
  delete run.error;
  if (note.reply) run.reply = excerpt(note.reply);
  if (note.error) run.error = note.error;
  delete job.sent;
}

function logChange(log: Log, job: Job, at: number, by: Change["by"], what: Change["what"]) {
  log.changes.push({ id: crypto.randomUUID(), jobId: job.id, title: job.title, at, by, what });
  if (log.changes.length > KEEP_CHANGES) log.changes.splice(0, log.changes.length - KEEP_CHANGES);
}

/** What the activity list calls each tool. Any other tool goes by its own name. */
const TOOLS: Record<string, string> = {
  action_status: "Checked an action",
  app_open: "Asked to open an app",
  browser_open: "Asked to open a page",
  calendar_create: "Asked to create an event",
  delegate: "Used a specialist",
  email_draft: "Asked to draft an email",
  email_send: "Asked to send an email",
  goal_save: "Updated a goal",
  initiative_settings: "Checked or changed initiative settings",
  intelligence_search: "Searched private notes",
  library_list: "Listed the library",
  library_read: "Read from the library",
  library_save: "Saved to the library",
  memory_forget: "Forgot something",
  memory_search: "Searched memory",
  message_owner: "Proposed a message to you",
  reminder_create: "Asked to create a reminder",
  schedule_add: "Set a reminder or task",
  schedule_cancel: "Cancelled a task",
  watch_cancel: "Stopped watching a page",
  watch_list: "Listed watches",
  watch_page: "Started watching a page",
  web_read: "Read a web page",
  web_search: "Searched the web",
};
const toolLabel = (name: string) => (Object.hasOwn(TOOLS, name) ? TOOLS[name]! : name.replaceAll("_", " "));

/** Loops that always run. They are managed where their results are, so they are listed without a way to stop them. */
const SERVICES: Record<string, { title: string; href: string }> = {
  "zorro.intelligence.workflow": { title: "Intelligence reviews", href: "/desk#activity" },
  "zorro.proactive.cycle": { title: "Proactive reviews", href: "/desk#settings" },
  "zorro.watches.check": { title: "Page watches", href: "/desk#watches" },
};

type Item = {
  id: string;
  at: number;
  what: string;
  detail: string;
  outcome: RunOutcome | "unfinished" | "proposed";
  result: string;
  chat: "main" | "background";
  /** The proposal in Actions that has the real outcome. */
  actionId?: string;
};

/** The argument that says best what a call was about. */
function subject(args: Readonly<Record<string, unknown>>): string {
  for (const key of ["title", "subject", "query", "url", "task", "text", "to", "app", "id"]) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) return value.trim().slice(0, 200).toWellFormed();
  }
  return "";
}

const textOf = (content: readonly { type: string; text?: string }[]) =>
  content.flatMap((part) => (part.type === "text" && part.text ? [part.text] : [])).join("\n");

/** A request the owner's page can explain; anything else is a fault. */
class Refusal extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

const PRIVATE = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
};
const PAGE_HTML = readFileSync(join(import.meta.dirname, "tasks.html"), "utf8");
const PAGE_SCRIPT = /<script>([\s\S]*?)<\/script>/.exec(PAGE_HTML)?.[1] ?? "";
const PAGE_POLICY = [
  "default-src 'none'",
  `script-src 'sha256-${createHash("sha256").update(PAGE_SCRIPT).digest("base64")}'`,
  "style-src 'unsafe-inline'",
  "img-src 'self'",
  "manifest-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'self'",
].join("; ");

const plugin: Plugin = (zorro, options) => {
  const { timezone } = zorro.config;
  const dailyTokens = options.dailyTokens === undefined ? undefined : Number(options.dailyTokens);
  if (dailyTokens !== undefined && (!Number.isSafeInteger(dailyTokens) || dailyTokens < 1))
    throw new Error("schedule.dailyTokens must be a positive whole number.");
  const warnPercent = Number(options.warnPercent ?? 80);
  if (!(warnPercent > 0 && warnPercent <= 100))
    throw new Error("schedule.warnPercent must be between 1 and 100.");

  const nextRun = (cron: string, after: number) =>
    CronExpressionParser.parse(cron, { tz: timezone, currentDate: new Date(after) })
      .next()
      .getTime();
  const show = (at: number) =>
    new Date(at).toLocaleString("en-US", { timeZone: timezone, dateStyle: "medium", timeStyle: "short" });
  const sorted = (doc?: { readonly jobs: Readonly<Record<string, Job>> }) =>
    Object.values(doc?.jobs ?? {}).sort((a, b) => a.nextAt - b.nextAt);
  /** When a job set for `at` or `cron` first runs; throws for anything but one of them, in the future. */
  const firstRun = (at: string | undefined, cron: string | undefined, now: number) => {
    if ((at === undefined) === (cron === undefined)) throw new Error("Give either at or cron.");
    if (cron !== undefined && cron.trim().split(/\s+/).length !== 5)
      throw new Error("Use a five-field cron expression.");
    const nextAt = cron === undefined ? localTime(at!, timezone) : nextRun(cron, now);
    if (nextAt <= now) throw new Error(`${show(nextAt)} has passed. It is ${zorro.now()}.`);
    return nextAt;
  };

  const checkpoint = { phase: "deliver" } as const;
  const complete = { status: "terminal", outcome: { status: "completed", result: null } } as const;
  const delivery = defineTask<{ id: string }, typeof checkpoint, null>({
    name: "zorro.schedule-delivery",
    version: 1,
    initial: () => checkpoint,
    phases: {
      deliver: async (task, runtime, context) => {
        const main = await runtime.conversation(task.conversationId, context);
        if (!main) throw new Error("Schedule conversation is missing.");
        await runtime.commit(async (tx) => {
          const { jobs } = await tx.doc(Schedule);
          const job = jobs[task.input.id];
          if (!job || job.timer !== task.id) return complete;
          const log = await tx.doc(History);
          delete job.wakeKey;
          const now = runtime.now();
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
          const requested = job.runNow !== undefined || job.sent?.manual === true;
          if (!requested && !job.paused && job.nextAt > now) return sleep(job.nextAt).state;

          const last = job.sent && (await tx.submission(job.sent.id));
          const stopped = wasStopped(last);
          if (last?.status === "done" || stopped) {
            const answer = last?.status === "done" ? last.answer : undefined;
            const entry = answer === undefined ? undefined : await tx.entry(answer);
            const reply = entry && toMessage(entry)?.text;
            endRun(log, job, now, stopped ? "stopped" : "done", reply ? { reply } : {});
            if (job.cron) {
              // A requested run leaves the schedule alone, even if a scheduled time came meanwhile.
              if (!requested) job.nextAt = nextRun(job.cron, now);
              if (job.paused) delete job.timer;
              else job.timer = await createDelivery(tx, job.id);
            } else {
              delete jobs[job.id];
            }
            return complete;
          }

          if (job.paused && job.runNow === undefined && !inFlight(last)) {
            endRun(log, job, now, "failed", { error: failure(last) });
            delete job.timer;
            return complete;
          }

          // A generation can hand the run to another generation. Wake and check again at each handoff.
          const { run, runFailure } = await tx.doc(LiveDoc, main.id);
          if (run) return { status: "waiting", checkpoint, on: [run.taskId], policy: "allSettled" };

          if (job.sent) {
            if (job.sent.retryAt === undefined) {
              const attempts = job.sent.attempts ?? 1;
              job.sent.retryAt = now + Math.min(300_000, 5_000 * 2 ** (attempts - 1));
              const record = runOf(log, job, now);
              job.sent.run = record.id;
              record.outcome = "retrying";
              record.error = failure(last);
              // A fresh task avoids keeping old signal receipts across an indefinite outage.
              job.timer = await createDelivery(tx, job.id);
              return complete;
            }
            if (job.sent.retryAt > now) return sleep(job.sent.retryAt).state;
          }

          // A legacy attempt can still be queued. A continue drains the inbox without adding a second reminder.
          const queued = last?.status === "queued";
          const resume =
            queued ||
            (job.sent &&
              last?.status === "unanswered" &&
              runFailure?.inputs.includes(job.sent.id) &&
              !["aborted", "reset", "nothing_to_answer"].includes(runFailure.reason));
          const wait = sleep(undefined, true);
          const id = await main.admit(tx, {
            ...(resume
              ? { type: "continue" }
              : {
                  ...zorro.message(
                    `${requested ? "Requested now" : "Scheduled now"}: "${job.title}". ${job.task}\n(Not written by ${zorro.config.owner}: do it and tell them the result, or give them the reminder.)`,
                    "schedule",
                  ),
                  whenBusy: "reject",
                }),
            notify: { taskId: task.id, key: wait.key },
          });
          const record = runOf(log, job, now, requested);
          record.attempts++;
          record.outcome = "running";
          job.sent = {
            id: queued ? last.id : id,
            at: now,
            attempts: Math.min(7, (job.sent?.attempts ?? 0) + 1),
            run: record.id,
            ...(requested ? { manual: true as const } : {}),
          };
          delete job.runNow;
          return wait.state;
        }, context);
      },
    },
    abort: (_task, runtime, context) =>
      runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
  });
  const createDelivery = (tx: Tx, id: string) =>
    tx.createTask(
      delivery,
      { id },
      {
        conversationId: zorro.main.id,
        ownership: { kind: "conversation" },
        background: true,
      },
    );
  /** Lets go of the job's delivery task, which ends once it wakes. It writes a task, so do table reads first. */
  const detach = async (tx: Tx, job: Job) => {
    if (job.timer !== undefined && job.wakeKey !== undefined)
      await tx.signal(job.timer, Cancelled, job.wakeKey, true);
    delete job.timer;
    delete job.wakeKey;
  };
  /** Gives a changed job a fresh delivery task, unless it is paused with nothing to run. */
  const rearm = async (tx: Tx, job: Job) => {
    await detach(tx, job);
    if (!job.paused || job.runNow !== undefined) job.timer = await createDelivery(tx, job.id);
  };
  const remove = async (tx: Tx, jobs: Record<string, Job>, id: string, by: Change["by"], now: number) => {
    const job = jobs[id]!;
    const log = await tx.doc(History);
    endRun(log, job, now, "cancelled", { error: "The task was deleted before this run ended." });
    logChange(log, job, now, by, "deleted");
    await detach(tx, job);
    delete jobs[id];
  };

  /** Changes one job for the owner. `busy` means an answer is on its way or waits to be recorded. */
  const change = (id: unknown, work: (state: Editing) => Promise<void>) =>
    zorro.harness.commit(async (tx) => {
      const { jobs } = await tx.doc(Schedule);
      if (typeof id !== "string" || !Object.hasOwn(jobs, id))
        throw new Refusal("That task is gone. It finished or was deleted.", 404);
      const job = jobs[id]!;
      const last = job.sent && (await tx.submission(job.sent.id));
      const busy = last !== undefined && (last.status !== "unanswered" || wasStopped(last));
      await work({ tx, jobs, job, log: await tx.doc(History), now: Date.now(), busy });
    }, zorro.ctx);

  const edit = (body: Record<string, unknown>) => {
    const title = typeof body.title === "string" ? body.title.replace(/\s+/g, " ").trim() : "";
    const text = typeof body.task === "string" ? body.task.trim() : "";
    const { at, cron: rule } = body;
    if (!title || title.length > MAX_TITLE)
      throw new Refusal(`Give the task a title of at most ${MAX_TITLE} characters.`);
    if (!text || text.length > MAX_TASK)
      throw new Refusal(`Say what to do, in at most ${MAX_TASK} characters.`);
    if ((at !== undefined && typeof at !== "string") || (rule !== undefined && typeof rule !== "string"))
      throw new Refusal("Give a date and time, or a cron expression.");
    const cron = rule?.trim();
    return change(body.id, async ({ tx, job, log, now, busy }) => {
      if (busy) throw new Refusal("It is running now. Stop it or let it finish, then edit it.", 409);
      const sameTime =
        cron === undefined
          ? job.cron === undefined && at === localStamp(job.nextAt, timezone)
          : at === undefined && cron === job.cron;
      if (!sameTime) {
        try {
          job.nextAt = firstRun(at, cron, now);
        } catch (error) {
          throw new Refusal(error instanceof Error ? error.message : String(error));
        }
      }
      endRun(log, job, now, "cancelled", { error: "The task was edited before this run succeeded." });
      job.title = title;
      job.task = text;
      if (cron === undefined) delete job.cron;
      else job.cron = cron;
      logChange(log, job, now, "owner", "edited");
      await rearm(tx, job);
    });
  };

  const pause = (id: unknown) =>
    change(id, async ({ tx, job, log, now, busy }) => {
      if (job.paused) return;
      job.paused = true;
      delete job.runNow;
      logChange(log, job, now, "owner", "paused");
      // A run under way finishes and is recorded; the delivery task then stops there.
      if (busy) return;
      endRun(log, job, now, "cancelled", { error: "The task was paused before this run succeeded." });
      await rearm(tx, job);
    });

  const resume = (id: unknown) =>
    change(id, async ({ tx, job, log, now, busy }) => {
      if (!job.paused) return;
      delete job.paused;
      logChange(log, job, now, "owner", "resumed");
      // Repeats missed during the pause are skipped. A single reminder that was missed is given now.
      // A scheduled occurrence that is not settled yet keeps its time until it is.
      if (job.cron && job.nextAt <= now && (!job.sent || job.sent.manual))
        job.nextAt = nextRun(job.cron, now);
      if (!busy) await rearm(tx, job);
    });

  const runNow = (id: unknown) =>
    change(id, async ({ tx, job, log, now, busy }) => {
      if (busy) throw new Refusal("It is already running.", 409);
      if (job.sent && !job.paused) job.sent.retryAt = now;
      else {
        endRun(log, job, now, "failed");
        job.runNow ??= now;
      }
      await rearm(tx, job);
    });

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
    const sent = typeof id === "string" && Object.hasOwn(jobs, id) ? jobs[id]!.sent : undefined;
    if (!sent || !(await abortRun(zorro.main.id, (run) => run.inputs.includes(sent.id))))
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

  const overview = async () => {
    const now = Date.now();
    const [schedule, history, inspection] = await Promise.all([
      zorro.harness.snapshot(Schedule, zorro.ctx),
      zorro.harness.snapshot(History, zorro.ctx),
      zorro.harness.inspect(zorro.ctx),
    ]);
    const jobs = sorted(schedule);
    const unsettled = new Set(inspection.submissions.map((submission) => submission.id));

    const tasks = jobs.map((job) => {
      const running = job.sent !== undefined && unsettled.has(job.sent.id);
      const state = running
        ? "running"
        : job.paused && job.runNow === undefined
          ? "paused"
          : job.sent
            ? "retrying"
            : (job.runNow ?? job.nextAt) <= now
              ? "waiting"
              : "scheduled";
      const missed = job.cron !== undefined && job.nextAt <= now;
      const nextAt =
        missed && (job.paused || job.sent)
          ? nextRun(job.cron!, now)
          : job.sent && !job.cron
            ? undefined
            : job.nextAt;
      const runs = (history?.runs ?? []).filter((run) => run.jobId === job.id);
      const changes = (history?.changes ?? []).filter((entry) => entry.jobId === job.id);
      return {
        id: job.id,
        title: job.title,
        task: job.task,
        cron: job.cron,
        at: job.cron === undefined ? localStamp(job.nextAt, timezone) : undefined,
        nextAt,
        state,
        paused: job.paused === true,
        retryAt: state === "retrying" ? job.sent?.retryAt : undefined,
        error: state === "retrying" ? runs.find((run) => run.id === job.sent?.run)?.error : undefined,
        runs: runs.slice(-20).reverse(),
        changes: changes.slice(-20).reverse(),
      };
    });

    const records = new Map(inspection.tasks.map(({ record }) => [Number(record.id), record] as const));
    const active = new Set(
      inspection.tasks
        .filter(({ record }) => ["pi.generation", "pi.tool", "pi.compaction"].includes(record.kind))
        .map(({ record }) => record.conversationId),
    );
    const running: { id: string; title: string; detail: string; since?: number }[] = [];
    for (const id of active) {
      const live = await zorro.harness.snapshot(LiveDoc, id, zorro.ctx);
      const since = (taskId: number) => records.get(taskId)?.startedAt;
      const run = live?.run;
      if (run) {
        const job = jobs.find(({ sent }) => sent && run.inputs.includes(sent.id));
        const main = id === zorro.main.id;
        running.push({
          id: `run:${id}:${run.inputs[0] ?? 0}`,
          title: job ? job.title : main ? "Answering in the chat" : "Private background work",
          detail: job ? "Task" : main ? "Chat" : "Background",
          since: job?.sent?.at ?? since(run.taskId),
        });
      }
      for (const tool of [...(live?.tools ?? []), ...(live?.nestedTools ?? [])])
        if (tool.status !== "done" && tool.taskId !== undefined && records.has(tool.taskId))
          running.push({
            id: `task:${tool.taskId}`,
            title: tool.name.replaceAll("_", " "),
            detail: "Step",
            since: since(tool.taskId),
          });
      for (const { taskId } of live?.compactions ?? [])
        running.push({
          id: `task:${taskId}`,
          title: "Condensing a long conversation",
          detail: "Upkeep",
          since: since(taskId),
        });
    }

    const services = Object.entries(SERVICES).flatMap(([kind, service]) => {
      const found = inspection.tasks.filter(({ record }) => record.kind === kind);
      return found.length ? [{ ...service, count: found.length }] : [];
    });
    return { now, timezone, tasks, running, services };
  };

  /** The chat first, then the newest private conversations, such as the one proactive reviews think in. */
  const conversations = async () => {
    const { items } = await zorro.harness.commit(
      (tx) => tx.scanConversations({ order: "descending" }, MAX_CONVERSATIONS),
      zorro.ctx,
    );
    const found = [zorro.main];
    for (const { id } of items) {
      const other = id === zorro.main.id ? undefined : await zorro.harness.conversation(id, zorro.ctx);
      if (other) found.push(other);
    }
    return found;
  };
  async function* newestEntries(conversation: Conversation) {
    let cursor: Cursor | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const { items, next } = await conversation.entries({}, PAGE, cursor, zorro.ctx);
      yield* items;
      if (!next) return;
      cursor = next;
    }
  }

  /** What Zorro did, read from the transcripts themselves, with the runs of tasks and the owner's changes to them. */
  const activity = async (limit: number) => {
    const items: Item[] = [];
    for (const conversation of await conversations()) {
      const chat = conversation.id === zorro.main.id ? "main" : "background";
      // Newest first, a result comes before its call. Some models use a call id again in a later turn.
      const results = new Map<string, { failed: boolean; text: string }>();
      let found = 0;
      for await (const entry of newestEntries(conversation)) {
        if (found > limit) break;
        const nudge = entry.data as { text?: unknown; at?: unknown } | undefined;
        if (entry.kind === "zorro.nudge" && typeof nudge?.text === "string" && typeof nudge.at === "number") {
          found++;
          items.push({
            id: `entry:${entry.id}`,
            at: nudge.at,
            what: "Wrote to you",
            detail: "",
            outcome: "done",
            result: excerpt(nudge.text),
            chat,
          });
          continue;
        }
        const message = entry.model?.[0];
        if (message?.role === "toolResult")
          results.set(message.toolCallId, { failed: message.isError, text: textOf(message.content) });
        if (message?.role !== "assistant") continue;
        for (const [index, call] of message.content.entries()) {
          if (call.type !== "toolCall") continue;
          const result = results.get(call.id);
          results.delete(call.id);
          const actionId = /^Action ([\da-f-]{36}) /.exec(result?.text ?? "")?.[1];
          found++;
          items.push({
            id: `entry:${entry.id}:${index}`,
            at: message.timestamp,
            what: toolLabel(call.name),
            detail: subject(call.arguments),
            outcome: !result ? "unfinished" : result.failed ? "failed" : actionId ? "proposed" : "done",
            result: excerpt(result?.text ?? ""),
            chat,
            ...(actionId ? { actionId } : {}),
          });
        }
      }
    }
    const history = await zorro.harness.snapshot(History, zorro.ctx);
    for (const run of history?.runs ?? [])
      items.push({
        id: `run:${run.id}`,
        at: run.startedAt,
        what: run.trigger === "manual" ? "Ran a task you asked for" : "Ran a scheduled task",
        detail: run.title,
        outcome: run.outcome,
        result: run.reply ?? run.error ?? "",
        chat: "main",
      });
    // What Zorro changed is in the list already, as the tool call that did it.
    for (const entry of history?.changes ?? [])
      if (entry.by === "owner")
        items.push({
          id: `change:${entry.id}`,
          at: entry.at,
          what: `You ${entry.what} a task`,
          detail: entry.title,
          outcome: "done",
          result: "",
          chat: "main",
        });
    items.sort((a, b) => b.at - a.at);
    return { items: items.slice(0, limit), more: items.length > limit };
  };

  const usage = async () => {
    const since = dayStart(Date.now(), timezone);
    const today = { tokens: 0, cost: 0 };
    for (const conversation of await conversations())
      for await (const entry of newestEntries(conversation)) {
        const message = entry.model?.[0];
        if (message?.role !== "assistant" && message?.role !== "toolResult") continue;
        if (message.timestamp < since) break;
        today.tokens += message.usage?.totalTokens ?? 0;
        today.cost += message.usage?.cost.total ?? 0;
      }
    const total = await zorro.harness.usage(zorro.ctx);
    const models = Object.entries(total.models)
      .map(([name, spent]) => ({
        name,
        input: spent.input + spent.cacheRead + spent.cacheWrite,
        output: spent.output,
        tokens: spent.totalTokens,
        cost: spent.cost.total,
      }))
      .sort((a, b) => b.tokens - a.tokens);
    const level =
      dailyTokens === undefined || today.tokens < (dailyTokens * warnPercent) / 100
        ? "ok"
        : today.tokens < dailyTokens
          ? "near"
          : "over";
    return { today, limit: dailyTokens, level, models };
  };

  const json = (value: unknown, status = 200) => Response.json(value, { status, headers: PRIVATE });
  const respond = async (work: () => Promise<unknown>) => {
    try {
      return json((await work()) ?? { ok: true });
    } catch (error) {
      if (error instanceof Refusal) return json({ error: error.message }, error.status);
      throw error;
    }
  };
  const post = (work: (body: Record<string, unknown>) => Promise<unknown>) => (request: Request) =>
    respond(async () => {
      const body: unknown = await request.json().catch(() => null);
      if (body === null || typeof body !== "object" || Array.isArray(body))
        throw new Refusal("Expected a JSON object.");
      return work(body as Record<string, unknown>);
    });

  return {
    routes: {
      "GET /tasks": () =>
        new Response(PAGE_HTML, {
          headers: {
            ...PRIVATE,
            "content-type": "text/html; charset=utf-8",
            "content-security-policy": PAGE_POLICY,
          },
        }),
      "GET /tasks/data": () => respond(overview),
      "GET /tasks/usage": () => respond(usage),
      "GET /tasks/activity": (request) =>
        respond(async () => {
          const limit = Number(new URL(request.url).searchParams.get("limit") ?? 50);
          if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500)
            throw new Refusal("The limit must be between 1 and 500.");
          return activity(limit);
        }),
      "POST /tasks/edit": post(edit),
      "POST /tasks/pause": post(({ id }) => pause(id)),
      "POST /tasks/resume": post(({ id }) => resume(id)),
      "POST /tasks/run": post(({ id }) => runNow(id)),
      "POST /tasks/stop": post(({ id }) => stop(id)),
      "POST /tasks/delete": post(({ id }) =>
        change(id, ({ tx, jobs, job, now }) => remove(tx, jobs, job.id, "owner", now)),
      ),
      "POST /tasks/work/cancel": post(({ id }) => cancelWork(id)),
    },
    extension: {
      tasks: [delivery],
      sections: [
        section("schedule", async ({ read }, ctx) => {
          const jobs = sorted(await read.snapshot(Schedule, ctx))
            .filter((job) => job.cron || !job.sent)
            .map(
              (job) =>
                `- ${job.id}: ${job.title} (${job.paused ? "paused, " : ""}${job.cron ? `cron ${job.cron}` : show(job.nextAt)}): ${job.task}`,
            );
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
                const nextAt = firstRun(at, cron, now);
                const { jobs } = await tx.doc(Schedule);
                let id = crypto.randomUUID().slice(0, 6);
                while (Object.hasOwn(jobs, id)) id = crypto.randomUUID().slice(0, 6);
                const timer = await createDelivery(tx, id);
                jobs[id] = { id, title, task, nextAt, timer, ...(cron === undefined ? {} : { cron }) };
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
                await remove(tx, jobs, id, "zorro", api.now());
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
        const { jobs } = await tx.doc(Schedule);
        const missing: Job[] = [];
        for (const job of sorted({ jobs })) {
          if (job.paused && !job.sent && job.runNow === undefined) continue;
          const timer = job.timer === undefined ? undefined : await tx.task(job.timer);
          if (!timer || timer.state.status === "terminal" || timer.abortRequested) missing.push(job);
        }
        for (const job of missing) {
          delete job.wakeKey;
          job.timer = await createDelivery(tx, job.id);
        }
      }, zorro.ctx);
    },
  };
};
export default plugin;
