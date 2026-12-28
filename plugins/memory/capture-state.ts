/**
 * How far learning has got in each of the owner's chats, when the next part is due, and where the owner paused it. Holds
 * entry ids and times only, never words.
 */
import { type Conversation, type ConversationId, defineDoc, type Tx } from "@earendil-works/pi-durable";
import type { PluginParts, Zorro } from "../../src/plugin.ts";
import { Threads } from "../chat/threads.ts";

/** Why a chat is due: it went quiet, it goes on without a break, its context was summarised, or a try failed. */
export type Reason = "quiet" | "long" | "compaction" | "retry";

/** What the owner wrote after `upTo`. */
type Waiting = {
  /** Last entry that was looked at. */
  through: number;
  first: number;
  firstAt: number;
  lastAt: number;
};

export type Position = {
  /** Last entry that is done. */
  upTo?: number;
  /** A batch being handed over: its last entry and its document. A retry hands over the same document again. */
  pendingThrough?: number;
  document?: string;
  waiting?: Waiting;
  dueAt?: number;
  reason?: Reason;
  /** Failures in a row. */
  attempts?: number;
  /** The owner paused learning from this chat. */
  paused?: boolean;
  /** When it was resumed. A message sent earlier stays out, also when it only reaches the chat later. */
  since?: number;
};

/** The main chat's position is at the top, where it was before threads were learned from. */
type State = Position & {
  /** The end of Zorro's last answer. Earlier versions kept it here; it is removed at the next start. */
  before?: string;
  threads?: Record<string, Position>;
  /** The newest entry when threads began to be learned from. What the owner wrote in them until then stays out. */
  threadsFrom?: number;
  /** The same as `paused` and `since`, for every chat. */
  allPaused?: boolean;
  allSince?: number;
  /** Everything from before an upgrade was skipped, which happens once in the life of a home. */
  startedFromNow?: true;
};

export const Learned = defineDoc<State>({
  kind: "zorro.memory",
  version: 1,
  scope: "session",
  initial: () => ({}),
  checkpointWhen: () => true,
});

/** Everything up to `through` is done, and nothing is under way. */
export function finish(position: Position, through: number) {
  position.upTo = Math.max(position.upTo ?? 0, through);
  delete position.pendingThrough;
  delete position.document;
  delete position.waiting;
  delete position.dueAt;
  delete position.reason;
  delete position.attempts;
}

const MAIN = "main";
const json = (value: unknown, status = 200) =>
  Response.json(value, { status, headers: { "cache-control": "no-store" } });

/** With `fromNow`, what is in the chats the first time stays out for good. */
export function createProgress(zorro: Zorro, now: () => number, fromNow = false) {
  /** The main chat, and the threads the owner has not deleted. */
  const chats = async (): Promise<Conversation[]> => (await zorro.services.threads?.()) ?? [zorro.main];
  const label = ({ id }: Conversation) => (id === zorro.main.id ? MAIN : String(id));

  /** Every chat there is, with the threads that have no position yet. */
  const everyId = async () => [
    Number(zorro.main.id),
    ...Object.keys((await zorro.harness.snapshot(Threads, zorro.ctx))?.threads ?? {}).map(Number),
  ];
  const newestOf = async (tx: Tx, ids: readonly number[]) => {
    let newest = 0;
    for (const id of ids) newest = Math.max(newest, (await tx.latestEntryId(id as ConversationId)) ?? 0);
    return newest;
  };

  /** The stored position of a chat, to be changed. Read back after it is added, so that the changes are recorded. */
  const own = (state: State, id: ConversationId): Position => {
    if (id === zorro.main.id) return state;
    state.threads ??= {};
    state.threads[id] ??= { upTo: state.threadsFrom ?? 0 };
    return state.threads[id]!;
  };

  const skip = async (tx: Tx, state: State, id: ConversationId) =>
    finish(own(state, id), await newestOf(tx, [id]));

  /** Learning goes on after what is in the chats now. What was sent before but arrives later stays out too. */
  const skipAll = async (tx: Tx, state: State, ids: readonly number[]) => {
    state.allSince = now();
    state.threadsFrom = await newestOf(tx, ids);
    for (const id of [Number(zorro.main.id), ...Object.keys(state.threads ?? {}).map(Number)])
      await skip(tx, state, id as ConversationId);
  };

  let begun: Promise<void> | undefined;
  /** Decides where learning begins, once and for all. The marker is stored together with the positions. */
  const begin = (): Promise<void> => {
    begun ??= everyId()
      .then((ids) =>
        zorro.harness.commit(async (tx) => {
          const state = await tx.doc(Learned);
          if (state.before !== undefined) delete state.before;
          if (fromNow && !state.startedFromNow) {
            state.startedFromNow = true;
            await skipAll(tx, state, ids);
          } else if (state.threadsFrom === undefined) state.threadsFrom = await newestOf(tx, ids);
        }, zorro.ctx),
      )
      .catch((error) => {
        begun = undefined;
        throw error;
      });
    return begun;
  };

  const read = async (): Promise<Readonly<State>> => (await zorro.harness.snapshot(Learned, zorro.ctx)) ?? {};

  const find = (state: Readonly<State>, id: ConversationId): Position =>
    id === zorro.main.id ? state : (state.threads?.[id] ?? { upTo: state.threadsFrom ?? 0 });

  /** Changes a chat's position. The change learns whether the owner has learning paused there. */
  const move = <T>(id: ConversationId, change: (position: Position, paused: boolean) => T): Promise<T> =>
    zorro.harness.commit(async (tx) => {
      const state = await tx.doc(Learned);
      const position = own(state, id);
      return change(position, state.allPaused === true || position.paused === true);
    }, zorro.ctx);

  /** Pauses or resumes one chat, or all of them. What was written until learning resumes is never learned. */
  const setEnabled = async (enabled: boolean, only?: ConversationId) => {
    await begin();
    const ids = await everyId();
    await zorro.harness.commit(async (tx) => {
      const state = await tx.doc(Learned);
      if (only !== undefined) {
        const position = own(state, only);
        if (!enabled) position.paused = true;
        else if (position.paused) {
          delete position.paused;
          position.since = now();
          await skip(tx, state, only);
        }
      } else if (!enabled) state.allPaused = true;
      else if (state.allPaused) {
        delete state.allPaused;
        await skipAll(tx, state, ids);
      }
    }, zorro.ctx);
  };

  const view = async () => {
    const state = await read();
    const titles = (await zorro.harness.snapshot(Threads, zorro.ctx))?.threads ?? {};
    return {
      enabled: !state.allPaused,
      threads: (await chats()).map((chat) => {
        const { paused, dueAt, reason } = find(state, chat.id);
        const id = label(chat);
        return {
          id,
          title: id === MAIN ? "Main chat" : titles[id]?.title || "Unnamed chat",
          enabled: !paused,
          ...(paused || state.allPaused || dueAt === undefined ? {} : { dueAt, reason }),
        };
      }),
    };
  };

  const routes: NonNullable<PluginParts["routes"]> = {
    "GET /memory/capture": async () => json(await view()),
    "POST /memory/capture": async (request) => {
      const body = (await request.json().catch(() => undefined)) as
        | { enabled?: unknown; id?: unknown }
        | null
        | undefined;
      if (typeof body?.enabled !== "boolean" || (body.id !== undefined && typeof body.id !== "string"))
        return json({ error: "Say whether Zorro should learn, and from which chat if not from all." }, 400);
      const chat =
        body.id === undefined ? undefined : (await chats()).find((other) => label(other) === body.id);
      if (body.id !== undefined && !chat) return json({ error: "No such chat" }, 404);
      await setEnabled(body.enabled, chat?.id);
      return json(await view());
    },
  };

  return { begin, chats, read, find, move, routes };
}
