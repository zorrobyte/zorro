/**
 * Reads the chat exports of other assistants, by the shape of their JSON. Pure, and it takes nothing for granted: an
 * entry that is not of a known shape is counted and left out, never guessed at.
 */
import { isObject } from "../memory/extract-check.ts";

export type Format = "ChatGPT" | "Claude" | "Gemini" | "Meta AI" | "Transcript";

export interface Message {
  speaker: "owner" | "assistant";
  text: string;
  /** In milliseconds. Absent when the export does not say. */
  at?: number;
}

export interface Chat {
  format: Format;
  title: string;
  messages: Message[];
}

export interface Chats {
  chats: Chat[];
  /** Entries of another shape. */
  unread: number;
}

export const MAX_TITLE = 120;
const DAY = 86_400_000;

type Entry = Record<string, unknown>;

/** A time that can be true. Anything else counts as not known. */
const moment = (at: number) => (at > 0 && at < Date.now() + DAY ? { at: Math.round(at) } : {});
const fromIso = (value: unknown) => moment(typeof value === "string" ? Date.parse(value) : Number.NaN);
const fromNumber = (value: unknown, unit: number) =>
  moment(typeof value === "number" ? value * unit : Number.NaN);

const titleOf = (value: unknown) =>
  typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, MAX_TITLE) : "";
const strings = (values: unknown) =>
  Array.isArray(values) ? values.filter((value) => typeof value === "string") : [];

/** ChatGPT keeps every version of a chat as a tree. Only the branch that was shown last is read. */
function chatGpt({ title, mapping, current_node }: Entry): Chat | undefined {
  if (!isObject(mapping)) return undefined;
  const nodeAt = (id: unknown) => {
    const node = typeof id === "string" && Object.hasOwn(mapping, id) ? mapping[id] : undefined;
    return isObject(node) ? node : undefined;
  };
  const branch = new Set<Entry>();
  for (let node = nodeAt(current_node); node && !branch.has(node); node = nodeAt(node.parent))
    branch.add(node);
  const nodes = branch.size ? [...branch].reverse() : Object.values(mapping).filter(isObject);

  const messages = nodes.flatMap(({ message }): Message[] => {
    if (!isObject(message) || !isObject(message.author) || !isObject(message.content)) return [];
    if (isObject(message.metadata) && message.metadata.is_visually_hidden_from_conversation === true)
      return [];
    const { role } = message.author;
    const { content_type, parts } = message.content;
    if (role !== "user" && role !== "assistant") return [];
    if (content_type !== "text" && content_type !== "multimodal_text") return [];
    const text = strings(parts).join("\n");
    return [{ speaker: role === "user" ? "owner" : role, text, ...fromNumber(message.create_time, 1000) }];
  });
  return { format: "ChatGPT", title: titleOf(title), messages };
}

function claude({ name, chat_messages }: Entry): Chat | undefined {
  if (!Array.isArray(chat_messages)) return undefined;
  const messages = chat_messages.filter(isObject).flatMap((message): Message[] => {
    const { sender, content, text, created_at } = message;
    if (sender !== "human" && sender !== "assistant") return [];
    const blocks = Array.isArray(content) ? content.filter(isObject) : [];
    // Attachments and tool results have fields of their own, so what others wrote stays out.
    const written = strings(blocks.filter(({ type }) => type === "text").map((block) => block.text));
    return [
      {
        speaker: sender === "human" ? "owner" : sender,
        text: written.join("\n") || (typeof text === "string" ? text : ""),
        ...fromIso(created_at),
      },
    ];
  });
  return { format: "Claude", title: titleOf(name), messages };
}

/** Meta writes the bytes of UTF-8 as if each were a character. */
function repaired(text: string): string {
  if (!/[\u0080-\u00ff]/.test(text) || /[\u0100-\uffff]/.test(text)) return text;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(text, "latin1"));
  } catch {
    return text;
  }
}

/** A Meta export holds chats with people in the same shape. Only one between the owner and Meta AI is read. */
function metaAi({ participants, messages, title }: Entry): Chat | undefined {
  if (!Array.isArray(participants) || !Array.isArray(messages)) return undefined;
  const names = participants.filter(isObject).map(({ name }) => name);
  const isAi = (name: unknown) => typeof name === "string" && name.trim().toLowerCase() === "meta ai";
  const owner = names.find((name) => !isAi(name));
  if (names.length !== 2 || !names.some(isAi) || typeof owner !== "string") return undefined;
  const read = messages.filter(isObject).flatMap((message): Message[] => {
    const { sender_name, content, timestamp_ms, is_unsent } = message;
    if (typeof content !== "string" || is_unsent === true) return [];
    if (sender_name !== owner && !isAi(sender_name)) return [];
    return [
      {
        speaker: sender_name === owner ? "owner" : "assistant",
        text: repaired(content),
        ...fromNumber(timestamp_ms, 1),
      },
    ];
  });
  return {
    format: "Meta AI",
    title: titleOf(typeof title === "string" ? repaired(title) : ""),
    messages: read.sort((a, b) => (a.at ?? 0) - (b.at ?? 0)),
  };
}

/** One prompt in Google's activity log, with the answer. The log does not say which prompts belong together. */
function geminiActivity({ header, products, title, time, safeHtmlItem }: Entry): Message[] | undefined {
  const isGemini = [header, ...strings(products)].some(
    (name) => typeof name === "string" && /\b(?:gemini|bard)\b/i.test(name),
  );
  const prompt = typeof title === "string" ? /^Prompted\s+([\s\S]+)$/.exec(title)?.[1] : undefined;
  const date = fromIso(time);
  if (!isGemini || prompt === undefined || date.at === undefined) return undefined;
  const html = Array.isArray(safeHtmlItem) ? safeHtmlItem.filter(isObject).map((item) => item.html) : [];
  const answer = strings(html)
    .join(" ")
    .replace(/<[^<>]*>/g, " ");
  return [
    { speaker: "owner", text: prompt, ...date },
    { speaker: "assistant", text: answer, ...date },
  ];
}

/** The chats in a parsed export: a list of them, or a single one. */
export function chatsIn(value: unknown): Chats {
  const chats: Chat[] = [];
  /** Gemini's prompts, a day at a time. */
  const days = new Map<string, Chat>();
  let unread = 0;
  for (const entry of Array.isArray(value) ? value : [value]) {
    if (!isObject(entry)) {
      unread++;
      continue;
    }
    const chat = chatGpt(entry) ?? claude(entry) ?? metaAi(entry);
    if (chat) {
      chats.push(chat);
      continue;
    }
    const activity = geminiActivity(entry);
    if (!activity) {
      unread++;
      continue;
    }
    const day = new Date(activity[0]!.at!).toISOString().slice(0, 10);
    const known = days.get(day);
    if (known) known.messages.push(...activity);
    else days.set(day, { format: "Gemini", title: `Prompts of ${day}`, messages: activity });
  }
  for (const chat of days.values()) chat.messages.sort((a, b) => a.at! - b.at!);
  return { chats: [...chats, ...days.values()], unread };
}

const LABEL =
  /^\s*(?:#{1,6}\s+)?(?:\*\*)?(?:(you|user|human|me)|chatgpt|claude|gemini|bard|meta ai|assistant|ai)(?:\s+said)?(?:\*\*)?\s*:\s*(?:\*\*)?\s*(.*)$/i;

/** A chat copied as text, when both sides are labelled ("You:", "ChatGPT said:"). Text before the first is left out. */
export function transcriptIn(text: string): Chat | undefined {
  const messages: Message[] = [];
  let fenced = false;
  for (const line of text.split(/\r?\n/)) {
    // A label inside a code block is part of what someone wrote.
    const label = fenced ? null : LABEL.exec(line);
    if (label) messages.push({ speaker: label[1] ? "owner" : "assistant", text: label[2] ?? "" });
    else if (messages.length) messages.at(-1)!.text += `\n${line}`;
    if (/^\s*```/.test(line)) fenced = !fenced;
  }
  const speakers = new Set(messages.map(({ speaker }) => speaker));
  return speakers.size === 2 ? { format: "Transcript", title: "", messages } : undefined;
}
