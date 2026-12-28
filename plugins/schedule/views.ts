/** What the owner's page shows: the jobs, running work, activity and use. It only reads. */
import { type Conversation, type ConversationId, type Cursor, LiveDoc } from "@earendil-works/pi-durable";
import type { Zorro } from "../../src/plugin.ts";
import { Threads } from "../chat/threads.ts";
import { readToday } from "../usage/read.ts";
import type { Limits } from "./delivery.ts";
import { actionIdOf, effectOf, resultOf, type ToolOutcome, type ToolResult } from "./effects.ts";
import {
  type Change,
  excerpt,
  History,
  type Job,
  type Outcome,
  type Request,
  type Run,
  Schedule,
  sortedJobs,
} from "./state.ts";
import { countRuns, localStamp, nextRun } from "./time.ts";

/** Entries read per request, and how many such pages one overview may read of a conversation. */
const PAGE = 200;
const MAX_PAGES = 50;
const MAX_CONVERSATIONS = 50;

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
  machines_list: "Listed configured machines",
  machine_request: "Requested a machine command",
  machine_status: "Checked a machine operation",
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

/** The history as a snapshot gives it, which nobody may change. */
type PastRun = Readonly<Omit<Run, "requests">> & { readonly requests?: readonly Readonly<Request>[] };
type Past = { readonly runs: readonly PastRun[]; readonly changes: readonly Readonly<Change>[] };

/**
 * The conversation something happened in. A side chat the owner can still open has its address. Private work and
 * deleted chats are both "background", which tells nothing more about them.
 */
type Place = { chat: "main" | "background" } | { chat: "thread"; href: string };

/**
 * The side chat a job or run is bound to. It is unavailable once the owner deleted it, and the work then stays where it
 * is: it never moves to the main chat. What is not bound belongs to the main chat and has no destination.
 */
type Destination = Extract<Place, { chat: "thread" }> | { chat: "unavailable" };
/** A job or a run, with the side chat it was made for, if any. */
type Bound = { readonly id: string; readonly conversationId?: ConversationId };

/** What a run is called when it is not for a job. */
const RUNS: Record<Place["chat"], { title: string; detail: string }> = {
  main: { title: "Answering in the chat", detail: "Chat" },
  thread: { title: "Answering in a side chat", detail: "Side chat" },
  background: { title: "Private background work", detail: "Background" },
};

type Item = (Place | Destination) & {
  id: string;
  at: number;
  what: string;
  detail: string;
  outcome: Outcome | ToolOutcome;
  result: string;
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

function stateOf(job: Readonly<Job>, running: boolean, now: number) {
  if (running) return "running";
  if (job.paused && job.runNow === undefined) return "paused";
  if (job.sent) return "retrying";
  if (job.runNow !== undefined) return "waiting";
  if (job.held) return job.problem?.outcome ?? "failed";
  if (job.nextAt <= now) return "waiting";
  // The last run went wrong, and the schedule goes on.
  return job.problem?.outcome ?? "scheduled";
}

export function createViews(
  zorro: Zorro,
  options: Limits & { dailyTokens: number | undefined; warnPercent: number },
) {
  const { timezone } = zorro.config;
  const { maxAttempts, dailyTokens, warnPercent } = options;

  const describe = (
    job: Readonly<Job>,
    running: boolean,
    history: Past | undefined,
    now: number,
    destinationOf: (bound: Bound) => Destination | undefined,
  ) => {
    const state = stateOf(job, running, now);
    const runs = (history?.runs ?? []).filter((run) => run.jobId === job.id);
    const changes = (history?.changes ?? []).filter((entry) => entry.jobId === job.id);
    const current = job.sent ? runs.find((run) => run.id === job.sent?.run) : undefined;
    const latest = current ?? runs.at(-1);
    const due = job.nextAt <= now;
    const skipping = job.cron !== undefined && (job.paused === true || job.held === true);
    // Times that passed while a run waits, retries or is held. A held time itself gets no run any more.
    const passed =
      job.cron && due && !job.paused
        ? countRuns(job.cron, job.held ? job.nextAt - 1 : job.nextAt, now, timezone)
        : 0;
    const none = (job.held && !job.paused) || (!job.cron && job.sent !== undefined);
    const nextAt = none
      ? undefined
      : job.cron && due && (job.paused || job.sent)
        ? nextRun(job.cron, now, timezone)
        : job.nextAt;
    return {
      id: job.id,
      goalId: job.goalId,
      title: job.title,
      task: job.task,
      cron: job.cron,
      at: job.cron === undefined ? localStamp(job.nextAt, timezone) : undefined,
      nextAt,
      state,
      paused: job.paused === true,
      /** It waits for the owner, because it kept failing or must not repeat itself. */
      held: job.held === true,
      retryAt: state === "retrying" ? job.sent?.retryAt : undefined,
      error:
        state === "retrying"
          ? current?.error
          : state === job.problem?.outcome
            ? job.problem?.error
            : undefined,
      trigger: latest?.trigger,
      reason: latest?.reason,
      attempts: latest?.attempts ?? 0,
      maxAttempts,
      /** Its time has come and it has not been done. */
      overdue: due && !running && !skipping,
      dueAt: due && !skipping ? job.nextAt : undefined,
      missed: (job.missed ?? 0) + passed,
      failures: job.failures ?? 0,
      destination: destinationOf(job),
      runs: runs
        .slice(-20)
        .reverse()
        // The destination says all there is to know: the id of a deleted chat stays here.
        .map((run) => ({ ...run, conversationId: undefined, destination: destinationOf(run) })),
      changes: changes.slice(-20).reverse(),
    };
  };

  /** Looks up the owner's chats once, to tell where each conversation belongs. The chat plugin can be off. */
  const places = async () => {
    const chats = new Set<number>(((await zorro.services.threads?.()) ?? []).map(({ id }) => id));
    const threads = (await zorro.harness.snapshot(Threads, zorro.ctx))?.threads;
    const placeOf = (id: number): Place => {
      if (id === zorro.main.id) return { chat: "main" };
      return chats.has(id) ? { chat: "thread", href: `/#thread/${id}` } : { chat: "background" };
    };
    /** Undefined for the main chat. The owner can read the chat of a channel, but no task ever answers there. */
    const destinationOf = ({ conversationId: id }: Bound): Destination | undefined => {
      if (id === undefined) return undefined;
      const place = placeOf(id);
      if (place.chat === "main") return undefined;
      const thread = threads?.[id];
      return place.chat === "thread" && thread?.deleted === false && !thread.channel
        ? place
        : { chat: "unavailable" };
    };
    return { placeOf, destinationOf };
  };

  const overview = async () => {
    const now = Date.now();
    const [schedule, history, inspection] = await Promise.all([
      zorro.harness.snapshot(Schedule, zorro.ctx),
      zorro.harness.snapshot(History, zorro.ctx),
      zorro.harness.inspect(zorro.ctx),
    ]);
    // After the jobs, so that a chat deleted meanwhile gets no link.
    const { placeOf, destinationOf } = await places();
    const jobs = sortedJobs(schedule);
    const unsettled = new Set(inspection.submissions.map((submission) => submission.id));
    const tasks = jobs.map((job) =>
      describe(job, job.sent !== undefined && unsettled.has(job.sent.id), history, now, destinationOf),
    );

    const records = new Map(inspection.tasks.map(({ record }) => [Number(record.id), record] as const));
    const active = new Set(
      inspection.tasks
        .filter(({ record }) => ["pi.generation", "pi.tool", "pi.compaction"].includes(record.kind))
        .map(({ record }) => record.conversationId),
    );
    const running: (Place & { id: string; title: string; detail: string; since?: number })[] = [];
    for (const id of active) {
      const place = placeOf(id);
      const live = await zorro.harness.snapshot(LiveDoc, id, zorro.ctx);
      const since = (taskId: number) => records.get(taskId)?.startedAt;
      const run = live?.run;
      if (run) {
        const job = jobs.find(({ sent }) => sent && run.inputs.includes(sent.id));
        running.push({
          id: `run:${id}:${run.inputs[0] ?? 0}`,
          ...(job ? { title: job.title, detail: "Task" } : RUNS[place.chat]),
          since: job?.sent?.at ?? since(run.taskId),
          ...place,
        });
      }
      for (const tool of [...(live?.tools ?? []), ...(live?.nestedTools ?? [])])
        if (tool.status !== "done" && tool.taskId !== undefined && records.has(tool.taskId))
          running.push({
            id: `task:${tool.taskId}`,
            title: tool.name.replaceAll("_", " "),
            detail: "Step",
            since: since(tool.taskId),
            ...place,
          });
      for (const { taskId } of live?.compactions ?? [])
        running.push({
          id: `task:${taskId}`,
          title: "Condensing a long conversation",
          detail: "Upkeep",
          since: since(taskId),
          ...place,
        });
    }

    const services = Object.entries(SERVICES).flatMap(([kind, service]) => {
      const found = inspection.tasks.filter(({ record }) => record.kind === kind);
      return found.length ? [{ ...service, count: found.length }] : [];
    });
    return { now, timezone, tasks, running, services };
  };

  /** The main chat first, then the newest others: side chats, and private ones such as those of reviews. */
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
    const [read, history] = await Promise.all([conversations(), zorro.harness.snapshot(History, zorro.ctx)]);
    // After the lists, so that a chat deleted meanwhile gets no link.
    const { placeOf, destinationOf } = await places();
    for (const conversation of read) {
      const place = placeOf(conversation.id);
      // Newest first, a result comes before its call. Some models use a call id again in a later turn.
      const results = new Map<string, ToolResult>();
      let found = 0;
      for await (const entry of newestEntries(conversation)) {
        // Past its own entries, a fork gives what its parent wrote. That is listed there.
        if (found > limit || entry.conversationId !== conversation.id) break;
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
            ...place,
          });
          continue;
        }
        const message = entry.model?.[0];
        if (message?.role === "toolResult") results.set(message.toolCallId, resultOf(message));
        if (message?.role !== "assistant") continue;
        for (const [index, call] of message.content.entries()) {
          if (call.type !== "toolCall") continue;
          const result = results.get(call.id);
          results.delete(call.id);
          const effect = effectOf(call.name, result);
          const actionId = actionIdOf(effect);
          found++;
          items.push({
            id: `entry:${entry.id}:${index}`,
            at: message.timestamp,
            what: toolLabel(call.name),
            detail: subject(call.arguments),
            outcome: effect.outcome,
            result: excerpt(result?.text ?? ""),
            ...place,
            ...(actionId ? { actionId } : {}),
          });
        }
      }
    }
    for (const run of history?.runs ?? [])
      items.push({
        id: `run:${run.id}`,
        at: run.startedAt,
        what: run.trigger === "manual" ? "Ran a task you asked for" : "Ran a scheduled task",
        detail: run.title,
        outcome: run.outcome,
        result: [run.error, run.reply].filter(Boolean).join("\n"),
        ...(destinationOf(run) ?? { chat: "main" as const }),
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
    const { complete, today: used, allTime } = await readToday(zorro);
    // The page expects a number. An unknown cost is told by `unpricedTokens`.
    const today = { ...used, cost: used.cost ?? 0 };
    const models = allTime.models.map((model) => ({ ...model, cost: model.cost ?? 0 }));
    const level =
      dailyTokens === undefined || today.tokens < (dailyTokens * warnPercent) / 100
        ? "ok"
        : today.tokens < dailyTokens
          ? "near"
          : "over";
    /** When not `complete`, today's use can be more than this, and so can the level. */
    return { today, limit: dailyTokens, level, models, complete };
  };

  return { overview, activity, usage };
}
