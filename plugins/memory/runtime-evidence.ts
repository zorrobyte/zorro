/** What may count as evidence: messages in bounded portions, and only those the owner still lets memory learn from. */
import type { ConversationId, EntryId } from "@earendil-works/pi-durable";
import type { Zorro } from "../../src/plugin.ts";
import { createProgress } from "./capture-state.ts";
import type { Evidence } from "./claims.ts";
import { removedFrom } from "./learn.ts";

/** Characters of chat in one request to the model. */
export const WINDOW = 16_000;

/** Splits evidence into portions for one request each. A reply stays with the question before it. */
export function windows(evidence: readonly Evidence[]): Evidence[][] {
  const portions: Evidence[][] = [];
  let size = 0;
  for (const [i, item] of evidence.entries()) {
    const text = item.text.slice(0, WINDOW);
    const full = size + text.length > WINDOW && evidence[i - 1]?.speaker !== "assistant";
    if (!portions.length || full) {
      portions.push([]);
      size = 0;
    }
    portions.at(-1)!.push({ ...item, text });
    size += text.length;
  }
  return portions;
}

/**
 * The ids of the evidence that may still be learned from. The model takes its time, and since the evidence was read the
 * owner may have deleted or hidden a message, deleted its chat, or paused learning there or everywhere. An id that is
 * not a chat entry's cannot be checked, and passes.
 */
export async function stillThere(zorro: Zorro, evidence: readonly Evidence[]): Promise<Set<string>> {
  const { harness, ctx } = zorro;
  const ids = [...new Set(evidence.map(({ id }) => id))];
  const entries = ids.filter((id) => /^\d{1,15}$/.test(id));
  const there = new Set(ids.filter((id) => !entries.includes(id)));
  if (!entries.length) return there;
  const progress = createProgress(zorro, Date.now);
  const chats = new Map((await progress.chats()).map(({ id }) => [Number(id), id]));
  const found = await harness.commit(async (tx) => {
    const places: { id: string; chat: number }[] = [];
    for (const id of entries) {
      const entry = await tx.entry(Number(id) as EntryId);
      if (entry) places.push({ id, chat: Number(entry.conversationId) });
    }
    return places;
  }, ctx);
  const removed = new Map<number, Set<number>>();
  const present: { id: string; conversation: ConversationId }[] = [];
  for (const { id, chat } of found) {
    const conversation = chats.get(chat);
    if (conversation === undefined) continue;
    if (!removed.has(chat)) removed.set(chat, await removedFrom(zorro, conversation));
    if (!removed.get(chat)!.has(Number(id))) present.push({ id, conversation });
  }

  // Read last, so that a pause during the checks above counts too.
  const state = await progress.read();
  if (state.allPaused) return there;
  const owners = new Set(evidence.filter(({ speaker }) => speaker === "owner").map(({ id }) => id));
  for (const { id, conversation } of present) {
    const { paused, upTo = 0 } = progress.find(state, conversation);
    // A batch under way lies after `upTo`, which only resuming moves past it. Zorro's question before a reply can be
    // from an earlier batch, so its place says nothing. It is no evidence without the reply.
    const skipped = owners.has(id) && Number(id) <= upTo;
    if (!paused && !skipped) there.add(id);
  }
  return there;
}
