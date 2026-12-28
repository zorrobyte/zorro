/** The owner's permission to do recurring work on a goal. The scheduler owns the task and its outcomes. */
import type { Tx } from "@earendil-works/pi-durable";
import type { Zorro } from "../../src/plugin.ts";
import type { Run } from "../schedule/state.ts";
import {
  type Failure,
  fail,
  type Goal,
  Goals,
  goalById,
  linkGoal,
  type Moment,
  missing,
  type Origin,
  unlinkGoal,
} from "./model.ts";

export const DEFAULT_CRON = "0 9 * * 1";

export type ExecutionAction =
  { action: "save"; task: string; cron: string } | { action: "pause" | "resume" | "run" };

type ExecutionTask = {
  id: string;
  task: string;
  cron?: string;
  nextAt: number;
  paused?: true;
  held?: true;
  retryAt?: number;
  busy: boolean;
  waiting: boolean;
};

export type ExecutionJobs = {
  view(tx: Tx, goalId: string, id?: string): Promise<{ task?: ExecutionTask; runs: Run[] }>;
  create(
    tx: Tx,
    goalId: string,
    title: string,
    input: { task: string; cron: string },
    now: number,
  ): Promise<{ id: string; title: string } | Failure>;
  change(
    tx: Tx,
    goalId: string,
    id: string,
    action: ExecutionAction,
    now: number,
  ): Promise<{ ok: true } | Failure>;
  pause(tx: Tx, ids: readonly string[], now: number, by: Origin["by"]): Promise<void>;
};

declare module "../../src/plugin.ts" {
  interface Services {
    /** Checked in the same commit that starts a scheduled occurrence. */
    goalExecution: (tx: Tx, goalId: string, jobId: string) => Promise<string | undefined>;
  }
}

const UNAVAILABLE = "Goal execution needs the schedule plugin.";
const OWNER: Origin = { by: "owner" };
const inactive = (goals: Record<string, Goal>, goal: Goal) => {
  if (goal.status !== "active") return "Reopen this goal before allowing it to run.";
  if (goal.muted) return "Unmute this goal before allowing it to run.";
  if (goal.parent && goalById(goals, goal.parent)?.muted)
    return "Unmute the main goal before allowing this subgoal to run.";
};

export async function checkExecution(tx: Tx, goalId: string, jobId: string) {
  const { goals } = await tx.doc(Goals);
  const goal = goalById(goals, goalId);
  if (!goal || goal.execution?.id !== jobId) return "The goal no longer allows this task to run.";
  return (
    inactive(goals, goal) ?? (goal.execution.suspended ? "Resume execution from the goal first." : undefined)
  );
}

export async function executionRestriction(
  { services }: Zorro,
  tx: Tx,
  { goalId, id }: { goalId?: string; id: string },
) {
  if (goalId === undefined) return;
  if (!services.goalExecution) return "The goals plugin is unavailable.";
  return services.goalExecution(tx, goalId, id);
}

/** Suspend in the same commit as completing, archiving or muting, even if the scheduler is unavailable. */
export async function suspendExecutions(
  tx: Tx,
  goals: Record<string, Goal>,
  jobs: ExecutionJobs | undefined,
  origin: Origin,
  now: Moment,
  reconcile = false,
) {
  const ids: string[] = [];
  for (const goal of Object.values(goals)) {
    if (!goal.execution || (goal.execution.suspended ? !reconcile : !inactive(goals, goal))) continue;
    goal.execution.suspended = true;
    ids.push(goal.execution.id);
  }
  if (ids.length) await jobs?.pause(tx, ids, now.at, origin.by);
}

export async function viewExecution(zorro: Zorro, id: string) {
  return zorro.harness.commit(async (tx) => {
    const { goals } = await tx.doc(Goals);
    const goal = goalById(goals, id);
    if (!goal) return missing;
    const jobs = zorro.services?.goalJobs?.execution;
    return {
      available: Boolean(jobs),
      timezone: zorro.config.timezone,
      defaultCron: DEFAULT_CRON,
      blocked: inactive(goals, goal),
      suspended: goal.execution?.suspended === true,
      ...(await jobs?.view(tx, id, goal.execution?.id)),
    };
  }, zorro.ctx);
}

/** Roll back task creation if adding its owned link failed. */
class InvalidLink extends Error {
  readonly failure: Failure;
  constructor(failure: Failure) {
    super(failure.error);
    this.failure = failure;
  }
}

export async function changeExecution(zorro: Zorro, id: string, action: ExecutionAction, now: Moment) {
  const jobs = zorro.services?.goalJobs?.execution;
  if (!jobs) return fail(UNAVAILABLE, 409);
  try {
    return await zorro.harness.commit(async (tx) => {
      const { goals } = await tx.doc(Goals);
      const goal = goalById(goals, id);
      if (!goal) return missing;
      const blocked = inactive(goals, goal);
      if (blocked && action.action !== "pause") return fail(blocked, 409);
      if (action.action === "run" && goal.execution?.suspended)
        return fail("Resume execution from the goal first.", 409);

      const current = goal.execution;
      if (current) {
        const changed = await jobs.change(tx, id, current.id, action, now.at);
        if ("ok" in changed) {
          if (action.action === "resume") delete current.suspended;
          return changed;
        }
        if (changed.status !== 404 || action.action !== "save") return changed;
      }

      if (action.action !== "save") return fail("Set up goal execution first.", 409);
      const created = await jobs.create(
        tx,
        id,
        `Goal execution · ${goal.title}`.slice(0, 200).toWellFormed(),
        action,
        now.at,
      );
      if ("error" in created) return created;
      delete goal.execution;
      if (current) unlinkGoal(goals, id, { kind: "task", ref: current.id }, OWNER, now);
      const linked = linkGoal(
        goals,
        id,
        { kind: "task", ref: created.id, title: created.title, owned: true },
        OWNER,
        now,
      );
      if ("error" in linked) throw new InvalidLink(linked);
      goal.execution = { id: created.id };
      return { ok: true };
    }, zorro.ctx);
  } catch (error) {
    if (error instanceof InvalidLink) return error.failure;
    throw error;
  }
}
