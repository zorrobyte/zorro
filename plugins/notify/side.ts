/**
 * Replies in the owner's side chats, for the same alert as those in the main chat.
 *
 * It follows the stored commits, so it only ever sees what is written while it is attached: old messages are never
 * read, and there is no position to keep. A conversation counts only when the chat plugin lists it as a thread the
 * owner has not deleted. All others are background work.
 */
import type { EntryRecord } from "@earendil-works/pi-durable";
import type { Zorro } from "../../src/plugin.ts";
import { Threads } from "../chat/threads.ts";

/** Calls `alert` after each commit with something `wanted` in a side chat. Returns how to stop. */
export function watchSideChats(
  zorro: Zorro,
  wanted: (entry: EntryRecord) => boolean,
  alert: () => Promise<void>,
): () => Promise<void> {
  const { harness, main, ctx } = zorro;

  const check = async (ids: ReadonlySet<number>) => {
    const threads = (await harness.snapshot(Threads, ctx))?.threads ?? {};
    if ([...ids].some((id) => threads[id]?.deleted === false)) await alert();
  };

  let work: Promise<void> = Promise.resolve();
  const observation = harness.observeCommits({
    // It may not use the harness itself, so the check runs after it.
    advance({ changes }) {
      const ids = new Set<number>();
      for (const change of changes) {
        if (change.type !== "entry" || change.value.conversationId === main.id) continue;
        if (wanted(change.value)) ids.add(change.value.conversationId);
      }
      if (!ids.size) return;
      work = work
        .then(() => check(ids))
        .catch(() => zorro.log("notify", "could not look at a side chat; skipped a notification"));
    },
    end() {},
  });

  return () => {
    observation.detach();
    return work;
  };
}
