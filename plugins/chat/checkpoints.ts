/**
 * Summaries of a chat, and other entries, that are not in its context yet: how to change the context without one
 * bringing back what was taken out.
 */
import {
  CompactionEntry,
  type ConversationId,
  InboxDoc,
  LiveDoc,
  type SubmissionId,
  type TaskId,
  type Tx,
} from "@earendil-works/pi-durable";
import type { Zorro } from "../../src/plugin.ts";

/** A summary being made, or an entry that waits in Pi's inbox. Stopping Zorro leaves the latter there. */
export type Pending = { kind: "task"; id: TaskId } | { kind: "write"; id: SubmissionId };

/**
 * Every summary that is still to come, as it was made from the context as it is now, and the waiting entries that
 * `carries` picks. Reads documents only.
 */
export async function pendingIn(
  tx: Tx,
  conversationId: ConversationId,
  carries: (kind: unknown, data: unknown) => boolean,
): Promise<Pending[]> {
  const pending: Pending[] = [];
  for (const { taskId } of (await tx.doc(LiveDoc, conversationId)).compactions ?? [])
    pending.push({ kind: "task", id: Number(taskId) as TaskId });
  for (const item of (await tx.doc(InboxDoc, conversationId)).items)
    if (
      item.mode === "write" &&
      (item.entry.kind === CompactionEntry.kind || carries(item.entry.kind, item.entry.data))
    )
      pending.push({ kind: "write", id: Number(item.id) as SubmissionId });
  return pending;
}

/**
 * Commits `attempt`, which has to write nothing and return what is pending while there is any. That is dropped, and
 * `attempt` runs again: a summary can still land, or be queued, before it is stopped. Nothing else that waits is
 * touched. False when something is still there after it was dropped.
 *
 * A crash at any point leaves either the old context, or the new one with nothing pending from the old.
 */
export async function commitWithoutPending(
  { harness, ctx }: Pick<Zorro, "harness" | "ctx">,
  attempt: (tx: Tx) => Promise<Pending[]>,
): Promise<boolean> {
  const dropped = new Set<string>();
  for (;;) {
    const pending = await harness.commit(attempt, ctx);
    if (!pending.length) return true;
    for (const item of pending) {
      const key = `${item.kind}:${item.id}`;
      if (dropped.has(key)) return false;
      dropped.add(key);
      if (item.kind === "task") {
        await harness.abortTask(item.id, ctx);
        await harness.waitForTask(item.id, ctx);
      } else {
        // Too late when it was put in meanwhile: then `attempt` finds it in the context.
        await (await harness.submission(item.id, ctx))?.abort(ctx);
      }
    }
  }
}
