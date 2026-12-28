/** Long-term memory in Hindsight: learns from what the owner writes, and recalls before each reply. */
import { isDeepStrictEqual } from "node:util";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  type ConversationId,
  type Cursor,
  defineDoc,
  defineTool,
  type EntryRecord,
  GenerationTask,
  hook,
  LiveDoc,
  section,
} from "@earendil-works/pi-durable";
import { arr, bool, obj, opt, str } from "@earendil-works/pi-schema";
import { type Plugin, say } from "../../src/plugin.ts";
import { Hindsight, type Memory } from "./hindsight.ts";
import { FACTS, knowledgeRoutes, REMAINS } from "./manage.ts";
import { answersWithSecret, hasSecret, ownWords, retracts, sensitive } from "./screen.ts";

declare module "../../src/plugin.ts" {
  interface Services {
    recall(query: string): Promise<string>;
  }
}

/** Last chat entry Hindsight has learned from. */
const Learned = defineDoc<{ upTo?: number; before?: string; pendingThrough?: number }>({
  kind: "zorro.memory",
  version: 1,
  scope: "session",
  initial: () => ({}),
  checkpointWhen: () => true,
});

/** Chats whose latest recall is kept. One that drops out costs another lookup if its run goes on. */
const MAX_RECALLED = 32;

type OwnerMessage = { id: string; text: string; at: number };

const spoken = (message: AssistantMessage) =>
  message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join(" ");

const ownerMessage = (entry: EntryRecord) => {
  const data = entry.data as { text: string; source: string; at: number } | undefined;
  return entry.kind === "zorro.message" && data?.source === "owner" ? data : undefined;
};

/**
 * What the owner wrote, with Zorro's last words before a short reply. Leaves out secrets, other people's words, what
 * the owner does not want kept, and turns where they asked to forget.
 */
function learningBatch(entries: readonly EntryRecord[], before = "") {
  const out: OwnerMessage[] = [];
  let ownerIndex: number | undefined;
  let forgetting = false;
  if (sensitive(before)) before = "";
  for (const entry of entries) {
    const data = ownerMessage(entry);
    if (data) {
      const text = ownWords(data.text);
      const context = data.text.length < 120 ? before : "";
      // Zorro's answer can repeat what is left out here, so it is not used as context either.
      forgetting = !text || sensitive(text) || (context !== "" && answersWithSecret(context, text));
      if (forgetting) {
        if (ownerIndex !== undefined && retracts(text)) out.splice(ownerIndex, 1);
        ownerIndex = undefined;
        before = "";
      } else {
        ownerIndex = out.length;
        out.push({
          id: String(entry.id),
          at: data.at,
          text: context ? `(Zorro had just said: "${context}")\n${text}` : text,
        });
      }
    }
    const message = entry.model?.[0];
    if (message?.role !== "assistant") continue;
    if (message.content.some((part) => part.type === "toolCall" && part.name === "memory_forget")) {
      if (ownerIndex !== undefined) out.splice(ownerIndex, 1);
      ownerIndex = undefined;
      forgetting = true;
      before = "";
    }
    if (forgetting) continue;
    const text = spoken(message);
    if (text) before = sensitive(text) ? "" : text.slice(-300);
  }
  return { messages: out, before };
}

export function toLearn(entries: readonly EntryRecord[]): OwnerMessage[] {
  return learningBatch(entries).messages;
}

const plugin: Plugin = (zorro, options) => {
  const owner = zorro.config.owner;
  const log = (message: string) => zorro.log("memory", message);
  const port = Number(options.port ?? 7801);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || port === zorro.config.port)
    throw new Error("memory.port must be between 1 and 65535 and different from the chat port.");
  const hindsight = new Hindsight(zorro.config, zorro.home, port, log);
  let ready = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let learning: Promise<void> | undefined;

  /** Learns everything new, once the chat is quiet. Nothing is lost while Hindsight is down: the next pass catches up. */
  const learn = async () => {
    const { harness, main, ctx } = zorro;
    if (!(await hindsight.up())) {
      if (ready) log("Hindsight is down");
      ready = false;
      return;
    }
    if (!ready) {
      await hindsight.setup(owner);
      ready = true;
      log("ready");
    }
    const maxEntryId = await harness.commit(async (tx) => {
      if ((await tx.doc(LiveDoc, main.id)).run) return undefined;
      return tx.latestEntryId(main.id);
    }, ctx);
    if (stopped || maxEntryId === undefined) return;
    const learned = await harness.snapshot(Learned, ctx);
    const upTo = learned?.upTo as EntryRecord["id"] | undefined;
    const query = {
      order: "ascending" as const,
      minEntryId: upTo,
      maxEntryId: (learned?.pendingThrough as EntryRecord["id"] | undefined) ?? maxEntryId,
    };
    const fresh: EntryRecord[] = [];
    let cursor: Cursor | undefined;
    // Finish the last turn in the batch so a later forget call can still exclude its owner message.
    do {
      const page = await main.entries(query, 200, cursor, ctx);
      const boundary =
        cursor && !learned?.pendingThrough ? page.items.findIndex((entry) => ownerMessage(entry)) : -1;
      const items = boundary === -1 ? page.items : page.items.slice(0, boundary);
      fresh.push(...items.filter((entry) => entry.id !== upTo));
      cursor = boundary === -1 ? page.next : undefined;
    } while (cursor && !stopped);
    const last = fresh.at(-1);
    if (stopped || !last) return;
    const { messages, before } = learningBatch(fresh, learned?.before);
    if (messages.length) {
      await harness.commit(async (tx) => {
        (await tx.doc(Learned)).pendingThrough = last.id;
      }, ctx);
      await hindsight.retain(
        `chat-${messages[0]!.id}`,
        messages.map((m) => `${owner}: ${m.text}`).join("\n\n"),
        messages[0]!.at,
        owner,
      );
    }
    await harness.commit(async (tx) => {
      const progress = await tx.doc(Learned);
      progress.upTo = last.id;
      progress.before = before;
      delete progress.pendingThrough;
    }, ctx);
    if (messages.length) log(`learned from ${messages.length} message(s)`);
  };
  const pass = (): Promise<void> => {
    learning ??= learn()
      .catch((error) => log(String(error)))
      .finally(() => {
        learning = undefined;
      });
    return learning;
  };
  const loop = async () => {
    await pass();
    if (!stopped) timer = setTimeout(loop, ready ? 20_000 : 3_000);
  };

  /** Facts for the model. One that holds a secret from before screening is only shown to the owner, on /knowledge. */
  const lines = (found: Memory[], prefix: (memory: Memory) => string) =>
    found
      .filter(({ text }) => !hasSecret(text))
      .map((memory) => {
        const said = memory.mentioned_at ? ` (said ${memory.mentioned_at.slice(0, 10)})` : "";
        return `${prefix(memory)}${memory.text}${said}`;
      })
      .join("\n");
  const recall = async (query: string) =>
    ready && !hasSecret(query) ? lines(await hindsight.recall(query, 1_500, 15_000), () => "- ") : "";
  zorro.services.recall = recall;

  /** The facts the owner was last asked about, and their newest message at that moment. */
  let offered: { ids: ReadonlySet<string>; after: EntryRecord["id"] } | undefined;
  const newestOwnerEntry = async () => {
    const page = await zorro.main.entries({ order: "descending" }, 200, undefined, zorro.ctx);
    return page.items.find((entry) => ownerMessage(entry))?.id;
  };

  /** Whether the owner chats here: the main chat, or one of their threads when the chat plugin is on. */
  const isOwnerChat = async (id: ConversationId) =>
    id === zorro.main.id || ((await zorro.services.threads?.()) ?? []).some((thread) => thread.id === id);

  /** The newest message the owner gave the run under way. Input from anything else does not count. */
  const ownerInput = (conversationId: ConversationId) =>
    zorro.harness.commit(async (tx) => {
      const { run } = await tx.doc(LiveDoc, conversationId);
      for (const id of [...(run?.inputs ?? [])].reverse()) {
        const entryId = (await tx.submission(id))?.entry;
        const entry = entryId === undefined ? undefined : await tx.entry(entryId);
        if (entry && ownerMessage(entry)) return entry;
      }
      return undefined;
    }, zorro.ctx);

  /** What to look up for an owner message: their own words, or nothing when Hindsight must not see them. */
  const queryFor = (text: string, before: string) => {
    const query = ownWords(text).trim();
    const secret = sensitive(query) || (text.length < 120 && answersWithSecret(before, query));
    return secret ? "" : query;
  };

  // One recall per owner message, so every request of a run sends the same text. Holds the latest of each chat.
  const recalled = new Map<ConversationId, { entry: EntryRecord["id"]; text: Promise<string> }>();
  const recallFor = (chat: ConversationId, entry: EntryRecord["id"], query: string) => {
    let found = recalled.get(chat);
    if (found?.entry !== entry)
      found = {
        entry,
        text: recall(query).catch((error) => {
          log(`recall failed: ${error}`);
          return "";
        }),
      };
    // Setting it anew keeps the chats in order of use, so the one that goes is the one idle for longest.
    recalled.delete(chat);
    recalled.set(chat, found);
    if (recalled.size > MAX_RECALLED) recalled.delete(recalled.keys().next().value!);
    return found.text;
  };

  return {
    extension: {
      sections: [
        section("memory", () =>
          [
            `You have long-term memory of ${owner}. It learns from what they write, by itself, shortly after each chat.`,
            "What seems relevant comes along with their message in <memory>. Use it naturally, without announcing it. What they say now beats what memory says.",
            "A plan or appointment whose date has passed is not upcoming, and the date alone does not show that it happened.",
            "Use memory_search to look further. When they ask you to forget something, find it with memory_search and pass every matching id to memory_forget. It forgets only after they have seen the facts and said yes in a new message.",
            `Learning happens later, so do not say something is saved. ${owner} can see, add, correct and forget facts at /knowledge.`,
          ].join("\n"),
        ),
      ],
      tools: [
        defineTool({
          name: "memory_search",
          description: `Search long-term memory about ${owner}. Returns facts with their ids.`,
          parameters: obj({ query: str() }),
          replay: "safe",
          execute: async ({ query }) => {
            if (!ready) return { ...say("Long-term memory is offline right now."), isError: true };
            // Raw facts only: those are what memory_forget can remove; summaries follow from them.
            if (hasSecret(query)) return say("Search for the topic instead of the secret itself.");
            const found = await hindsight.recall(query, 3_000, 30_000, FACTS);
            return say(lines(found, ({ id }) => `${id}: `) || "Nothing found.");
          },
        }),
        defineTool({
          name: "memory_forget",
          description:
            "Forget facts, by the ids memory_search returned. The first call only announces them. Call again with confirmed after the owner has answered yes.",
          parameters: obj({
            ids: arr(str()),
            confirmed: opt(
              bool({ description: "The owner saw these facts and said yes in a later message" }),
            ),
          }),
          replay: "unsafe",
          execute: async ({ ids, confirmed }, api) => {
            if (api.conversationId !== zorro.main.id)
              return { ...say("Only the owner's chat can forget facts."), isError: true };
            if (!ready)
              return { ...say("Long-term memory is offline. Nothing was forgotten."), isError: true };
            const unique = [...new Set(ids)];
            if (!unique.length) return { ...say("No ids given. Nothing was forgotten."), isError: true };
            const newest = await newestOwnerEntry();
            const agreed =
              confirmed === true &&
              newest !== undefined &&
              offered !== undefined &&
              newest > offered.after &&
              unique.every((id) => offered?.ids.has(id));
            if (!agreed) {
              offered = newest === undefined ? undefined : { ids: new Set(unique), after: newest };
              return say(
                `Nothing is forgotten yet. Tell ${owner} exactly which ${unique.length} fact(s) would go and that this remains: ${REMAINS} Ask for a clear yes. When they have given it, call memory_forget again with the same ids and confirmed: true.`,
              );
            }
            try {
              await hindsight.forget(unique);
            } finally {
              recalled.clear();
            }
            offered = undefined;
            return say(`Forgot ${unique.length} fact(s). ${REMAINS}`);
          },
        }),
      ],
      hooks: [
        hook(GenerationTask, {
          beforeRequest: async ({ messages }, api) => {
            if (!(await isOwnerChat(api.conversationId))) return undefined;
            const entry = await ownerInput(api.conversationId);
            const input = entry?.model?.[0];
            if (!entry || !input) return undefined;
            // Messages placed together share a timestamp, so the content decides. A compacted one is not there.
            const at = messages.findLastIndex(
              (message) => message.timestamp === input.timestamp && isDeepStrictEqual(message, input),
            );
            const message = messages[at];
            if (message?.role !== "user") return undefined;
            const said = messages.slice(0, at).findLast((earlier) => earlier.role === "assistant");
            const before = said ? spoken(said).slice(-300) : "";
            // The entry has the owner's words alone, without the time, quoted messages and attachments around them.
            const query = queryFor(ownerMessage(entry)!.text, before);
            const text = query && (await recallFor(api.conversationId, entry.id, query));
            if (!text) return undefined;
            const parts =
              typeof message.content === "string"
                ? [{ type: "text" as const, text: message.content }]
                : message.content;
            const next = [...messages];
            next[at] = {
              ...message,
              content: [...parts, { type: "text", text: `\n<memory>\n${text}\n</memory>` }],
            };
            return { messages: next };
          },
        }),
      ],
    },
    routes: knowledgeRoutes({
      hindsight,
      owner,
      ready: () => ready,
      changed: () => recalled.clear(),
      log,
    }),
    start() {
      hindsight.run();
      void loop();
    },
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await hindsight.stop();
      await learning;
    },
  };
};
export default plugin;
