/**
 * The side chat the owner chose for a Space. Only its id is kept, and what it stands for is looked up on every call, as
 * the chat can be renamed, archived or deleted at any time. No tool and no other route tells of it.
 *
 * All of this needs the chat plugin. Without it nothing is read or changed, and the choice is there again once it is back.
 */
import type { Tx } from "@earendil-works/pi-durable";
import type { Zorro } from "../../src/plugin.ts";
import { Threads } from "../chat/threads.ts";
import { Chats, type Failure, fail, Index, live, missing } from "./store.ts";

export type ChatView = {
  /** Whether there are side chats at all. */
  available: boolean;
  chat?: { id: string; title: string; archived: boolean };
  /** Instead of `chat`, once the chosen one was deleted. */
  ended?: true;
};
/** Null stands for no chat. `base` is the chat the owner saw when choosing, `archived` that an archived one is meant. */
export type Choice = { chat: string | null; base: string | null; archived: boolean };

export const chatsOff = fail("Side chats are switched off.", 409);
const conflict = fail("The side chat of this Space was changed somewhere else in the meantime.", 409);

type Thread = Readonly<{ title: string; archived: boolean; deleted: boolean; channel?: unknown }>;
const ID = /^[1-9]\d{0,14}$/;
/** An ordinary side chat. The list has neither the main chat nor background work, and a channel's chat is refused. */
function sideChat(threads: Readonly<Record<string, Thread>>, id: string): Thread | undefined {
  const thread = ID.test(id) && Object.hasOwn(threads, id) ? threads[id] : undefined;
  return thread && !thread.deleted && !thread.channel ? thread : undefined;
}

export function parseChoice({ chat, base, archived }: Record<string, unknown>): Choice | Failure {
  const isId = (value: unknown) => value === null || typeof value === "string";
  if (!isId(chat) || !isId(base)) return fail("Name the chat and the one it replaces, or null for none.");
  return { chat: chat as string | null, base: base as string | null, archived: archived === true };
}

export async function chatOf({ harness, services, ctx }: Zorro, id: string): Promise<ChatView | Failure> {
  if (!live((await harness.snapshot(Index, ctx))?.items ?? {}, id)) return missing;
  if (!services.threads) return { available: false };
  const chosen = (await harness.snapshot(Chats, ctx))?.chats[id];
  if (chosen === undefined) return { available: true };
  const thread = sideChat((await harness.snapshot(Threads, ctx))?.threads ?? {}, chosen);
  if (!thread) return { available: true, ended: true };
  const { title, archived } = thread;
  return { available: true, chat: { id: chosen, title: title || "Side chat", archived } };
}

/**
 * Chooses, switches or unlinks, or says why not. Everything is checked in the commit that stores it. Repeating a choice
 * that is in effect is no conflict. Only call it while the chat plugin is on: Pi would store an empty list of chats.
 */
export async function chooseChat(
  tx: Tx,
  id: string,
  { chat, base, archived }: Choice,
): Promise<Failure | undefined> {
  if (!live((await tx.doc(Index)).items, id)) return missing;
  const { chats } = await tx.doc(Chats);
  const { threads } = await tx.doc(Threads);
  const stored = chats[id];
  // One that was deleted counts as none, whether or not the owner has seen that yet.
  const now = stored !== undefined && sideChat(threads, stored) ? stored : null;
  if (now !== chat) {
    if (base !== now && base !== stored) return conflict;
    if (chat !== null) {
      const thread = sideChat(threads, chat);
      if (!thread) return fail("That is not a side chat you can use here. Choose another one.", 404);
      if (thread.archived && !archived) return fail("That chat is archived. Choose it from the list.", 409);
      chats[id] = chat;
    }
  }
  if (chat === null) delete chats[id];
  return undefined;
}
