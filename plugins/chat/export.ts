/** The owner's copy of their chats: every message the chat pages show, as one JSON file without the attachments. */
import { isDeepStrictEqual } from "node:util";
import type { ChatItem } from "../../src/history.ts";
import { PRIVATE_HEADERS, sendPrivateJson } from "../../src/http.ts";
import type { PluginParts } from "../../src/plugin.ts";
import { ChatError, type ThreadStore } from "./threads.ts";

/** Bytes of messages that one export holds. More is refused as a whole, never cut. */
const MAX_BYTES = 64 * 1024 * 1024;
const PAGE = 200;
const ATTEMPTS = 5;

/** Only these go into the file, in quotes too. What else a message has, like its `clientId`, is for the open pages. */
const FIELDS = [
  "exportedAt",
  "chats",
  "id",
  "title",
  "archived",
  "messages",
  "role",
  "text",
  "at",
  "attachments",
  "replyTo",
];
const toJson = (value: unknown) => JSON.stringify(value, FIELDS, 2);

class TooLarge extends Error {}

export type ExportStore = Pick<ThreadStore, "all" | "list" | "marks" | "open" | "page" | "threadId">;

export function exportRoutes(
  store: ExportStore,
  { maxBytes = MAX_BYTES }: { maxBytes?: number } = {},
): NonNullable<PluginParts["routes"]> {
  /** What the owner has deleted in each chat there is. `open` refuses a chat that was itself deleted. */
  const deletions = async () => {
    const found: Record<string, string[]> = {};
    for (const conversation of await store.all()) {
      const id = store.threadId(conversation);
      found[id] = (await store.marks(await store.open(id))).deleted;
    }
    return found;
  };

  const read = async (signal: AbortSignal): Promise<string> => {
    let left = maxBytes;
    const chats: { id: string; title: string; archived: boolean; messages: ChatItem[] }[] = [];
    for (const { id, title, archived } of await store.list()) {
      const conversation = await store.open(id);
      /** Newest first, each in chat order. */
      const pages: ChatItem[][] = [];
      let before: number | undefined;
      do {
        signal.throwIfAborted();
        const { messages, older } = await store.page(conversation, PAGE, { before });
        left -= Buffer.byteLength(toJson(messages));
        if (left < 0) throw new TooLarge();
        pages.push(messages);
        before = older && messages[0] ? Number(messages[0].id) : undefined;
      } while (before !== undefined);
      chats.push({ id, title, archived, messages: pages.reverse().flat() });
    }
    return toJson({ exportedAt: new Date().toISOString(), chats });
  };

  /** Read again when something was deleted meanwhile, as it can be in a part that was read before. */
  const snapshot = async (signal: AbortSignal): Promise<string | undefined> => {
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      signal.throwIfAborted();
      try {
        const before = await deletions();
        const text = await read(signal);
        if (isDeepStrictEqual(before, await deletions())) return text;
      } catch (error) {
        // A chat that was deleted after it was listed.
        if (!(error instanceof ChatError && error.status === 404)) throw error;
      }
    }
    return undefined;
  };

  /** One export is read at a time, so that several requests do not hold as many copies while reading. */
  let last: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const result = last.then(work);
    last = result.catch(() => {});
    return result;
  };

  return {
    /** For the signed-in owner, like every route here: the app in front checks that. */
    "GET /threads/export": async ({ signal }) => {
      try {
        const text = await inTurn(() => snapshot(signal));
        if (text === undefined)
          return sendPrivateJson({ error: "The chats kept changing. Try the download again." }, 503);
        const day = new Date().toISOString().slice(0, 10);
        return new Response(text, {
          headers: {
            ...PRIVATE_HEADERS,
            "content-type": "application/json; charset=utf-8",
            "content-disposition": `attachment; filename="zorro-chats-${day}.json"`,
          },
        });
      } catch (error) {
        if (!(error instanceof TooLarge)) throw error;
        return sendPrivateJson(
          { error: "The chats are too large for one download. Nothing was downloaded." },
          413,
        );
      }
    },
  };
}
