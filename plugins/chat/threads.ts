/** The owner's topic threads, and what they do to messages: search, react, tick, hide, delete, reset and compact. */
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Message } from "@earendil-works/pi-ai";
import {
  AgentDoc,
  type AgentState,
  CompactionEntry,
  type ContextEdit,
  type Conversation,
  type ConversationId,
  type Cursor,
  defineDoc,
  type EntryId,
  type EntryRecord,
  type JsonObject,
  LiveDoc,
  type SubmissionId,
  type Tx,
} from "@earendil-works/pi-durable";
import {
  APP,
  type ChatItem,
  type ChatMessage,
  CONTEXT_CHANGE,
  type ContextChange,
  clientIdFrom,
  type HistoryRange,
  scanHistory,
  toItem,
  toMessage,
} from "../../src/history.ts";
import type { Zorro } from "../../src/plugin.ts";
import {
  BRANCH_TITLE,
  type BranchInput,
  type BranchPoint,
  type BranchSource,
  branchedBefore,
  keepReceipt,
} from "./branch.ts";
// Types only: channel.ts needs the list of threads from here.
import type { ChannelLink, ChannelProvider } from "./channel.ts";
import { commitWithoutPending, pendingIn } from "./checkpoints.ts";
import { createListCache } from "./list-cache.ts";
import { matcher, snippet } from "./matching.ts";
import { excerpt, firstTitle, shortTitle } from "./titles.ts";

declare module "../../src/plugin.ts" {
  interface Services {
    /** The conversations the owner chats in: the main one first, then the threads they have not deleted. */
    threads(): Promise<Conversation[]>;
  }
}

type Thread = {
  /** Empty until the owner names it or writes the first message. */
  title: string;
  /**
   * Only while the title is one Zorro made: the submission it was made from, and whether a shorter one follows the
   * reply. The title goes when that message is deleted.
   */
  auto?: { from: number; provisional: boolean };
  /**
   * Only when the owner gave the title. Chats from before this was kept may have neither this nor `auto`. Nor has the
   * chat of a channel, until the owner renames it: its first title comes with the channel, and from no message.
   */
  manual?: true;
  /** Only when the owner continued from a message: which one. Whether it can still be seen is checked on every read. */
  source?: BranchSource;
  /** Only when a channel fills this chat instead of the app: see channel.ts. Set when it is made, and never changed. */
  channel?: ChannelLink;
  createdAt: number;
  pinned: boolean;
  archived: boolean;
  deleted: boolean;
  /** Newest entry the owner has seen, on any device. */
  read: number;
};

type ThreadsState = { main?: { read: number }; threads: Record<string, Thread> };

export const Threads = defineDoc<ThreadsState>({
  kind: "zorro.threads",
  version: 1,
  scope: "session",
  initial: () => ({ threads: {} }),
  checkpointWhen: () => true,
});

type MarksState = {
  deleted: Record<string, boolean>;
  /** Message id to every entry hidden with it. */
  hidden: Record<string, number[]>;
  reactions: Record<string, string>;
  /** Message id to the checklist items whose state the owner set, by position. */
  checks: Record<string, Record<string, boolean>>;
  /** The submission that last told Zorro about a reaction or a ticked item, so a change can replace it. */
  notes: Record<string, number>;
};

/** What the owner did to the messages of one conversation. Entries themselves never change. */
export const Marks = defineDoc<MarksState>({
  kind: "zorro.marks",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ deleted: {}, hidden: {}, reactions: {}, checks: {}, notes: {} }),
  checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 50,
});

/** What a request id was used for, as a digest and never the words. Pi knows which submission it stands for. */
type Receipt = { id: string; digest: string };

/** The newest messages of one conversation that came with a request id, stored in the commit that accepted them. */
const Receipts = defineDoc<{ receipts: Receipt[] }>({
  kind: "zorro.receipts",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ receipts: [] }),
  checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 50,
});
const KEEP_RECEIPTS = 500;

export interface SendInput {
  thread?: string;
  text: string;
  /** Chosen by the client. The same id with the same message is the same request. */
  id?: string;
  replyTo?: number;
  attachments: string[];
  /** What the model gets to see of the attachments. Only asked for when the message is new. */
  media(): Promise<MediaPart[]>;
}
/** The same for every repeat of a request, so it says nothing about how far the answer is. */
export type Accepted = { status: "accepted"; thread: string; submission: string };
export interface SendStatus {
  state: "queued" | "working" | "done" | "stopped" | "failed";
  finished: boolean;
  /** Entry ids: the owner's message once it is in the chat, and the reply that ended the work on it. */
  message?: string;
  answer?: string;
}

export interface ThreadView {
  id: string;
  title: string;
  pinned: boolean;
  archived: boolean;
  busy: boolean;
  unread: number;
  last?: { role: "owner" | "zorro"; text: string; at?: number };
  /** The message this chat continues from, while the owner and Zorro can both see it. */
  source?: BranchPoint;
  /** Instead of `source`, once they cannot. */
  sourceUnavailable?: true;
  /** Where the messages of this chat come from. The app can read it, but not write to it. */
  channel?: ChannelProvider;
}
/** The part of a `ThreadView` that takes reading the conversation. */
type Summary = Pick<ThreadView, "busy" | "unread" | "last">;
export type MarksView = Omit<MarksState, "notes" | "deleted" | "hidden"> & {
  deleted: string[];
  hidden: string[];
};
export type MediaPart = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

/** A request that cannot be met, with the HTTP status that says why. */
export class ChatError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** A message id from a request or a tool call: entry ids travel as strings. */
export const entryId = (value: unknown): number => {
  if (typeof value !== "string" || !/^\d{1,15}$/.test(value)) throw new ChatError(400, "Invalid message id");
  return Number(value);
};

const NOTE = "zorro.note";
type NoteData = { about: number; key: string };
const QUOTE = "\n[In reply to ";
const MAIN = "main";

export { APP };

/** What the owner sees a chat called. Empty for a side chat without a name, unless it continues from a message. */
const titleOf = (id: string, thread: Partial<Thread> | undefined) =>
  id === MAIN ? "Main chat" : thread?.title || (thread?.source ? BRANCH_TITLE : "");

/** Every name a message can have given a chat, also before `auto` was kept. */
const titlesFrom = (text: string) => [excerpt(text, 48), firstTitle(text).title, shortTitle(text)];

/** The message a title was made from, if that is known and the message is in the chat. */
const titleSource = async (tx: Tx, auto: Thread["auto"]) =>
  auto && (await tx.submission(auto.from as SubmissionId))?.entry;

/** Whether one of these messages is the owner's and can have given this title. It reads only them. */
async function canName(tx: Tx, title: string, ids: readonly number[]): Promise<boolean> {
  for (const id of ids) {
    const entry = await tx.entry(id as EntryId);
    const message = entry && toMessage(entry);
    if (message?.role === "owner" && titlesFrom(message.text).includes(title)) return true;
  }
  return false;
}

/**
 * Takes away a title that Zorro made from one of these deleted messages; the next message gives a new one. Without a
 * known source the words decide. No message ever names the chat of a channel. It reads tables, so call it before the
 * first write of a commit.
 */
async function dropTitle(tx: Tx, id: ConversationId, deleted: readonly number[]) {
  const thread = (await tx.doc(Threads)).threads[id];
  if (!thread?.title || thread.manual || thread.channel) return;
  const source = await titleSource(tx, thread.auto);
  if (!(source === undefined ? await canName(tx, thread.title, deleted) : deleted.includes(source))) return;
  thread.title = "";
  delete thread.auto;
}

/** Whether this is an answer that was finished, and not a step on the way or one that was stopped. */
const isReply = (entry: EntryRecord) => {
  const message = entry.model?.[0];
  return (
    message?.role === "assistant" &&
    (message.stopReason === "stop" || message.stopReason === "length") &&
    toMessage(entry) !== undefined
  );
};

export const marksView = (marks?: Readonly<MarksState>): MarksView => ({
  deleted: Object.keys(marks?.deleted ?? {}),
  hidden: [...new Set(Object.values(marks?.hidden ?? {}).flat())].map(String),
  reactions: { ...marks?.reactions },
  checks: { ...marks?.checks },
});

/** The checklist items of a message, in order. The page numbers them the same way. */
export const checklist = (text: string) =>
  Array.from(
    text.replace(/```[\s\S]*?(?:```|$)/g, "").matchAll(/^\s*[-*] +\[([ xX])\] (.+)$/gm),
    ([, mark, label]) => ({ label: label!.trim(), checked: mark !== " " }),
  );

/** Covers everything the owner chose about a message. */
const digestOf = ({ text, replyTo, attachments }: Pick<SendInput, "text" | "replyTo" | "attachments">) =>
  createHash("sha256")
    .update(JSON.stringify([text, replyTo ?? null, attachments]))
    .digest("hex");

/** The same digest, from the message as it was stored. */
function storedDigest(entry: EntryRecord): string | undefined {
  const message = toMessage(entry);
  if (message?.role !== "owner") return undefined;
  const { text, replyTo, attachments = [] } = message;
  return digestOf({ text, replyTo: replyTo && Number(replyTo.id), attachments });
}

/**
 * The submission a request id stands for, if it was accepted before. Refuses the id for another message.
 * It reads tables, which Pi only allows before the first write of a commit.
 */
async function acceptedAs(tx: Tx, conversationId: ConversationId, id: string, digest: string) {
  const submission = await tx.submissionByRequest(conversationId, id);
  if (!submission) return undefined;
  const { receipts } = await tx.doc(Receipts, conversationId);
  let used = receipts.find((receipt) => receipt.id === id)?.digest;
  if (used === undefined) {
    // From before receipts were kept, or trimmed since. The message itself says what it was, once it is in the chat.
    const entry = submission.entry === undefined ? undefined : await tx.entry(submission.entry);
    if (!entry) throw new ChatError(409, "Cannot tell yet which message that request id was used for");
    used = storedDigest(entry);
  }
  if (used !== digest) throw new ChatError(409, "That request id was already used for another message");
  return submission.id;
}

/** What an entry gives the model once a message it quotes is gone. */
function withoutQuote(entry: EntryRecord, gone: (id: number) => boolean): readonly Message[] {
  const quoted = (entry.data as { replyTo?: { id: string } } | undefined)?.replyTo;
  const model = entry.model ?? [];
  if (!quoted || !gone(Number(quoted.id))) return model;
  return model.map((message) =>
    message.role === "user" && typeof message.content !== "string"
      ? {
          ...message,
          content: message.content.filter((part) => part.type !== "text" || !part.text.startsWith(QUOTE)),
        }
      : message,
  );
}

async function* scan(tx: Tx, conversationId: ConversationId, from: number): AsyncGenerator<EntryRecord> {
  let cursor: Cursor | undefined;
  do {
    const page = await tx.scanEntries(
      { conversationId, minEntryId: from as EntryId, order: "ascending" },
      500,
      cursor,
    );
    yield* page.items;
    cursor = page.next;
  } while (cursor);
}

export function createThreads(zorro: Zorro) {
  const owner = zorro.config.owner;
  /** Conversation ids of the threads, kept here so hooks and observers can ask without a read. */
  const known = new Set<number>();
  /** Whoever observes the commits reports them here. Until then every list reads every chat. */
  const listCache = createListCache<Summary | undefined>();
  /** Deleted threads whose work is still being stopped, and names being made. */
  const endings = new Set<Promise<void>>();
  /** Nobody waits for this work, but closing does: see `stop`. */
  const inBackground = (what: string, work: Promise<unknown>) => {
    const ending: Promise<void> = work
      .then(
        () => {},
        (error) => zorro.log("chat", `could not ${what}: ${error}`),
      )
      .finally(() => endings.delete(ending));
    endings.add(ending);
  };
  // Changes to messages run one at a time, as some take more than one commit.
  let line: Promise<unknown> = Promise.resolve();
  const inLine = <T>(work: () => Promise<T>): Promise<T> => {
    const result = line.then(work);
    line = result.catch(() => {});
    return result;
  };

  const threadId = ({ id }: Pick<Conversation, "id">) => (id === zorro.main.id ? MAIN : String(id));
  const marksOf = ({ id }: Pick<Conversation, "id">) => zorro.harness.snapshot(Marks, id, zorro.ctx);
  const goneFrom =
    (marks: Readonly<MarksState> | undefined) =>
    (id: number): boolean =>
      marks?.deleted[id] === true;
  /** What to leave out for the owner, or for Zorro. Reads the hidden groups once, so ask again after they change. */
  const skipIn = (marks: Readonly<MarksState> | undefined, forZorro: boolean) => {
    const deleted = goneFrom(marks);
    if (!forZorro) return deleted;
    const hidden = new Set(Object.values(marks?.hidden ?? {}).flat());
    return (id: number) => hidden.has(id) || deleted(id);
  };
  /** Whether Zorro may no longer see a message: it was deleted, or hidden from it. */
  const isGone = (marks: Readonly<MarksState> | undefined, id: number) => skipIn(marks, true)(id);

  /** The conversation behind a thread id from a request; the main chat when there is none. */
  async function open(id: unknown): Promise<Conversation> {
    if (id === undefined || id === null || id === MAIN) return zorro.main;
    if (typeof id === "string" && /^\d{1,15}$/.test(id)) {
      const thread = (await zorro.harness.snapshot(Threads, zorro.ctx))?.threads[id];
      const conversation =
        thread && !thread.deleted
          ? await zorro.harness.conversation(Number(id) as ConversationId, zorro.ctx)
          : undefined;
      if (conversation) return conversation;
    }
    throw new ChatError(404, "No such thread");
  }

  /**
   * The same, for what gives the model something from the app. Refuses the chat of a channel. One look is enough, as a
   * chat never gets or loses its channel.
   */
  async function openToWrite(id: unknown): Promise<Conversation> {
    const conversation = await open(id);
    if ((await zorro.harness.snapshot(Threads, zorro.ctx))?.threads[conversation.id]?.channel)
      throw new ChatError(409, "This chat can only be read here. Write in the connected app.");
    return conversation;
  }

  /** Threads run with the main chat's model, instructions and tools, also after those change. */
  async function followMain(tx: Tx, conversationId: ConversationId, want: AgentState) {
    const agent = await tx.doc(AgentDoc, conversationId);
    for (const key of Object.keys(agent) as (keyof AgentState)[]) if (!(key in want)) delete agent[key];
    Object.assign(agent, structuredClone(want));
  }
  const mainAgent = async (): Promise<AgentState> =>
    structuredClone((await zorro.harness.snapshot(AgentDoc, zorro.main.id, zorro.ctx)) ?? {}) as AgentState;
  /** The settings to copy into this thread, or undefined when it has them already. */
  async function staleAgent(conversation: Conversation) {
    if (conversation.id === zorro.main.id) return undefined;
    const want = await mainAgent();
    const have = (await zorro.harness.snapshot(AgentDoc, conversation.id, zorro.ctx)) ?? {};
    return isDeepStrictEqual(want, structuredClone(have)) ? undefined : want;
  }
  async function refreshAgent(conversation: Conversation) {
    const want = await staleAgent(conversation);
    if (want) await zorro.harness.commit((tx) => followMain(tx, conversation.id, want), zorro.ctx);
  }

  async function start() {
    const { harness, main, ctx } = zorro;
    await harness.commit(async (tx) => {
      const state = await tx.doc(Threads);
      // What was there before threads existed counts as read.
      state.main ??= { read: (await tx.latestEntryId(main.id)) ?? 0 };
    }, ctx);
    for (const [id, thread] of Object.entries((await harness.snapshot(Threads, ctx))?.threads ?? {})) {
      if (thread.deleted) continue;
      known.add(Number(id));
      const conversation = await harness.conversation(Number(id) as ConversationId, ctx);
      if (conversation) {
        await refreshAgent(conversation);
        // From before a title went with its message.
        const deleted = Object.keys((await marksOf(conversation))?.deleted ?? {}).map(Number);
        if (deleted.length) await harness.commit((tx) => dropTitle(tx, conversation.id, deleted), ctx);
      }
      // Zorro may have stopped between the reply and the name.
      settleTitle(Number(id));
    }
  }

  /** Makes the conversation of a thread together with what is kept about it. No table can be read after this. */
  async function add(
    tx: Tx,
    want: AgentState,
    title: string,
    origin: Pick<Thread, "source" | "channel"> = {},
  ): Promise<string> {
    const { id } = await tx.createConversation({ ownership: { kind: "ownerless" } });
    await followMain(tx, id, want);
    (await tx.doc(Threads)).threads[id] = {
      title,
      ...(title && !origin.channel ? { manual: true as const } : {}),
      ...origin,
      createdAt: Date.now(),
      pinned: false,
      archived: false,
      deleted: false,
      read: 0,
    };
    return String(id);
  }

  /** Adds a new thread to `known`, unless it was deleted since its commit. `update` takes out one deleted later. */
  async function remember(id: string): Promise<string> {
    known.add(Number(id));
    if ((await zorro.harness.snapshot(Threads, zorro.ctx))?.threads[id]?.deleted) known.delete(Number(id));
    return id;
  }

  async function create(title: string): Promise<string> {
    const want = await mainAgent();
    return remember(await zorro.harness.commit((tx) => add(tx, want, title), zorro.ctx));
  }

  /**
   * The chat of a channel, made if there is none that is not deleted. The search and the new thread are one commit, so
   * calls at the same time get the same chat.
   */
  async function channel(link: ChannelLink, title: string): Promise<Conversation> {
    const want = await mainAgent();
    const id = await zorro.harness.commit(async (tx) => {
      const { threads } = await tx.doc(Threads);
      const found = Object.entries(threads).find(
        ([, thread]) => !thread.deleted && thread.channel?.digest === link.digest,
      );
      return found ? found[0] : add(tx, want, title, { channel: link });
    }, zorro.ctx);
    // Also one that was found, as the call that made it may not have come this far yet.
    await remember(id);
    // Fails if it was deleted just now. There is no other chat to use instead.
    const conversation = await open(id);
    // Messages from a channel do not pass through `send`, which does this for the others.
    await refreshAgent(conversation);
    return conversation;
  }

  /** The conversation id of the main chat or of a thread that is not deleted. Other conversations are no source. */
  const chatIn = (state: Readonly<ThreadsState> | undefined, thread: string): ConversationId | undefined => {
    if (thread === MAIN) return zorro.main.id;
    const found = state?.threads[thread];
    return found && !found.deleted ? (Number(thread) as ConversationId) : undefined;
  };

  /**
   * Makes a thread that continues from a message. It keeps only which message, and starts with a context of its own.
   * The check of the message, the thread and the request id are one commit, so a repeat gets the same thread. Once
   * that is deleted, a repeat is refused: it neither gives the deleted thread nor makes a second one.
   */
  async function branch(input: BranchInput): Promise<string> {
    const { source, title } = input;
    const want = await mainAgent();
    const id = await zorro.harness.commit(async (tx) => {
      // First of all, as the message may be gone by the time a request is repeated.
      const before = await branchedBefore(tx, input);
      if (before && !before.same)
        throw new ChatError(409, "That request id was already used for another side chat");
      const state = await tx.doc(Threads);
      if (before) {
        if (chatIn(state, before.thread) === undefined)
          throw new ChatError(410, "That side chat was deleted");
        return before.thread;
      }

      const chat = chatIn(state, source.thread);
      if (chat === undefined) throw new ChatError(404, "No such thread");
      const entry = await tx.entry(Number(source.message) as EntryId);
      if (entry?.conversationId !== chat || !toMessage(entry)) throw new ChatError(404, "No such message");
      const marks = await tx.doc(Marks, chat);
      if (goneFrom(marks)(entry.id)) throw new ChatError(404, "No such message");
      if (isGone(marks, entry.id)) throw new ChatError(409, "Zorro cannot see that message. Show it first.");

      const id = await add(tx, want, title, { source });
      await keepReceipt(tx, input, id);
      return id;
    }, zorro.ctx);
    return remember(id);
  }

  /** Whether the owner and Zorro can both see a message of this chat. It reads one entry by id and scans nothing. */
  async function isSeen(chat: ConversationId, message: string): Promise<boolean> {
    const entry = await zorro.harness.commit((tx) => tx.entry(Number(message) as EntryId), zorro.ctx);
    if (entry?.conversationId !== chat || !toMessage(entry)) return false;
    return !isGone(await marksOf({ id: chat }), entry.id);
  }

  /** A source that can be seen, with the name its chat has for the owner; undefined once that chat is deleted. */
  const named = (
    state: Readonly<ThreadsState> | undefined,
    { thread, message }: BranchSource,
  ): BranchPoint | undefined =>
    chatIn(state, thread) === undefined
      ? undefined
      : { thread, message, title: titleOf(thread, state?.threads[thread]) };

  /** The source of a thread as it is now, with its name for the owner. */
  async function pointOf(source: BranchSource): Promise<BranchPoint | undefined> {
    const chat = chatIn(await zorro.harness.snapshot(Threads, zorro.ctx), source.thread);
    if (chat === undefined || !(await isSeen(chat, source.message))) return undefined;
    // Read last: a message or chat deleted since the marks were read has taken the name along.
    return named(await zorro.harness.snapshot(Threads, zorro.ctx), source);
  }

  /** The source of a thread by its conversation id, with the name that Zorro may know: see branch.ts. */
  async function branchPoint(id: number): Promise<BranchPoint | undefined> {
    const state = await zorro.harness.snapshot(Threads, zorro.ctx);
    const thread = state?.threads[id];
    const point = thread?.source && !thread.deleted ? await pointOf(thread.source) : undefined;
    const chat = point && chatIn(state, point.thread);
    return point && chat !== undefined ? { ...point, title: await titleForZorro({ id: chat }) } : undefined;
  }

  async function update(
    id: string,
    change: { title?: string; pinned?: boolean; archived?: boolean; deleted?: boolean },
  ) {
    if (id === MAIN) throw new ChatError(400, "The main chat stays as it is");
    const conversation = await open(id);
    await zorro.harness.commit(async (tx) => {
      const thread = (await tx.doc(Threads)).threads[id]!;
      for (const [key, value] of Object.entries(change))
        if (value !== undefined) Object.assign(thread, { [key]: value });
      // From here on the name is the owner's, even if it is the same.
      if (change.title !== undefined) {
        delete thread.auto;
        thread.manual = true;
      }
      if (change.archived) thread.pinned = false;
    }, zorro.ctx);
    if (!change.deleted) return;
    known.delete(conversation.id);
    // Its work ends too.
    inBackground("stop a deleted thread", conversation.abort(zorro.ctx, { background: true }));
  }

  /**
   * Gives a thread its short name, once its first long message has a reply. Everything is checked in the commit that
   * writes the name, so a name the owner gives at the same moment stays, whichever comes first.
   */
  async function finishTitle(id: ConversationId) {
    const { harness, ctx } = zorro;
    if (!(await harness.snapshot(Threads, ctx))?.threads[id]?.auto?.provisional) return;
    await harness.commit(async (tx) => {
      const thread = (await tx.doc(Threads)).threads[id];
      if (!thread?.auto?.provisional || thread.deleted) return;
      if ((await tx.doc(LiveDoc, id)).run) return;
      const source = await titleSource(tx, thread.auto);
      const entry = source === undefined ? undefined : await tx.entry(source);
      if (!entry) return;
      let replied = false;
      for await (const later of scan(tx, id, entry.id + 1)) {
        replied = isReply(later);
        if (replied) break;
      }
      if (!replied) return;
      thread.auto.provisional = false;
      // No new name from words that were taken away.
      if (isGone(await tx.doc(Marks, id), entry.id)) return;
      thread.title = shortTitle(toMessage(entry)?.text ?? "") ?? thread.title;
    }, ctx);
  }
  const settleTitle = (id: number) => inBackground("name a thread", finishTitle(id as ConversationId));

  /** Resolves once the work of deleted threads and on names has ended. The harness must stay open until then. */
  async function stop() {
    while (endings.size) await Promise.all(endings);
  }

  async function markRead(id: string, through: number | "none") {
    const conversation = await open(id);
    let read = through;
    if (read === "none") {
      const marks = await marksOf(conversation);
      const replies = await scanHistory(
        conversation,
        zorro.ctx,
        1,
        (entry) => (toMessage(entry)?.role === "zorro" ? entry.id : undefined),
        { skip: goneFrom(marks) },
      );
      if (!replies.length) return;
      read = replies[0]! - 1;
    }
    const seen = read;
    await zorro.harness.commit(async (tx) => {
      const state = await tx.doc(Threads);
      state.main ??= { read: 0 };
      const target = id === MAIN ? state.main : state.threads[id]!;
      const latest = (await tx.latestEntryId(conversation.id)) ?? 0;
      target.read = through === "none" ? seen : Math.max(target.read, Math.min(seen, latest));
    }, zorro.ctx);
  }

  /** What the list tells about the messages of one conversation. Undefined when there is no such conversation. */
  async function summarise(id: ConversationId, seen: number): Promise<Summary | undefined> {
    const { harness, main, ctx } = zorro;
    const conversation = id === main.id ? main : await harness.conversation(id, ctx);
    if (!conversation) return undefined;
    const skip = goneFrom(await marksOf(conversation));
    const fresh = await scanHistory(conversation, ctx, 100, toMessage, { after: seen, skip });
    const last = fresh.at(-1) ?? (await scanHistory(conversation, ctx, 1, toMessage, { skip }))[0];
    return {
      busy: (await harness.snapshot(LiveDoc, id, ctx))?.run !== undefined,
      unread: fresh.filter((message) => message.role === "zorro").length,
      ...(last ? { last: { role: last.role, text: excerpt(last.text, 100), at: last.at } } : {}),
    };
  }

  /** Reads the messages only of chats that changed since the last list: see list-cache.ts. */
  async function list(): Promise<ThreadView[]> {
    const { harness, main, ctx } = zorro;
    const state = await harness.snapshot(Threads, ctx);
    const chats: { id: string; chat: ConversationId; thread: Partial<Thread> }[] = [
      { id: MAIN, chat: main.id, thread: { read: state?.main?.read } },
      ...Object.entries(state?.threads ?? {})
        .filter(([, thread]) => !thread.deleted)
        .map(([id, thread]) => ({ id, chat: Number(id) as ConversationId, thread })),
    ];
    listCache.retain(new Set(chats.map(({ chat }) => chat)));
    const found = await Promise.all(
      chats.map(async ({ id, chat, thread }) => {
        const seen = thread.read ?? 0;
        const origin = thread.source && chatIn(state, thread.source.thread);
        const [summary, sourceSeen] = await Promise.all([
          listCache.summary(chat, seen, () => summarise(chat, seen)),
          thread.source && origin !== undefined
            ? listCache.source(chat, origin, () => isSeen(origin, thread.source!.message))
            : false,
        ]);
        return { id, thread, summary, sourceSeen };
      }),
    );
    // Read last, as a message that gave a name, or the chat of a source, may have been deleted meanwhile.
    const now = await harness.snapshot(Threads, ctx);
    const [first, ...others] = found.map(({ id, thread, summary, sourceSeen }) => {
      if (!summary || now?.threads[id]?.deleted) return undefined;
      const { busy, unread, last } = summary;
      const source = thread.source && sourceSeen ? named(now, thread.source) : undefined;
      const item: ThreadView = {
        id,
        title: titleOf(id, now?.threads[id]),
        pinned: thread.pinned ?? false,
        archived: thread.archived ?? false,
        busy,
        unread,
        ...(last ? { last } : {}),
        ...(source ? { source } : thread.source ? { sourceUnavailable: true as const } : {}),
        ...(thread.channel ? { channel: thread.channel.provider } : {}),
      };
      return { item, sort: last?.at ?? thread.createdAt ?? 0 };
    });
    const sorted = others
      .flatMap((other) => (other ? [other] : []))
      .sort((a, b) => Number(b.item.pinned) - Number(a.item.pinned) || b.sort - a.sort);
    return [...(first ? [first] : []), ...sorted].map(({ item }) => item);
  }

  /** Leaves out the words of a message that is gone since it was quoted. */
  const withoutLostQuote = (item: ChatItem, gone: (id: number) => boolean): ChatItem => {
    if (item.role === "note" || !item.replyTo || !gone(Number(item.replyTo.id))) return item;
    const { replyTo: _, ...rest } = item;
    return rest;
  };

  /**
   * A page of chat, with whether there is more on either side. `forZorro` gives what Zorro may read in it: messages
   * only, without those hidden from it.
   */
  async function page(
    conversation: Conversation,
    limit: number,
    at: { before?: number; after?: number; around?: number } = {},
    forZorro = false,
  ) {
    const marks = await marksOf(conversation);
    const skip = skipIn(marks, forZorro);
    const convert: (entry: EntryRecord) => ChatItem | undefined = forZorro ? toMessage : toItem;
    const read = async (count: number, range: HistoryRange) => {
      const found = await scanHistory(conversation, zorro.ctx, count + 1, convert, { ...range, skip });
      const more = found.length > count;
      if (more) found.splice(range.from === "oldest" ? count : 0, 1);
      return { items: found.map((item) => withoutLostQuote(item, skip)), more };
    };
    if (at.around !== undefined) {
      const half = Math.ceil(limit / 2);
      const older = await read(half, { before: at.around + 1 });
      const newer = await read(half, { after: at.around, from: "oldest" });
      return {
        messages: [...older.items, ...newer.items],
        older: older.more,
        newer: newer.more,
        marks: marksView(marks),
      };
    }
    const { items, more } = await read(
      limit,
      at.after === undefined ? { before: at.before } : { after: at.after, from: "oldest" },
    );
    return {
      messages: items,
      older: at.after === undefined && more,
      newer: at.after !== undefined && more,
      marks: marksView(marks),
    };
  }

  /**
   * Messages holding every word or quoted phrase, newest first, from one thread or all of them. The last word may be
   * half typed. `forZorro` leaves out hidden messages, and archived threads unless one is named.
   */
  async function search(
    query: string,
    only: string | undefined,
    before: number | undefined,
    limit = 30,
    forZorro = false,
  ) {
    const match = matcher(query);
    const state = await zorro.harness.snapshot(Threads, zorro.ctx);
    const conversations =
      only === undefined
        ? (await all()).filter(({ id }) => !forZorro || !state?.threads[id]?.archived)
        : [await open(only)];
    const found = await Promise.all(
      conversations.map(async (conversation) => {
        const id = threadId(conversation);
        const marks = await marksOf(conversation);
        return scanHistory(
          conversation,
          zorro.ctx,
          limit + 1,
          (entry) => {
            const message = toMessage(entry);
            const hit = message && match(message.text);
            if (!hit) return undefined;
            return {
              thread: id,
              id: message.id,
              role: message.role,
              at: message.at,
              text: snippet(hit),
            };
          },
          { before, skip: skipIn(marks, forZorro) },
        );
      }),
    );
    const results = found.flat().sort((a, b) => Number(b.id) - Number(a.id));
    // Read last, as in `list`.
    const names = (await zorro.harness.snapshot(Threads, zorro.ctx))?.threads;
    return {
      results: results
        .slice(0, limit)
        .map((hit) => ({ ...hit, title: titleOf(hit.thread, names?.[hit.thread]) })),
      more: results.length > limit,
    };
  }

  /** The name of a chat for Zorro: empty when it has none, or was made from a message that was deleted or hidden. */
  async function titleForZorro(conversation: Pick<Conversation, "id">): Promise<string> {
    const thread = (await zorro.harness.snapshot(Threads, zorro.ctx))?.threads[conversation.id];
    const title = titleOf(threadId(conversation), thread);
    if (conversation.id === zorro.main.id) return title;
    // The name that came with a channel repeats no message, whatever was written there.
    if (thread?.channel && !thread.manual) return title;
    const marks = await marksOf(conversation);
    const gone = [
      ...Object.keys(marks?.deleted ?? {}).map(Number),
      ...Object.values(marks?.hidden ?? {}).flat(),
    ];
    if (!title || !gone.length) return title;
    const repeats = await zorro.harness.commit(async (tx) => {
      const source = await titleSource(tx, thread?.auto);
      return (source !== undefined && gone.includes(source)) || canName(tx, title, gone);
    }, zorro.ctx);
    return repeats ? "" : title;
  }

  /** Every chat that is not deleted, by the time of the last message Zorro may read in it, latest first. */
  async function chatsForZorro() {
    const state = await zorro.harness.snapshot(Threads, zorro.ctx);
    const chats = await Promise.all(
      (await all()).map(async (conversation) => {
        const skip = skipIn(await marksOf(conversation), true);
        const [last] = await scanHistory(conversation, zorro.ctx, 1, toMessage, { skip });
        const thread = state?.threads[conversation.id];
        return {
          id: threadId(conversation),
          title: await titleForZorro(conversation),
          archived: thread?.archived ?? false,
          lastAt: last?.at,
          sort: last?.at ?? thread?.createdAt ?? 0,
        };
      }),
    );
    return chats.sort((a, b) => b.sort - a.sort);
  }

  async function find(conversation: Conversation, id: number): Promise<ChatMessage> {
    const entry = await zorro.harness.commit((tx) => tx.entry(id as EntryId), zorro.ctx);
    const message = entry?.conversationId === conversation.id ? toMessage(entry) : undefined;
    if (!message || goneFrom(await marksOf(conversation))(id)) throw new ChatError(404, "No such message");
    return message;
  }

  /** Accepts a message. A repeat of the request changes nothing and gets the same answer, also after a restart. */
  async function send(input: SendInput): Promise<Accepted> {
    const conversation = await openToWrite(input.thread);
    const id = threadId(conversation);
    const { id: requestId } = input;
    const clientId = clientIdFrom(requestId);
    const digest = digestOf(input);
    const accepted = (submission: number): Accepted => ({
      status: "accepted",
      thread: id,
      submission: String(submission),
    });
    // First of all, as the quoted message or an attachment may be gone by the time a request is repeated.
    if (requestId !== undefined) {
      const known = await zorro.harness.commit(
        (tx) => acceptedAs(tx, conversation.id, requestId, digest),
        zorro.ctx,
      );
      if (known !== undefined) return accepted(known);
    }
    let replyTo: ChatMessage["replyTo"];
    if (input.replyTo !== undefined) {
      const quoted = await find(conversation, input.replyTo);
      if (isGone(await marksOf(conversation), input.replyTo))
        throw new ChatError(409, "Zorro can no longer see that message");
      replyTo = { id: quoted.id, role: quoted.role, text: excerpt(quoted.text, 300) };
    }
    const base = zorro.message(input.text, "owner");
    const author = replyTo?.role === "owner" ? "their own message" : "your message";
    const content = [
      { type: "text" as const, text: String(base.content) },
      ...(replyTo ? [{ type: "text" as const, text: `${QUOTE}${author}: "${replyTo.text}"]` }] : []),
      ...(await input.media()),
    ];
    const want = await staleAgent(conversation);
    const submission = await zorro.harness.commit(async (tx): Promise<number> => {
      if (requestId !== undefined) {
        // A repeat may have been accepted while this one was being prepared.
        const known = await acceptedAs(tx, conversation.id, requestId, digest);
        if (known !== undefined) return known;
        const { receipts } = await tx.doc(Receipts, conversation.id);
        receipts.push({ id: requestId, digest });
        if (receipts.length > KEEP_RECEIPTS) receipts.splice(0, receipts.length - KEEP_RECEIPTS);
      }
      let named: { thread: Thread; provisional: boolean } | undefined;
      if (id !== MAIN) {
        const thread = (await tx.doc(Threads)).threads[id];
        if (!thread || thread.deleted) throw new ChatError(404, "No such thread");
        if (!thread.title) {
          const { title, provisional } = firstTitle(input.text);
          thread.title = title;
          if (title) named = { thread, provisional };
        }
        thread.archived = false;
        if (want) await followMain(tx, conversation.id, want);
      }
      const admitted = await conversation.admit(tx, {
        ...base,
        content: content.length > 1 ? content : base.content,
        entry: {
          kind: base.entry!.kind,
          data: {
            ...(base.entry!.data as JsonObject),
            // Tells what the owner wrote in the app from what a channel passed on in their name: see transcripts.ts.
            via: APP,
            // Only `toItem` reads it, for the owner's pages.
            ...(clientId ? { clientId } : {}),
            ...(replyTo ? { replyTo } : {}),
            ...(input.attachments.length ? { attachments: input.attachments } : {}),
          },
        },
        whenBusy: "steer",
        ...(requestId === undefined ? {} : { requestId }),
      });
      if (named) named.thread.auto = { from: admitted, provisional: named.provisional };
      return admitted;
    }, zorro.ctx);
    return accepted(submission);
  }

  /** How far Zorro is with a message that was accepted under this request id. */
  async function sendStatus(thread: string | undefined, id: string): Promise<SendStatus> {
    const conversation = await open(thread);
    const record = await zorro.harness.commit((tx) => tx.submissionByRequest(conversation.id, id), zorro.ctx);
    if (!record) throw new ChatError(404, "No message was accepted with that id");
    const { status, reason, entry, answer } = record;
    const state =
      status === "queued" || status === "done"
        ? status
        : status === "placed"
          ? "working"
          : reason === "aborted"
            ? "stopped"
            : "failed";
    return {
      state,
      finished: state !== "queued" && state !== "working",
      ...(entry === undefined ? {} : { message: String(entry) }),
      ...(answer === undefined ? {} : { answer: String(answer) }),
    };
  }

  /** Changes marks, and what Zorro was told about them. The note takes the place of the one before it. */
  async function note(
    conversation: Conversation,
    { key, about, text }: { key: string; about: number; text: string | undefined },
    change: (marks: MarksState) => void,
  ) {
    const { harness, ctx } = zorro;
    const previousId = (await marksOf(conversation))?.notes[key];
    const previous =
      previousId === undefined ? undefined : await harness.submission(previousId as SubmissionId, ctx);
    // Withdrawn if it still waits for Zorro to finish a step; otherwise it is in the context and gets omitted.
    await previous?.abort(ctx);
    const placed = (await previous?.status(ctx))?.entry;
    await harness.commit(async (tx) => {
      const marks = await tx.doc(Marks, conversation.id);
      change(marks);
      delete marks.notes[key];
      if (text === undefined && placed === undefined) return;
      const data: NoteData = { about, key };
      const id = await conversation.admit(tx, {
        type: "write",
        entry: {
          kind: NOTE,
          data,
          ...(text === undefined
            ? {}
            : { model: [{ role: "user" as const, content: text, timestamp: Date.now() }] }),
          ...(placed === undefined ? {} : { edits: [{ target: placed, action: "omit" as const }] }),
        },
      });
      if (text !== undefined) marks.notes[key] = id;
    }, ctx);
  }

  const visible = async (conversation: Conversation, id: number) => {
    const message = await find(conversation, id);
    if (isGone(await marksOf(conversation), id))
      throw new ChatError(409, "Zorro cannot see that message. Show it first.");
    return message;
  };

  const react = (thread: string | undefined, id: number, emoji: string | undefined) =>
    inLine(async () => {
      const conversation = await openToWrite(thread);
      const message = await visible(conversation, id);
      const whose = message.role === "zorro" ? "your message" : "their own message";
      const text = emoji && `[${owner} reacted ${emoji} to ${whose}: "${excerpt(message.text, 160)}"]`;
      await note(conversation, { key: `reaction:${id}`, about: id, text: text || undefined }, (marks) => {
        if (emoji) marks.reactions[id] = emoji;
        else delete marks.reactions[id];
      });
    });

  const check = (thread: string | undefined, id: number, index: number, checked: boolean) =>
    inLine(async () => {
      const conversation = await openToWrite(thread);
      const message = await visible(conversation, id);
      const item = message.role === "zorro" ? checklist(message.text)[index] : undefined;
      if (!item) throw new ChatError(404, "No such item");
      const text =
        checked === item.checked
          ? undefined
          : `[${owner} ${checked ? "ticked" : "unticked"} "${excerpt(item.label, 160)}" in your checklist]`;
      await note(conversation, { key: `check:${id}:${index}`, about: id, text }, (marks) => {
        marks.checks[id] ??= {};
        marks.checks[id][index] = checked;
      });
    });

  /**
   * Deletes a message, or hides it from Zorro and shows it again. `turn` takes along everything up to the owner's next
   * message. Whatever carries the words goes too: quotes, notes about it, and a summary made while it was in context.
   * Deleting also takes away a title Zorro made from it. Hiding does not, as the owner still sees the message.
   * `show` does not bring such a summary back: nothing records which messages went into its words, so it could repeat
   * another one that is gone.
   */
  const changeContext = (
    thread: string | undefined,
    id: number,
    { action, turn, stop }: { action: ContextChange["action"]; turn: boolean; stop: boolean },
  ) =>
    inLine(async () => {
      const conversation = await open(thread);
      const message = await find(conversation, id);
      if (turn && message.role !== "owner") throw new ChatError(400, "Only your own message starts a turn");
      if (stop) await conversation.abort(zorro.ctx);

      const changed = await commitWithoutPending(zorro, async (tx) => {
        const live = await tx.doc(LiveDoc, conversation.id);
        // A running request has the message in it already, and could still repeat it.
        if (live.run) throw new ChatError(409, "Zorro is working. Stop first.");
        const marks = await tx.doc(Marks, conversation.id);
        const head = await tx.latestHeadMarker(conversation.id);
        const start = head ? Number(head.head) : 0;

        // Showing one message of a hidden turn shows the whole turn. Its groups are only left out of a copy here: the
        // marks may not change until nothing is pending.
        const groups =
          action === "show" ? Object.entries(marks.hidden).filter(([, group]) => group.includes(id)) : [];
        const hidden = { ...marks.hidden };
        for (const [key] of groups) delete hidden[key];
        const alreadyGone = skipIn({ ...marks, hidden }, true);
        // Not what was deleted since, nor what was also hidden on its own.
        const shown = new Set(
          groups.flatMap(([, group]) => [...group]).filter((other) => !alreadyGone(other)),
        );
        const targets = action === "show" ? [...shown] : [id];
        if (!targets.length) return [];
        if (turn && action !== "show")
          for await (const entry of scan(tx, conversation.id, id + 1)) {
            if (toMessage(entry)?.role === "owner") break;
            const role = entry.model?.[0]?.role;
            if (role === "assistant" || role === "toolResult") targets.push(entry.id);
          }
        const chosen = new Set(targets);
        // A note that waits has no entry yet, so no edit can take it out.
        const pending = await pendingIn(
          tx,
          conversation.id,
          (kind, data) =>
            action !== "show" && kind === NOTE && chosen.has((data as NoteData | undefined)?.about ?? 0),
        );
        if (pending.length) return pending;
        const edits: ContextEdit[] = [];

        if (action === "show") {
          for (const [key] of groups) delete marks.hidden[key];
          for (const target of targets) {
            const entry = await tx.entry(target as EntryId);
            if (entry?.model)
              edits.push({ target: entry.id, action: "replace", messages: withoutQuote(entry, alreadyGone) });
          }
          const notes = new Map<string, EntryRecord>();
          for await (const entry of scan(tx, conversation.id, Math.max(start, id + 1))) {
            const data = entry.data as (NoteData & { replyTo?: { id: string } }) | undefined;
            if (entry.kind === NOTE && data && chosen.has(data.about)) {
              if (entry.model) notes.set(data.key, entry);
            } else if (data?.replyTo && chosen.has(Number(data.replyTo.id)) && !alreadyGone(entry.id))
              edits.push({ target: entry.id, action: "replace", messages: withoutQuote(entry, alreadyGone) });
          }
          for (const [key, entry] of notes)
            if (marks.notes[key] !== undefined)
              edits.push({ target: entry.id, action: "replace", messages: entry.model! });
        } else {
          for (const target of targets)
            if (target >= start) edits.push({ target: target as EntryId, action: "omit" });
          if (head && CompactionEntry.is(head) && targets.some((target) => target < start))
            edits.push({ target: head.id, action: "omit" });
          const gone = (other: number) => chosen.has(other) || alreadyGone(other);
          for await (const entry of scan(tx, conversation.id, Math.max(start, id + 1))) {
            const data = entry.data as (NoteData & { replyTo?: { id: string } }) | undefined;
            if (entry.kind === NOTE && data && chosen.has(data.about))
              edits.push({ target: entry.id, action: "omit" });
            else if (data?.replyTo && chosen.has(Number(data.replyTo.id)) && !gone(entry.id))
              edits.push({ target: entry.id, action: "replace", messages: withoutQuote(entry, gone) });
          }
          if (action === "hide") {
            // Hiding only the message again keeps what was hidden with it.
            const together = new Set([...(marks.hidden[id] ?? []), ...targets]);
            marks.hidden[id] = [...together].filter((other) => !marks.deleted[other]);
          } else {
            for (const target of targets) {
              marks.deleted[target] = true;
              delete marks.reactions[target];
              delete marks.checks[target];
              // Keys are `reaction:<id>` and `check:<id>:<index>`.
              for (const key of Object.keys(marks.notes))
                if (key.split(":")[1] === String(target)) delete marks.notes[key];
            }
            // The rest of a hidden turn stays hidden, also without the message it was hidden by.
            for (const [key, group] of Object.entries(marks.hidden)) {
              const rest = group.filter((other) => !chosen.has(other));
              if (!rest.length) delete marks.hidden[key];
              else if (rest.length < group.length) marks.hidden[key] = rest;
            }
            // In this commit, so nobody sees the name without its message, and `finishTitle` finds nothing to do.
            await dropTitle(tx, conversation.id, targets);
          }
        }
        if (action !== "show" && conversation.id === zorro.main.id)
          await zorro.services.forgetSkillSources?.(
            tx,
            targets.map((target) => `chat:${target}`),
          );
        const data: ContextChange = { action, targets };
        await conversation.admit(tx, {
          type: "write",
          entry: { kind: CONTEXT_CHANGE, data, ...(edits.length ? { edits } : {}) },
        });
        return [];
      });
      if (!changed)
        throw new ChatError(409, "Something made from that message could not be stopped. Try again.");
    });

  /**
   * Whether there was anything to summarise. Resolves once the summary is made: `queued` when Zorro is working, as it
   * then only takes the place of the messages at the next step, or never if they change before that.
   */
  async function compact(
    thread: string | undefined,
    instructions: string | undefined,
  ): Promise<boolean | "queued"> {
    const { harness, ctx } = zorro;
    const conversation = await openToWrite(thread);
    const task = await conversation.compact(instructions, ctx);
    const { outcome } = (await harness.waitForTask(task, ctx)).state;
    if (outcome.status === "completed") {
      const { submissionId, entryId } = outcome.result;
      if (submissionId === undefined) return entryId !== undefined;
      const summary = await (await harness.submission(submissionId, ctx))?.status(ctx);
      if (summary?.status === "queued") return "queued";
      if (summary?.entry === undefined)
        throw new ChatError(409, "The chat changed meanwhile, so the summary was dropped");
      return true;
    }
    if (outcome.status === "aborted") throw new ChatError(409, "Stopped");
    throw new ChatError(
      502,
      outcome.status === "orphaned" ? "Could not summarise" : `Could not summarise: ${outcome.error.message}`,
    );
  }

  async function all(): Promise<Conversation[]> {
    const conversations = await Promise.all(
      [...known].map((id) => zorro.harness.conversation(id as ConversationId, zorro.ctx)),
    );
    return [zorro.main, ...conversations.flatMap((conversation) => (conversation ? [conversation] : []))];
  }

  return {
    start,
    stop,
    open,
    openToWrite,
    create,
    channel,
    branch,
    branchPoint,
    update,
    markRead,
    list,
    listCache,
    page,
    search,
    settleTitle,
    titleForZorro,
    chatsForZorro,
    send,
    sendStatus,
    react,
    check,
    changeContext,
    compact,
    all,
    marks: async (conversation: Conversation) => marksView(await marksOf(conversation)),
    threadId,
    /** Whether this is a thread besides the main chat. */
    isThread: (id: number) => known.has(id),
    forClient: async (conversation: Conversation, item: ChatItem) =>
      withoutLostQuote(item, goneFrom(await marksOf(conversation))),
  };
}
export type ThreadStore = ReturnType<typeof createThreads>;
