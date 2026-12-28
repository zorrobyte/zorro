/** Learning from the owner's chats: which of their words memory may see, and when these are handed over. */
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  type Conversation,
  type ConversationId,
  type Cursor,
  type EntryId,
  type EntryRecord,
  LiveDoc,
} from "@earendil-works/pi-durable";
import type { PluginParts, Zorro } from "../../src/plugin.ts";
import { Marks, marksView } from "../chat/threads.ts";
import { createProgress, finish, type Position, type Reason } from "./capture-state.ts";
import type { Evidence } from "./claims.ts";
import { answersWithSecret, ownWords, retracts, sensitive } from "./screen.ts";

export { Learned } from "./capture-state.ts";

/** Entries read at once, and about as many as go into one batch. */
const PAGE = 200;
/** Entries looked at in one pass for one chat, so that a long history does not hold up the rest. */
const MAX_SCAN = 1_000;
/** Characters the owner wrote in one batch. A single longer message still goes on its own. */
const MAX_BATCH = 24_000;
/** Replies shorter than this may only make sense together with the question before them. */
const SHORT = 120;
const MAX_CONTEXT = 300;

/** How long a chat has to be quiet, and how long the first words wait at most when it never is. */
const QUIET = 2 * 60_000;
const LONGEST = 15 * 60_000;
const RETRY = 30_000;
const LONGEST_RETRY = 30 * 60_000;

type OwnerMessage = {
  id: string;
  /** The owner's own words. */
  text: string;
  at: number;
  /** The question of Zorro's that a short reply answers. */
  context?: string;
};

type Said = Pick<Evidence, "id" | "text" | "at">;

export const spoken = (message: AssistantMessage) =>
  message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join(" ");

export const ownerMessage = (entry: EntryRecord) => {
  const data = entry.data as { text: string; source: string; at: number } | undefined;
  return entry.kind === "zorro.message" && data?.source === "owner" && typeof data.text === "string"
    ? data
    : undefined;
};

/** The kind of error only. Its message can quote what the owner wrote, and logs are kept. */
export const problem = (error: unknown) => (error instanceof Error ? error.name : "Error");

/** The entries the owner deleted, or hid from Zorro. */
export async function removedFrom(zorro: Zorro, id: ConversationId): Promise<Set<number>> {
  const { deleted, hidden } = marksView(await zorro.harness.snapshot(Marks, id, zorro.ctx));
  return new Set([...deleted, ...hidden].map(Number));
}

/** The question an answer of Zorro's ends with, without the options to tap below it. */
const questionIn = (text: string) => {
  const end = text
    .slice(-1_000)
    .replace(/(?:\s*\[\[[^\]\n]*\]\])+\s*$/, "")
    .trim();
  return (/[^.!?\n]*\?$/.exec(end)?.[0] ?? "").trim().slice(-MAX_CONTEXT);
};

/** The end of the chat so far: Zorro's last words, and the question in them if it is Zorro's own. */
type Tail = { said: string; asked?: Said };
const NOTHING: Tail = { said: "" };

/**
 * What the owner wrote, with Zorro's question before a short reply. Leaves out secrets, other people's words, what is
 * gone or the owner does not want kept, and turns where they asked to forget.
 */
function learningBatch(entries: readonly EntryRecord[], tail: Tail, isGone: (entry: EntryRecord) => boolean) {
  const out: (Said & { question?: Said })[] = [];
  let { said, asked } = tail;
  let ownerIndex: number | undefined;
  let forgetting = false;
  // Tools and other input bring in other people's words, which Zorro's next answer can repeat.
  let external = false;
  const dropTail = () => {
    said = "";
    asked = undefined;
  };
  for (const entry of entries) {
    const gone = isGone(entry);
    const data = ownerMessage(entry);
    if (data) {
      const text = gone ? "" : ownWords(data.text);
      const short = data.text.length < SHORT;
      // Zorro's answer can repeat what is left out here, so it is not used as context either.
      forgetting = !text || sensitive(text) || (short && said !== "" && answersWithSecret(said, text));
      if (forgetting) {
        if (ownerIndex !== undefined && retracts(text)) out.splice(ownerIndex, 1);
        ownerIndex = undefined;
        dropTail();
      } else {
        ownerIndex = out.length;
        out.push({ id: String(entry.id), at: data.at, text, ...(short && asked ? { question: asked } : {}) });
      }
      continue;
    }
    const message = entry.model?.[0];
    if (message?.role === "user" || message?.role === "toolResult") {
      external = true;
      asked = undefined;
    }
    if (message?.role !== "assistant") continue;
    const calls = message.content.flatMap((part) => (part.type === "toolCall" ? [part.name] : []));
    if (calls.includes("memory_forget")) {
      if (ownerIndex !== undefined) out.splice(ownerIndex, 1);
      ownerIndex = undefined;
      forgetting = true;
      dropTail();
    }
    const text = gone || forgetting ? "" : spoken(message);
    if (gone) dropTail();
    if (text) {
      said = sensitive(text) ? "" : text.slice(-MAX_CONTEXT);
      const question = said && !external && !calls.length ? questionIn(text) : "";
      asked = question ? { id: String(entry.id), text: question, at: message.timestamp } : undefined;
    }
    external = calls.length > 0;
  }
  return { messages: out, tail: { said, asked } };
}

export function toLearn(entries: readonly EntryRecord[]): OwnerMessage[] {
  return learningBatch(entries, NOTHING, () => false).messages.map(({ question, ...message }) => ({
    ...message,
    ...(question ? { context: question.text } : {}),
  }));
}

/** What a look at a chat found, without reading it. */
type Look = {
  chat: Conversation;
  newest: number;
  busy: boolean;
  /** The last entry before the work under way. What comes after it is not complete yet. */
  settled: number;
  compacting: boolean;
  /** The newest summary or fresh start of its context. */
  head: number;
};

export function createLearner(
  zorro: Zorro,
  options: {
    /** Takes a batch. When it fails, the same document comes again, without what the owner removed since. */
    capture(documentId: string, evidence: Evidence[], at: number): Promise<void>;
    /**
     * Whether memory has, or ever had, anything from this document. Asked before a retry: what was stored by a try that
     * seemed to fail, and maybe forgotten since, then does not come back.
     */
    captured?(documentId: string): Promise<boolean>;
    /**
     * For a home from before this memory: the first start with this skips all that is in the chats by then. Later starts
     * go on from where learning got to, whether this is set or not.
     */
    captureFromNow?: boolean;
    log(message: string): void;
    stopping(): boolean;
    quietMs?: number;
    longestMs?: number;
    now?(): number;
  },
): {
  start(): Promise<void>;
  pass(): Promise<void>;
  routes: NonNullable<PluginParts["routes"]>;
} {
  const { log, stopping, quietMs = QUIET, longestMs = LONGEST, now = Date.now } = options;
  const { begin, chats, read, find, move, routes } = createProgress(
    zorro,
    now,
    options.captureFromNow === true,
  );

  /** Entries after `from` up to `through`, oldest first. */
  async function* entriesAfter(chat: Conversation, from: number | undefined, through?: number) {
    const query = {
      order: "ascending" as const,
      // Zero stands for a home without any entries yet.
      minEntryId: (from || undefined) as EntryId | undefined,
      maxEntryId: through as EntryId | undefined,
    };
    let cursor: Cursor | undefined;
    do {
      const page = await chat.entries(query, PAGE, cursor, zorro.ctx);
      for (const entry of page.items) if (entry.id !== from) yield entry;
      cursor = page.next;
    } while (cursor && !stopping());
  }

  /** Zorro's last words before a batch, read again from the chat so that no copy has to be kept. */
  const tailBefore = async (
    chat: Conversation,
    upTo: number | undefined,
    isGone: (entry: EntryRecord) => boolean,
  ) => {
    if (!upTo) return NOTHING;
    const query = { order: "descending" as const, maxEntryId: upTo as EntryId };
    const { items } = await chat.entries(query, PAGE, undefined, zorro.ctx);
    // Without the owner's message there is no telling whether the answer to it may be used.
    return items.some((entry) => ownerMessage(entry))
      ? learningBatch([...items].reverse(), NOTHING, isGone).tail
      : NOTHING;
  };

  /** The entries of the next batch. It ends with a whole turn, so a later forget call can still exclude its message. */
  const nextEntries = async (chat: Conversation, position: Position, through: number) => {
    const fresh: EntryRecord[] = [];
    let size = 0;
    for await (const entry of entriesAfter(chat, position.upTo, through)) {
      const length = ownerMessage(entry)?.text.length;
      if (length !== undefined) {
        const full = fresh.length >= PAGE || (size > 0 && size + length > MAX_BATCH);
        if (full && position.pendingThrough === undefined) break;
        size += length;
      }
      fresh.push(entry);
    }
    return fresh;
  };

  /** The owner's next message after a batch. It can take back the last one in it. */
  const messageAfter = async (chat: Conversation, id: number) => {
    let seen = 0;
    for await (const entry of entriesAfter(chat, id)) {
      if (ownerMessage(entry)) return entry;
      if (++seen >= PAGE) return undefined;
    }
    return undefined;
  };

  const look = (all: readonly Conversation[]) =>
    zorro.harness.commit(async (tx) => {
      const found: Look[] = [];
      for (const chat of all) {
        const { run, compactions } = await tx.doc(LiveDoc, chat.id);
        const newest = await tx.latestEntryId(chat.id);
        if (newest === undefined) continue;
        found.push({
          chat,
          newest,
          busy: run !== undefined,
          settled: run ? (run.first ?? 1) - 1 : newest,
          compacting: (compactions ?? []).length > 0,
          head: (await tx.latestHeadMarker(chat.id))?.id ?? 0,
        });
      }
      return found;
    }, zorro.ctx);

  /** When the owner's new messages in a chat are due. Undefined when there are none. */
  const schedule = async (seen: Look, position: Position, since: number): Promise<Position | undefined> => {
    const { chat, newest, busy } = seen;
    let { waiting } = position;
    let through = waiting?.through ?? position.upTo ?? 0;
    if (newest > through) {
      let count = 0;
      for await (const entry of entriesAfter(chat, through, newest)) {
        through = entry.id;
        const at = ownerMessage(entry)?.at;
        if (at !== undefined && at >= since)
          waiting = {
            through,
            first: waiting?.first ?? entry.id,
            firstAt: waiting?.firstAt ?? at,
            lastAt: at,
          };
        if (++count >= MAX_SCAN) break;
      }
      if (stopping()) return undefined;
      if (waiting) waiting = { ...waiting, through };
    }
    if (!waiting) {
      // Nothing of the owner's, so nothing to hand over. Work under way is looked at again when it is done.
      if (!busy) await move(chat.id, (stored) => finish(stored, through));
      return undefined;
    }
    const latest = waiting.firstAt + longestMs;
    const quiet = waiting.lastAt + quietMs;
    let dueAt = latest;
    let reason: Reason = "long";
    if (seen.compacting || seen.head > waiting.first) {
      dueAt = position.reason === "compaction" ? (position.dueAt ?? now()) : now();
      reason = "compaction";
    } else if (!busy && quiet <= latest) {
      dueAt = quiet;
      reason = "quiet";
    }
    const next: Position = { ...position, waiting, dueAt, reason };
    if (
      waiting.through !== position.waiting?.through ||
      dueAt !== position.dueAt ||
      reason !== position.reason
    )
      await move(chat.id, (stored) => {
        // The owner may have resumed learning meanwhile, which starts after these messages.
        if ((stored.upTo ?? 0) !== (position.upTo ?? 0)) return;
        stored.waiting = { ...next.waiting! };
        stored.dueAt = dueAt;
        stored.reason = reason;
      });
    return next;
  };

  const handOver = async (chat: Conversation, position: Position, through: number) => {
    const from = position.upTo ?? 0;
    const fresh = await nextEntries(chat, position, through);
    if (stopping()) return;
    const last = fresh.at(-1)?.id ?? through;
    const following = await messageAfter(chat, last);

    /** What may be learned as things are now. Undefined when the owner paused, resumed or deleted the chat meanwhile. */
    const allowed = async () => {
      const removed = await removedFrom(zorro, chat.id);
      const state = await read();
      const current = find(state, chat.id);
      if (state.allPaused || current.paused || (current.upTo ?? 0) !== from) return undefined;
      if (!(await chats()).some(({ id }) => id === chat.id)) return undefined;
      const since = Math.max(state.allSince ?? 0, current.since ?? 0);
      const isGone = (entry: EntryRecord) =>
        removed.has(entry.id) || (ownerMessage(entry)?.at ?? since) < since;
      const tail = await tailBefore(chat, position.upTo, isGone);
      const entries = following ? [...fresh, following] : fresh;
      return learningBatch(entries, tail, isGone).messages.filter(({ id }) => id !== String(following?.id));
    };

    let messages = await allowed();
    if (!messages) return;
    const retrying = position.pendingThrough !== undefined;
    const document = position.document ?? (messages[0] && `chat-${messages[0].id}`);
    if (messages.length && document) {
      const claimed = await move(chat.id, (stored, paused) => {
        if (paused || (stored.upTo ?? 0) !== from) return false;
        stored.pendingThrough = last;
        stored.document = document;
        return true;
      });
      // Looked at again last of all: the owner may have removed something meanwhile.
      messages = claimed ? await allowed() : undefined;
      if (!messages || stopping()) return;
      if (messages.length && !(retrying && (await options.captured?.(document)))) {
        const evidence = messages.flatMap(({ question, ...message }): Evidence[] => [
          ...(question ? [{ ...question, speaker: "assistant" as const }] : []),
          { ...message, speaker: "owner" },
        ]);
        await options.capture(document, evidence, messages[0]!.at);
        log(`learned from ${messages.length} message(s)`);
      }
    }
    await move(chat.id, (stored) => finish(stored, last));
  };

  const visit = async (seen: Look) => {
    const { chat } = seen;
    const state = await read();
    let position = find(state, chat.id);
    if (state.allPaused || position.paused) return;
    const from = position.upTo ?? 0;
    const pending = position.pendingThrough !== undefined;
    if (!pending && seen.newest <= from) return;
    try {
      if (!pending && !position.attempts) {
        const since = Math.max(state.allSince ?? 0, position.since ?? 0);
        const scheduled = await schedule(seen, position, since);
        if (!scheduled) return;
        position = scheduled;
      }
      if (now() < (position.dueAt ?? 0)) return;
      const through = position.pendingThrough ?? seen.settled;
      if (!pending && through < (position.waiting?.first ?? from + 1)) return;
      await handOver(chat, position, through);
    } catch (error) {
      if (stopping()) return;
      log(`could not learn from a chat, trying again later: ${problem(error)}`);
      await move(chat.id, (stored) => {
        if ((stored.upTo ?? 0) !== from) return;
        stored.attempts = (stored.attempts ?? 0) + 1;
        stored.dueAt = now() + Math.min(RETRY * 2 ** (stored.attempts - 1), LONGEST_RETRY);
        stored.reason = "retry";
      });
    }
  };

  let passing: Promise<void> | undefined;
  /**
   * Hands over what is due, at most one batch from each chat. A chat that fails holds up none of the others. Without
   * anything new, no chat is read and nothing is handed over.
   */
  const pass = async () => {
    await begin();
    for (const seen of await look(await chats())) {
      if (stopping()) return;
      await visit(seen);
    }
  };

  return {
    /** Best called before anything new is written: older threads are not learned from. The first pass does it too. */
    start: begin,
    pass: () => {
      passing ??= pass().finally(() => {
        passing = undefined;
      });
      return passing;
    },
    routes,
  };
}
