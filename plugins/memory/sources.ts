/** Where in the chats a fact comes from, worked out from the id of the document it was learned from. */
import type { EntryId } from "@earendil-works/pi-durable";
import type { Zorro } from "../../src/plugin.ts";
import { Marks, Threads } from "../chat/threads.ts";
import { ownerMessage } from "./learn.ts";
import type { ChatOrigin } from "./types.ts";

/** A document from a chat is named after the first message in it. Entry ids are unique across all chats. */
const CHAT_DOCUMENT = /^chat-(\d{1,15})$/;

/**
 * The origins of those documents that still lead to a message of the owner's. A document can hold several messages,
 * and its id only names the first, so the label never claims more than that.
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
    const name = chat === main.id ? "the main chat" : thread?.title ? `“${thread.title}”` : "an unnamed chat";
    const deleted = (await harness.snapshot(Marks, conversationId, ctx))?.deleted[message] === true;
    const place = `/#thread/${chat === main.id ? "main" : chat}`;
    origins.set(documentId, {
      label: `From one or more messages in ${name}${deleted ? ", the first of which you deleted" : ""}`,
      href: deleted ? place : `${place}/message/${message}`,
    });
  }
  return origins;
}
