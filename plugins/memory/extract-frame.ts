/** Decides in code what a model may see of a conversation, and which messages can count as evidence. */
import type { Evidence, Memory } from "./claims.ts";
import { answersWithSecret, ownWords, retracts, sensitive } from "./screen.ts";

/** Characters of conversation in one extraction pass. A batch up to this size always fits. */
export const WINDOW = 24_000;
const MAX_WINDOWS = 2;
/** Messages kept before a new one, so that it can be understood. */
const LEAD = 4;
/** The end of an answer of Zorro's is enough to understand the reply to it. */
const MAX_CONTEXT = 600;
/** Replies shorter than this may be the secret that was just asked for. */
const SHORT = 120;
const MAX_KNOWN = 60;
const MAX_KNOWN_CHARS = 8_000;

export type Message = Evidence & {
  /** Written by the owner and not learned from before. Only these can be cited. */
  fresh: boolean;
};

export type Frame = {
  timeZone?: string;
  windows: Message[][];
  /** The messages a claim can cite, by id and in full. */
  citable: ReadonlyMap<string, Message>;
  /** The active memories the model is shown, by id. Only these can be replaced. */
  known: ReadonlyMap<string, Memory>;
  /** The wording of every active memory. */
  wordings: ReadonlySet<string>;
};

/** The conversation has to be handed over in smaller batches. Trying the same batch again does not help. */
export class EvidenceOverflow extends Error {
  override name = "EvidenceOverflow";
}

export const wording = (text: string) =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[.!\s]+$/, "")
    .trim();

/** Leaves out secrets, other people's words, and what the owner took back or had forgotten, with the answers to it. */
function visible(evidence: readonly Evidence[], previous: readonly Memory[]): Message[] {
  const forgotten = new Set<string>();
  const learned = new Set<string>();
  for (const { status, evidence: ids } of previous)
    for (const id of ids) (status === "forgotten" ? forgotten : learned).add(id);

  const out: Message[] = [];
  const seen = new Set<string>();
  /** What Zorro said last. */
  let said = "";
  /** Where the owner's last message is in `out`. */
  let last: number | undefined;
  let hidden = false;
  for (const entry of evidence.toSorted((a, b) => a.at - b.at)) {
    if (seen.has(entry.id) || !Number.isFinite(entry.at)) continue;
    seen.add(entry.id);
    if (entry.speaker === "owner") {
      const text = ownWords(entry.text).trim();
      if (retracts(text) && last !== undefined) out.length = last;
      hidden =
        !text ||
        forgotten.has(entry.id) ||
        sensitive(text) ||
        (text.length < SHORT && said !== "" && answersWithSecret(said, text));
      said = "";
      last = hidden ? undefined : out.length;
      if (!hidden) out.push({ ...entry, text, fresh: !learned.has(entry.id) });
    } else if (entry.speaker === "assistant") {
      const text = entry.text.trim();
      if (!text) continue;
      // Also when it is left out below: the owner may be about to answer it with a secret.
      said = text.slice(-MAX_CONTEXT);
      if (!hidden && !sensitive(text)) out.push({ ...entry, text: said, fresh: false });
    }
  }
  return out;
}

/** A message longer than a window, cut between words where possible. */
function pieces(text: string): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > WINDOW) {
    const space = rest.lastIndexOf(" ", WINDOW);
    const end = space > WINDOW / 2 ? space : WINDOW;
    out.push(rest.slice(0, end));
    rest = rest.slice(end);
  }
  return [...out, rest];
}

function split(messages: readonly Message[]): Message[][] {
  const windows: Message[][] = [];
  let room = 0;
  for (const message of messages)
    for (const text of pieces(message.text)) {
      if (text.length > room) {
        windows.push([]);
        room = WINDOW;
      }
      windows.at(-1)!.push({ ...message, text });
      room -= text.length;
    }
  return windows.filter((window) => window.some(({ fresh }) => fresh));
}

const wordsOf = (text: string) => new Set(text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu));

/** The active memories closest to what the owner wrote, newest first among equals. */
function related(active: readonly Memory[], messages: Iterable<Message>): Map<string, Memory> {
  const spoken = wordsOf([...messages].map(({ text }) => text).join("\n"));
  const ranked = active
    .map((memory) => ({ memory, score: wordsOf(memory.text).intersection(spoken).size }))
    .sort((a, b) => b.score - a.score || b.memory.mentioned_at.localeCompare(a.memory.mentioned_at));
  const known = new Map<string, Memory>();
  let room = MAX_KNOWN_CHARS;
  for (const { memory } of ranked) {
    if (known.size === MAX_KNOWN) break;
    if (memory.text.length > room) continue;
    known.set(memory.id, memory);
    room -= memory.text.length;
  }
  return known;
}

/** Nothing when the owner wrote nothing new that may be learned from. */
export function frame(
  evidence: readonly Evidence[],
  previous: readonly Memory[],
  timeZone?: string,
): Frame | undefined {
  const all = visible(evidence, previous);
  const messages = all.filter((_, index) => all.slice(index, index + LEAD + 1).some(({ fresh }) => fresh));
  const citable = new Map(messages.filter(({ fresh }) => fresh).map((message) => [message.id, message]));
  if (!citable.size) return undefined;
  const windows = split(messages);
  if (windows.length > MAX_WINDOWS)
    throw new EvidenceOverflow(`More conversation than ${MAX_WINDOWS} passes can read.`);
  const active = previous.filter(({ status, text }) => status === "active" && !sensitive(text));
  return {
    timeZone,
    windows,
    citable,
    known: related(active, citable.values()),
    wordings: new Set(active.map(({ text }) => wording(text))),
  };
}
