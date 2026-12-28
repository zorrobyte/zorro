/** What is stored about jobs and their runs. Optional fields are missing on records saved by earlier versions. */
import { type ConversationId, defineDoc, type SubmissionId, type TaskId } from "@earendil-works/pi-durable";

export type Outcome =
  | "running"
  | "retrying"
  /** Answered, and nothing it did was refused, failed or left to someone else. */
  | "done"
  /** Answered, but something it asked for waits for approval or still runs elsewhere. */
  | "submitted"
  /** Answered, but the owner's rules refused the action. */
  | "blocked"
  /** An action failed, or the job failed while paused. */
  | "failed"
  /** It may have changed something before it broke off, so it is not repeated without the owner. */
  | "uncertain"
  /** Every allowed attempt failed. */
  | "exhausted"
  | "stopped"
  | "cancelled";

/** Outcomes that need the owner. */
export type Trouble = Extract<Outcome, "blocked" | "failed" | "uncertain" | "exhausted">;
const TROUBLE: readonly Outcome[] = ["blocked", "failed", "uncertain", "exhausted"];
export const isTrouble = (outcome: Outcome): outcome is Trouble => TROUBLE.includes(outcome);

export type Job = {
  id: string;
  title: string;
  task: string;
  cron?: string;
  nextAt: number;
  /** An owner-enabled goal execution task, whose scope and lifecycle belong to this goal. */
  goalId?: string;
  /** Only when it was set in an ordinary side chat: that chat, for good. Any other job runs in the main chat. */
  conversationId?: ConversationId;
  /** The last attempt to have a due job answered. */
  sent?: {
    id: SubmissionId;
    at: number;
    attempts?: number;
    retryAt?: number;
    /** Its record in the history. */
    run?: string;
    /** Asked for with "run now", so it leaves the schedule as it is. */
    manual?: true;
    /** The newest entry of the chat when the attempt began. What it did comes after. */
    from?: number;
    /** An attempt of this run already changed something, so it may only be continued and never started afresh. */
    acted?: true;
  };
  timer?: TaskId<null>;
  wakeKey?: string;
  /** Neither starts nor retries by itself, because the owner said so. */
  paused?: true;
  /** The same, because it kept failing. */
  held?: true;
  /** When the owner asked for a run outside the schedule that has not started yet. */
  runNow?: number;
  /** How the last run went wrong. Gone after the next one that did not. */
  problem?: { outcome: Trouble; at: number; run: string; error?: string };
  /** Runs in a row that went wrong. */
  failures?: number;
  /** Scheduled times that passed without a run of their own. */
  missed?: number;
};
export type Jobs = Record<string, Job>;

export const Schedule = defineDoc<{ jobs: Jobs; zone?: string }>({
  kind: "zorro.schedule",
  version: 1,
  scope: "session",
  initial: () => ({ jobs: {} }),
  checkpointWhen: () => true,
});

/** Something a run asked for whose outcome is recorded at `href`. */
export type Request = { href: string; id?: string };

/** One occurrence of a job, however many attempts it takes. */
export type Run = {
  id: string;
  jobId: string;
  goalId?: string;
  title: string;
  /** The side chat of its job, if that has one. */
  conversationId?: ConversationId;
  trigger: "schedule" | "manual";
  /** Why it started, in a sentence for the owner. */
  reason?: string;
  dueAt: number;
  startedAt: number;
  endedAt?: number;
  attempts: number;
  outcome: Outcome;
  /** The start of Zorro's answer. */
  reply?: string;
  error?: string;
  /** Later scheduled times that passed before this run ended, and got no run of their own. */
  missed?: number;
  /** Tool calls the transcript shows for this run, and how many of them failed. */
  calls?: number;
  failedCalls?: number;
  requests?: Request[];
  /** Most consequential unresolved action across attempts. Folded into outcome and error when the run ends. */
  issue?: { outcome: "blocked" | "failed" | "uncertain"; error: string };
};
export type Change = {
  id: string;
  jobId: string;
  title: string;
  at: number;
  by: "owner" | "zorro";
  what: "created" | "edited" | "paused" | "resumed" | "deleted";
};
export type Log = { runs: Run[]; changes: Change[] };

// Kept apart from the schedule, which every prompt reads. Both lists are oldest first.
export const History = defineDoc<Log>({
  kind: "zorro.schedule-history",
  version: 1,
  scope: "session",
  initial: () => ({ runs: [], changes: [] }),
  checkpointWhen: () => true,
});

const KEEP_RUNS = 500;
const KEEP_CHANGES = 300;
const MAX_EXCERPT = 500;
const MAX_TITLE = 200;
const MAX_TASK = 20_000;
/** Every prompt lists the jobs, and every look at the page counts their times. */
export const MAX_JOBS = 200;

/** The title and text of a job, from the owner or from Zorro. Throws when they are empty or too long. */
export function wording(title: unknown, task: unknown): { title: string; task: string } {
  const name = typeof title === "string" ? title.replace(/\s+/g, " ").trim() : "";
  const text = typeof task === "string" ? task.trim() : "";
  if (!name || name.length > MAX_TITLE)
    throw new Error(`Give the task a title of at most ${MAX_TITLE} characters.`);
  if (!text || text.length > MAX_TASK) throw new Error(`Say what to do, in at most ${MAX_TASK} characters.`);
  return { title: name, task: text };
}

export const excerpt = (text: string) =>
  text.length > MAX_EXCERPT ? `${text.slice(0, MAX_EXCERPT).toWellFormed()}…` : text;

export const sortedJobs = (doc?: { readonly jobs: Readonly<Jobs> }) =>
  Object.values(doc?.jobs ?? {}).sort((a, b) => a.nextAt - b.nextAt);

/** How an occurrence came about. */
export type Start = { manual: boolean; reason?: string };

/** The history record of the job's current occurrence, added when it has none yet. */
export function runOf(
  log: Log,
  job: Job,
  now: number,
  start: Start = { manual: job.sent?.manual === true },
): Run {
  const known = log.runs.find((run) => run.id === job.sent?.run);
  if (known) return known;
  log.runs.push({
    id: crypto.randomUUID(),
    jobId: job.id,
    ...(job.goalId === undefined ? {} : { goalId: job.goalId }),
    title: job.title,
    ...(job.conversationId === undefined ? {} : { conversationId: job.conversationId }),
    trigger: start.manual ? "manual" : "schedule",
    ...(start.reason === undefined ? {} : { reason: start.reason }),
    dueAt: start.manual ? (job.runNow ?? now) : job.nextAt,
    startedAt: job.sent?.at ?? now,
    attempts: job.sent ? (job.sent.attempts ?? 1) : 0,
    outcome: "running",
  });
  if (log.runs.length > KEEP_RUNS) log.runs.splice(0, log.runs.length - KEEP_RUNS);
  return log.runs[log.runs.length - 1]!;
}

/** Ends the current occurrence, if there is one, and records how. With `start` also one that could not begin. */
export function endRun(
  log: Log,
  job: Job,
  now: number,
  outcome: Outcome,
  note: { reply?: string; error?: string } = {},
  start?: Start,
): Run | undefined {
  if (!job.sent && !start) return undefined;
  const run = runOf(log, job, now, start);
  run.outcome = outcome;
  run.endedAt = now;
  delete run.issue;
  delete run.error;
  if (note.reply) run.reply = excerpt(note.reply);
  if (note.error) run.error = excerpt(note.error);
  delete job.sent;
  return run;
}

export function logChange(log: Log, job: Job, at: number, by: Change["by"], what: Change["what"]) {
  log.changes.push({ id: crypto.randomUUID(), jobId: job.id, title: job.title, at, by, what });
  if (log.changes.length > KEEP_CHANGES) log.changes.splice(0, log.changes.length - KEEP_CHANGES);
}
