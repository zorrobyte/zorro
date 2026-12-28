/**
 * Deleting a goal for good, with its subgoals. The owner first sees what goes and what stays, and then confirms exactly
 * that: the token of a plan no longer fits once anything in it has changed.
 */
import { createHash } from "node:crypto";
import type { Tx } from "@earendil-works/pi-durable";
import type { ExecutionJobs } from "./execution.ts";
import {
  type Failure,
  fail,
  type Goal,
  goalById,
  type Link,
  type LinkKind,
  missing,
  removeGoals,
  viewGoals,
} from "./model.ts";

export type GoalJob = {
  id: string;
  title: string;
  /** Why it cannot be deleted at the moment. */
  busy?: string;
  /** What the owner should know before deleting it. */
  note?: string;
  /** Differs once the task has changed in a way that matters, so that the owner looks again. */
  version?: string;
};

/** What the plugin that keeps the tasks offers, so that a goal and its own tasks go in one commit or not at all. */
export type GoalJobs = {
  execution?: ExecutionJobs;
  /** Those of these tasks that exist. Must not write. */
  find(tx: Tx, ids: readonly string[]): Promise<GoalJob[]>;
  /**
   * Deletes these tasks for the owner. It gets all of them at once, because a commit cannot read a table after it wrote
   * to one. Throwing undoes the whole deletion.
   */
  remove(tx: Tx, ids: readonly string[]): Promise<void>;
};

declare module "../../src/plugin.ts" {
  interface Services {
    goalJobs: GoalJobs;
  }
}

type Item = { id: string; title: string };
export type Plan = {
  /** The goal itself, then its subgoals. */
  goals: Item[];
  /** Tasks that belong to these goals and are deleted with them. */
  jobs: Item[];
  /** Everything else that is linked. Only the links go. */
  kept: { kind: LinkKind; ref: string; title: string }[];
  /** Tasks that belonged to these goals and no longer exist. */
  gone: Item[];
  /** Tasks that belong to these goals but cannot be deleted from here. As long as there are any, nothing is. */
  blocked: Item[];
  token: string;
};

/** The page shows only titles, so what the owner should know about a task goes there. */
const item = ({ id, title }: Item, remark?: string): Item => ({
  id,
  title: remark ? `${title} (${remark})` : title,
});

const linkKey = (link: Pick<Link, "kind" | "ref">) => `${link.kind}:${link.ref}`;

/** The plan holds copies, since nothing read in a commit may be used after it. */
export async function planDeletion(
  tx: Tx,
  goals: Record<string, Goal>,
  id: string,
  service: GoalJobs | undefined,
): Promise<Plan | Failure> {
  const views = viewGoals(goals);
  const main = views.find((goal) => goal.id === id);
  if (!main) return missing;
  const doomed = [main, ...views.filter((goal) => goal.parent === id)];
  const ids = new Set(doomed.map((goal) => goal.id));
  const usedElsewhere = new Set(
    views.filter((goal) => !ids.has(goal.id)).flatMap((goal) => goal.links.map(linkKey)),
  );
  const links = new Map<string, Link>();
  for (const link of doomed.flatMap((goal) => goal.links)) {
    const key = linkKey(link);
    if (link.owned || !links.has(key)) links.set(key, link);
  }
  const isOwn = (link: Link) =>
    link.kind === "task" && link.owned === true && !usedElsewhere.has(linkKey(link));
  const own = [...links.values()].filter(isOwn).map(({ ref, title }) => ({ id: ref, title }));
  const found =
    service && own.length
      ? await service.find(
          tx,
          own.map((job) => job.id),
        )
      : [];
  const jobs = found.filter((job) => !job.busy).map((job) => item(job, job.note));
  const busy = found.filter((job) => job.busy).map((job) => item(job, job.busy));
  const existing = new Set(found.map((job) => job.id));

  const plan = {
    goals: doomed.map((goal) => ({ id: goal.id, title: goal.title })),
    jobs,
    kept: [...links.values()]
      .filter((link) => !isOwn(link))
      .map(({ kind, ref, title }) => ({ kind, ref, title })),
    gone: service ? own.filter((job) => !existing.has(job.id)) : [],
    blocked: service ? busy : own,
  };
  const seen = JSON.stringify([
    plan,
    doomed.map((goal) => goal.updatedAt ?? null),
    found.map((job) => job.version ?? null),
  ]);
  return { ...plan, token: createHash("sha256").update(seen).digest("hex").slice(0, 24) };
}

/** Deletes what the owner confirmed, within the commit of `tx`. */
export async function deleteGoal(
  tx: Tx,
  goals: Record<string, Goal>,
  id: string,
  token: string,
  service: GoalJobs | undefined,
): Promise<Plan | Failure> {
  const plan = await planDeletion(tx, goals, id, service);
  if ("error" in plan) return plan;
  if (plan.blocked.length) {
    const execution = plan.goals.some(({ id }) => {
      const job = goalById(goals, id)?.execution?.id;
      return job && plan.blocked.some((item) => item.id === job);
    });
    if (execution)
      return fail(
        service
          ? "Stop the running tasks or let them finish before deleting the goal."
          : "Turn on the schedule plugin to delete the goal with its execution task.",
        409,
      );
    return fail(
      service
        ? `Let its own tasks finish, or stop or unlink them first: ${plan.blocked.map(({ title }) => title).join("; ")}.`
        : "Its own tasks cannot be deleted from here now. Unlink them first; they are kept then.",
      409,
    );
  }
  if (plan.token !== token) return fail("Something changed meanwhile. Look again at what is deleted.", 409);
  if (plan.jobs.length)
    await service!.remove(
      tx,
      plan.jobs.map((job) => job.id),
    );
  removeGoals(goals, new Set(plan.goals.map((goal) => goal.id)));
  return plan;
}
