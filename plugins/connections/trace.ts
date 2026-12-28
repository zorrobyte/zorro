/** Works out which scheduled task a call belongs to. Reads committed records only, never what a message or model says. */
import { createHash } from "node:crypto";
import {
  type ConversationId,
  defineDoc,
  type EntryId,
  LiveDoc,
  type SubmissionId,
  type TaskId,
  type Tx,
} from "@earendil-works/pi-durable";
import type { Zorro } from "../../src/plugin.ts";
import { type Origin, originOf } from "../actions/origin.ts";
import { type Job, type Jobs, Schedule } from "../schedule/state.ts";
import type { Principal } from "./policy.ts";

/** One attempt of a task, as it was when the call was made. */
export type TaskRef = {
  id: string;
  title: string;
  /** Changes with what the task does and when, so a permission for the old one does not fit the new one. */
  version: string;
  /** The occurrence. Retries of it share this. */
  run: string;
  repeats: boolean;
};

export type Trace = {
  principal: Principal;
  source: string;
  /** Where the call was made. */
  conversation?: number;
  /** The host called the tool itself, outside any run of the model. */
  direct?: true;
  /** Every task whose work this is or continues, also a task that is gone by now. */
  tasks: { id: string; title: string }[];
  /** It continues earlier work, and no record tells whether a task started that. */
  untraced: boolean;
  /** Only when the run is the current attempt of one task and nothing else has joined it. */
  current?: TaskRef;
};

type Step = { tasks?: readonly string[]; untraced?: boolean };
type Proposer = Pick<Origin, "attended" | "task">;
export type Proposers = readonly { id: string; origin?: Proposer }[];

/** The part of the actions plugin's record that says where a proposal came from. It is only read here. */
const Proposals = defineDoc<{ actions: { id: string; origin?: Proposer }[] }>({
  kind: "zorro.actions",
  version: 1,
  scope: "session",
  initial: () => ({ actions: [] }),
  checkpointWhen: () => true,
});

export const proposers = async (zorro: Zorro): Promise<Proposers> =>
  (await zorro.harness.snapshot(Proposals, zorro.ctx))?.actions ?? [];

/** Messages with which a plugin reports work that some earlier run asked for. */
const REPORTS = ["computer", "render"];

export function versionOf(job: Readonly<Pick<Job, "id" | "title" | "task" | "cron" | "nextAt">>): string {
  const { id, title, task, cron, nextAt } = job;
  // A repeating task moves its next time by itself. For a single one the time is part of what the owner saw.
  const when = cron === undefined ? { at: nextAt } : { cron };
  return createHash("sha256")
    .update(JSON.stringify([id, title, task, when]))
    .digest("hex");
}

const jobIn = (jobs: Readonly<Jobs>, id: string) => (Object.hasOwn(jobs, id) ? jobs[id] : undefined);

export async function traceOf(
  tx: Tx,
  taskId: TaskId,
  main: ConversationId,
  proposed: Proposers,
): Promise<Trace> {
  const { attended, source, conversation } = await originOf(tx, taskId, main, () => undefined);
  // Without the owner's own message in one of their chats behind it, a call counts as background work.
  const principal: Principal = attended ? "owner" : "background";
  const trace: Trace = { principal, source, tasks: [], untraced: false };
  if (conversation === undefined) return trace;
  trace.conversation = conversation;
  const { run } = await tx.doc(LiveDoc, conversation as ConversationId);
  if (!run) {
    trace.direct = true;
    return trace;
  }

  const { jobs } = await tx.doc(Schedule);
  const messageIn = async (id: EntryId | undefined) => {
    const entry = id === undefined ? undefined : await tx.entry(id);
    return (entry?.kind === "zorro.message" ? entry.data : undefined) as
      | { source?: unknown; job?: unknown; action?: unknown; tasks?: unknown; untraced?: unknown }
      | undefined;
  };
  /** The scheduler writes the task's id into its message, which outlives the attempt and the task. */
  const fromMessage = async (id: EntryId | undefined): Promise<Step> => {
    const data = await messageIn(id);
    if (data?.source === "schedule")
      return typeof data.job === "string" ? { tasks: [data.job] } : { untraced: true };
    // The report of a request says itself what the request was traced to, as old requests are dropped.
    if (data?.source === "connections" || data?.source === "workspace") {
      const { tasks, untraced } = data;
      return Array.isArray(tasks) && tasks.every((task) => typeof task === "string")
        ? { tasks: [...tasks], untraced: untraced !== false }
        : { untraced: true };
    }
    if (data?.source === "actions") {
      const origin = proposed.find((action) => action.id === data.action)?.origin;
      if (origin?.attended) return {};
      const request = /^request:(\d+)$/.exec(origin?.task ?? "")?.[1];
      return request === undefined ? { untraced: true } : follow(Number(request) as SubmissionId);
    }
    return REPORTS.includes(String(data?.source)) ? { untraced: true } : {};
  };
  const follow = async (id: SubmissionId, first?: EntryId): Promise<Step> => {
    const job = Object.values(jobs).find(({ sent }) => sent?.id === id);
    if (job) return { tasks: [job.id] };
    const submission = await tx.submission(id);
    if (submission?.type === "input") return fromMessage(submission.entry);
    // Only the scheduler continues a run. The run still begins with the message it continues.
    const step = await fromMessage(first);
    return step.tasks?.length ? step : { untraced: true };
  };

  const inputs = [...run.inputs];
  // A run that has answered no longer says what it answered.
  if (!inputs.length) trace.untraced = true;
  const found = new Set<string>();
  for (const id of inputs) {
    const step = await follow(id, run.first);
    if (step.untraced) trace.untraced = true;
    for (const task of step.tasks ?? []) found.add(task);
  }
  trace.tasks = [...found].map((id) => ({ id, title: jobIn(jobs, id)?.title ?? id }));

  const only = Object.values(jobs).find(({ sent }) => sent?.id === inputs[0]);
  if (inputs.length === 1 && only?.sent?.run !== undefined)
    trace.current = {
      id: only.id,
      title: only.title,
      version: versionOf(only),
      run: only.sent.run,
      repeats: only.cron !== undefined,
    };
  return trace;
}
