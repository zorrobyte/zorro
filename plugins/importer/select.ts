/** Chooses which of the owner's messages a model may be asked about, in parts it can read at once. Pure. */
import { WINDOW } from "../memory/extract.ts";
import { answersWithSecret, hasSecret, optsOut, ownWords, retracts } from "../memory/screen.ts";
import type { Chat } from "./chats.ts";

/** Longer than people write about themselves. What is longer is mostly pasted. */
export const MAX_MESSAGE = 8_000;
/** Messages in one part, whose characters add up to at most one window of the extraction. */
export const MAX_MESSAGES = 200;
export const MAX_PARTS = 10;
/** Shorter replies can be the secret that was just asked for. */
const SHORT = 120;

/** Something the owner wrote, and where. */
export interface Excerpt {
  text: string;
  chat: string;
  at?: number;
}

/** The owner's messages that were looked at and left out, by reason. */
export interface Skipped {
  secret: number;
  private: number;
  long: number;
  /** Nothing in it was in the owner's own words. */
  quoted: number;
}

export interface Selection {
  parts: Excerpt[][];
  skipped: Skipped;
  /** The owner's messages past the limit, which were not looked at. */
  left: number;
}

function screened({ title, format, messages }: Chat, skipped: Skipped): Excerpt[] {
  const kept: Excerpt[] = [];
  const chat = title || format;
  /** What the assistant said last. It only serves to recognise a secret, and goes no further. */
  let said = "";
  /** Whether the owner's previous message is the last one kept. */
  let previous = false;
  for (const { speaker, text, at } of messages) {
    if (speaker === "assistant") {
      said = text.slice(-600);
      continue;
    }
    const asked = said;
    said = "";
    if (text.length > MAX_MESSAGE) {
      skipped.long++;
      previous = false;
      continue;
    }
    const own = ownWords(text).trim();
    if (previous && retracts(own)) {
      kept.pop();
      skipped.private++;
    }
    previous = false;
    if (!own) skipped.quoted++;
    else if (hasSecret(own) || (own.length < SHORT && asked && answersWithSecret(asked, own)))
      skipped.secret++;
    else if (optsOut(own)) skipped.private++;
    else {
      kept.push({ text: own, chat, ...(at === undefined ? {} : { at }) });
      previous = true;
    }
  }
  return kept;
}

const newest = ({ messages }: Chat) => messages.reduce((latest, { at = 0 }) => Math.max(latest, at), 0);

/** The newest chats first. Those past the limit are only counted, so a long history costs little. */
export function select(chats: readonly Chat[]): Selection {
  const parts: Excerpt[][] = [];
  const skipped: Skipped = { secret: 0, private: 0, long: 0, quoted: 0 };
  let left = 0;
  let room = 0;
  let full = false;
  const dated = chats.map((chat) => ({ chat, at: newest(chat) })).sort((a, b) => b.at - a.at);
  for (const { chat } of dated) {
    if (full) {
      left += chat.messages.filter(({ speaker }) => speaker === "owner").length;
      continue;
    }
    const kept = screened(chat, skipped);
    for (const [index, excerpt] of kept.entries()) {
      if (excerpt.text.length > room || parts.at(-1)?.length === MAX_MESSAGES) {
        if (parts.length === MAX_PARTS) {
          left += kept.length - index;
          full = true;
          break;
        }
        parts.push([]);
        room = WINDOW;
      }
      parts.at(-1)!.push(excerpt);
      room -= excerpt.text.length;
    }
  }
  return { parts, skipped, left };
}
