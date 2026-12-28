import type { Context } from "@earendil-works/chord/context";
import type { Conversation, EntryRecord } from "@earendil-works/pi-durable";

export interface ChatMessage {
  id: string;
  role: "owner" | "zorro";
  text: string;
  at?: number;
}

/** The entry as a chat bubble; undefined for what the owner need not see. */
export function toMessage(entry: EntryRecord): ChatMessage | undefined {
  const data = entry.data as { text: string; source?: string; at?: number } | undefined;
  const id = String(entry.id);
  if (entry.kind === "zorro.nudge") return { id, role: "zorro", text: data!.text, at: data!.at };
  if (entry.kind === "zorro.message")
    return data!.source === "owner" ? { id, role: "owner", text: data!.text, at: data!.at } : undefined;
  const message = entry.model?.[0];
  if (message?.role !== "assistant") return undefined;
  const text = message.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("")
    .trim();
  return text ? { id, role: "zorro", text, at: message.timestamp } : undefined;
}

export async function history(chat: Conversation, ctx: Context, count: number): Promise<ChatMessage[]> {
  const page = await chat.entries({}, count * 4, undefined, ctx);
  return page.items
    .flatMap((entry) => toMessage(entry) ?? [])
    .slice(0, count)
    .reverse();
}
