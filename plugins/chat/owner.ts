/**
 * Which conversations are the owner's chats: the main one, and the side chats they have not deleted. An archived one
 * still is. Work of a specialist or in the background never is, as only the chat plugin lists side chats.
 *
 * To deliver something later: find the chat with `ownerChat` first, then pick it again with `deliveryChat` in the commit
 * that admits the message, as it may be deleted in between. Request ids count per conversation, so a commit that can be
 * repeated also has to record there that it delivered. Give a finished report `onAbort: "keep"`, or Stop drops it while
 * it waits.
 */
import type { Conversation, ConversationId, Tx } from "@earendil-works/pi-durable";
import type { Zorro } from "../../src/plugin.ts";
import { Threads } from "./threads.ts";

/** The owner's chat with this id. Not for use in a transaction. Without the chat plugin there is only the main one. */
export async function ownerChat(zorro: Zorro, id: number | undefined): Promise<Conversation | undefined> {
  const { harness, main, services, ctx } = zorro;
  if (id === main.id) return main;
  if (id === undefined || !services.threads) return undefined;
  const thread = (await harness.snapshot(Threads, ctx))?.threads[id];
  return thread && !thread.deleted ? harness.conversation(id as ConversationId, ctx) : undefined;
}

/**
 * Whether this is the main chat or a side chat that is not deleted, as of this transaction. It goes by the stored list
 * alone, so only ask about a side chat while the chat plugin is on: Pi would store an empty list where there is none.
 */
export async function hasChat(tx: Tx, mainId: number, id: number | undefined): Promise<boolean> {
  if (id === mainId) return true;
  if (id === undefined) return false;
  return (await tx.doc(Threads)).threads[id]?.deleted === false;
}

/** Where to deliver in this transaction: the chat found before it, or the main one if that is gone. */
export async function deliveryChat(
  { main, services }: Zorro,
  tx: Tx,
  target: Conversation | undefined,
): Promise<Conversation> {
  return target && services.threads && (await hasChat(tx, main.id, target.id)) ? target : main;
}
