/** Where in the chats a fact comes from: for the owner, who sees all of it, and for Zorro, who may not. */
import type { Conversation, ConversationId, EntryId } from "@earendil-works/pi-durable";
import type { Zorro } from "../../src/plugin.ts";
import { Marks, Threads } from "../chat/threads.ts";
import type { Memory } from "./claims.ts";
import { ownerMessage, removedFrom } from "./learn.ts";
import type { ChatOrigin } from "./types.ts";

declare module "../../src/plugin.ts" {
  interface Services {
    /** The name of a chat as Zorro may know it: empty without one, or when it comes from a message that is gone. */
    chatTitleForAgent(conversation: Pick<Conversation, "id">): Promise<string>;
  }
}

/** A document from a chat is named after the first message in it. Entry ids are unique across all chats. */
const CHAT_DOCUMENT = /^chat-(\d{1,15})$/;
const ENTRY = /^\d{1,15}$/;

const placeOf = (chat: number, main: number) => `/#thread/${chat === main ? "main" : chat}`;
const called = (title: string | undefined) => (title ? `“${title}”` : "an unnamed chat");

/**
 * What Zorro may know of the source of a fact. It goes by the messages the fact rests on, not by the document, which
 * only names the first of its batch. Without a chat behind the fact there is no origin. `quotable` is false once any of
 * the messages is gone for Zorro: deleted, hidden, or in a deleted chat. Which of them the quote is from is not stored.
 */
export async function sourceForZorro(
  zorro: Zorro,
  { document_id, evidence }: Pick<Memory, "document_id" | "evidence">,
): Promise<{ origin?: ChatOrigin; quotable: boolean }> {
  const { harness, main, ctx, services } = zorro;
  const first = CHAT_DOCUMENT.exec(document_id)?.[1];
  const cited = evidence.filter((id) => ENTRY.test(id));
  const ids = new Set(cited.length ? cited : first === undefined ? [] : [first]);
  if (!ids.size) return { quotable: true };

  const entries = await harness.commit(async (tx) => {
    const found: { chat: ConversationId; message: number; owners: boolean }[] = [];
    for (const id of ids) {
      const entry = await tx.entry(Number(id) as EntryId);
      if (entry)
        found.push({
          chat: entry.conversationId,
          message: entry.id,
          owners: ownerMessage(entry) !== undefined,
        });
    }
    return found;
  }, ctx);
  const threads = (await harness.snapshot(Threads, ctx))?.threads ?? {};
  const removed = new Map<ConversationId, Set<number>>();
  for (const { chat } of entries)
    if (!removed.has(chat) && (chat === main.id || threads[chat]?.deleted === false))
      removed.set(chat, await removedFrom(zorro, chat));
  const visible = entries.filter(({ chat, message }) => removed.get(chat)?.has(message) === false);

  const quotable = visible.length === ids.size;
  // Without the chat plugin there is no page to open a message on.
  if (!services.threads) return { quotable };
  const source = visible.find(({ owners }) => owners);
  if (!source) return { origin: { label: "From messages that you can no longer see" }, quotable };
  // Without the service the name is left out: the stored one can come from a message that is gone.
  const name =
    source.chat === main.id
      ? "the main chat"
      : called(await services.chatTitleForAgent?.({ id: source.chat }));
  return {
    origin: {
      label: `From one or more messages in ${name}`,
      href: `${placeOf(source.chat, main.id)}/message/${source.message}`,
    },
    quotable,
  };
}

/**
 * For the owner's pages only, as titles and links here can come from messages that are hidden from Zorro. The origins of
 * those documents that still lead to a message of the owner's. A document can hold several messages, and its id only
 * names the first, so the label never claims more than that.
 */
export async function chatOrigins(
  zorro: Zorro,
  documentIds: readonly string[],
): Promise<Map<string, ChatOrigin>> {
  const { harness, main, ctx, services } = zorro;
  const origins = new Map<string, ChatOrigin>();
  // Without the chat plugin there is no page to open a message on.
  if (!services.threads) return origins;
  const starts = await harness.commit(async (tx) => {
    const found: { documentId: string; chat: number; message: number }[] = [];
    for (const documentId of new Set(documentIds)) {
      const id = CHAT_DOCUMENT.exec(documentId)?.[1];
      const entry = id === undefined ? undefined : await tx.entry(Number(id) as EntryId);
      if (entry && ownerMessage(entry))
        found.push({ documentId, chat: entry.conversationId, message: entry.id });
    }
    return found;
  }, ctx);
  if (!starts.length) return origins;

  const threads = (await harness.snapshot(Threads, ctx))?.threads ?? {};
  const live = new Map((await services.threads()).map(({ id }) => [Number(id), id]));
  for (const { documentId, chat, message } of starts) {
    const thread = threads[chat];
    // Other conversations, such as those of background work, are not the owner's to open.
    if (chat !== main.id && !thread) continue;
    const conversationId = live.get(chat);
    if (conversationId === undefined) {
      origins.set(documentId, { label: "From one or more messages in a chat you deleted" });
      continue;
    }
    const name = chat === main.id ? "the main chat" : called(thread?.title);
    const deleted = (await harness.snapshot(Marks, conversationId, ctx))?.deleted[message] === true;
    const place = placeOf(chat, main.id);
    origins.set(documentId, {
      label: `From one or more messages in ${name}${deleted ? ", the first of which you deleted" : ""}`,
      href: deleted ? place : `${place}/message/${message}`,
    });
  }
  return origins;
}
