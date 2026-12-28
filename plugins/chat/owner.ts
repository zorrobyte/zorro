/**
 * Which conversations are the owner's chats: the main one, and the side chats they have not deleted. An archived one
 * still is. Work of a specialist or in the background never is, as only the chat plugin lists side chats.
 *
 * The chat of a channel, such as Telegram, is the owner's to read, so `ownerChat` and `hasChat` know it. But an answer in
 * it is sent out, and only a message that came in through the channel may cause one. So `deliveryChat` never gives it:
 * what was made elsewhere, or was asked for there and is ready later, goes to the main chat. Never admit anything to what
 * `ownerChat` found without asking `deliveryChat`.
 *
 * To deliver something later: find the chat with `ownerChat` first, then pick it again with `deliveryChat` in the commit
 * that admits the message, as it may be deleted in between. Request ids count per conversation, so a commit that can be
 * repeated also has to record there that it delivered. Give a finished report `onAbort: "keep"`, or Stop drops it while
 * it waits.
 */
import type { Conversation, ConversationId, Tx } from "@earendil-works/pi-durable";
import type { Zorro } from "../../src/plugin.ts";
import { Threads } from "./threads.ts";

/**
 * The owner's chat with this id, also that of a channel. Not for use in a transaction. Without the chat plugin there is
 * only the main one.
 */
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

/** Where to deliver in this transaction: the chat found before it, or the main one if that is gone or a channel's. */
export async function deliveryChat(
  { main, services }: Zorro,
  tx: Tx,
  target: Conversation | undefined,
): Promise<Conversation> {
  if (!target || target.id === main.id || !services.threads) return main;
  const thread = (await tx.doc(Threads)).threads[target.id];
  return thread?.deleted === false && !thread.channel ? target : main;
}
