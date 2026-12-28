import type { Context } from "@earendil-works/chord/context";
import {
  CompactionEntry,
  type Conversation,
  type Cursor,
  type EntryId,
  type EntryRecord,
  ResetEntry,
} from "@earendil-works/pi-durable";

export interface ChatMessage {
  id: string;
  role: "owner" | "zorro";
  text: string;
  at?: number;
  /** Media ids. */
  attachments?: string[];
  replyTo?: { id: string; role: "owner" | "zorro"; text: string };
}

/** A line between messages, for what changed in the context Zorro works from. */
export interface ChatNote {
  id: string;
  role: "note";
  text: string;
  at?: number;
}
export type ChatItem = ChatMessage | ChatNote;

/** Records messages taken out of Zorro's context, or put back. `data` is a `ContextChange`; its edits change the context. */
export const CONTEXT_CHANGE = "zorro.context";
export type ContextChange = { action: "delete" | "hide" | "show"; targets: number[] };

type MessageData = {
  text: string;
  source?: string;
  at?: number;
  attachments?: string[];
  replyTo?: ChatMessage["replyTo"];
};

/** The entry as a chat bubble; undefined for what the owner need not see. */
export function toMessage(entry: EntryRecord): ChatMessage | undefined {
  const data = entry.data as MessageData | undefined;
  const id = String(entry.id);
  if (entry.kind === "zorro.nudge" || entry.kind === "zorro.message") {
    if (typeof data?.text !== "string") return;
    const nudge = entry.kind === "zorro.nudge";
    if (!nudge && data.source !== "owner") return;
    return {
      id,
      role: nudge ? "zorro" : "owner",
      text: data.text,
      at: data.at,
      ...(data.attachments?.length ? { attachments: data.attachments } : {}),
      ...(data.replyTo ? { replyTo: data.replyTo } : {}),
    };
  }
  const message = entry.model?.[0];
  if (message?.role !== "assistant") return undefined;
  const text = message.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("")
    .trim();
  return text ? { id, role: "zorro", text, at: message.timestamp } : undefined;
}

/** A message, or a note where the context was reset or summarised. */
export function toItem(entry: EntryRecord): ChatItem | undefined {
  const id = String(entry.id);
  const at = entry.model?.[0]?.timestamp;
  if (ResetEntry.is(entry))
    return { id, role: "note", text: "Fresh context. Zorro no longer sees what is above.", at };
  if (CompactionEntry.is(entry))
    return {
      id,
      role: "note",
      text: "Zorro now has a summary of the messages above. You keep them all.",
      at,
    };
  return toMessage(entry);
}

export interface HistoryRange {
  /** Only entries older, or newer, than this id. */
  before?: number;
  after?: number;
  /** Which end of the range to take from. Results are in chat order either way. */
  from?: "newest" | "oldest";
  /** Entries to leave out. Default: those deleted or hidden, as far as the scanned range itself records it. */
  skip?: (id: number) => boolean;
}

export async function scanHistory<T>(
  chat: Conversation,
  ctx: Context,
  count: number,
  convert: (entry: EntryRecord) => T | undefined,
  { before, after, from = "newest", skip }: HistoryRange = {},
): Promise<T[]> {
  const found: T[] = [];
  if (count < 1 || (before !== undefined && before <= 1)) return found;
  const query = {
    order: from === "newest" ? ("descending" as const) : ("ascending" as const),
    minEntryId: after === undefined ? undefined : ((after + 1) as EntryId),
    maxEntryId: before === undefined ? undefined : ((before - 1) as EntryId),
  };
  // A change always comes after the messages it is about, so a scan from the newest entry meets it first. The newest
  // one counts, except that nothing brings a deleted message back: older records of `show` can list one.
  const removed = new Map<number, boolean>();
  const left = skip ?? ((id: number) => removed.get(id) === true);
  let cursor: Cursor | undefined;
  do {
    const page = await chat.entries(query, Math.min(200, Math.max(50, count * 4)), cursor, ctx);
    for (const entry of page.items) {
      if (entry.kind === CONTEXT_CHANGE) {
        const { action, targets } = entry.data as ContextChange;
        for (const id of targets)
          if (action === "delete" || !removed.has(id)) removed.set(id, action !== "show");
        continue;
      }
      if (left(entry.id)) continue;
      const item = convert(entry);
      if (item !== undefined) found.push(item);
      if (found.length === count) break;
    }
    cursor = found.length === count ? undefined : page.next;
  } while (cursor);
  return from === "newest" ? found.reverse() : found;
}

/** The newest messages, without those the owner deleted or hid from Zorro. */
export function history(chat: Conversation, ctx: Context, count: number): Promise<ChatMessage[]> {
  return scanHistory(chat, ctx, count, toMessage);
}
