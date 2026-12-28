/** Long-term memory in Hindsight: learns from what the owner writes, and recalls before each reply. */
import type { Message } from "@earendil-works/pi-ai";
import {
  defineDoc,
  defineTool,
  type EntryRecord,
  GenerationTask,
  hook,
  LiveDoc,
  section,
} from "@earendil-works/pi-durable";
import { arr, obj, str } from "@earendil-works/pi-schema";
import { type Plugin, say } from "../../src/plugin.ts";
import { Hindsight, type Memory } from "./hindsight.ts";

declare module "../../src/plugin.ts" {
  interface Services {
    recall(query: string): Promise<string>;
  }
}

/** Last chat entry Hindsight has learned from. */
const Learned = defineDoc<{ upTo?: number }>({
  kind: "zorro.memory",
  version: 1,
  scope: "session",
  initial: () => ({}),
  checkpointWhen: () => true,
});

type OwnerMessage = { id: string; text: string; at: number };

/** What the owner wrote, with Zorro's last words before a short reply. Leaves out turns where they asked to forget. */
export function toLearn(entries: readonly EntryRecord[]): OwnerMessage[] {
  const out: OwnerMessage[] = [];
  let before = "";
  for (const entry of entries) {
    const data = entry.data as { text: string; source: string; at: number } | undefined;
    if (entry.kind === "zorro.message" && data?.source === "owner")
      out.push({
        id: String(entry.id),
        at: data.at,
        text:
          data.text.length < 120 && before ? `(Zorro had just said: "${before}")\n${data.text}` : data.text,
      });
    const message = entry.model?.[0];
    if (message?.role !== "assistant") continue;
    if (message.content.some((part) => part.type === "toolCall" && part.name === "memory_forget")) out.pop();
    const text = message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join(" ");
    if (text) before = text.slice(-300);
  }
  return out;
}

const plugin: Plugin = (zorro, options) => {
  const owner = zorro.config.owner;
  const log = (message: string) => zorro.log("memory", message);
  const hindsight = new Hindsight(zorro.config, zorro.home, Number(options.port ?? 7801), log);
  let ready = false;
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
    if ((await harness.snapshot(LiveDoc, main.id, ctx))?.run) return;
    const upTo = (await harness.snapshot(Learned, ctx))?.upTo;
    const page = await main.entries(
      { order: "ascending", ...(upTo ? { minEntryId: upTo as EntryRecord["id"] } : {}) },
      200,
      undefined,
      ctx,
    );
    const fresh = page.items.filter((entry) => entry.id !== upTo);
    const last = fresh.at(-1);
    if (!last) return;
    const messages = toLearn(fresh);
    if (messages.length)
      await hindsight.retain(
        `chat-${messages[0]!.id}`,
        messages.map((m) => `${owner}: ${m.text}`).join("\n\n"),
        messages[0]!.at,
        owner,
      );
    await harness.commit(async (tx) => {
      (await tx.doc(Learned)).upTo = last.id;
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
    timer = setTimeout(loop, ready ? 20_000 : 3_000);
  };

  const lines = (found: Memory[]) => found.map((memory) => `- ${memory.text}`).join("\n");
  const recall = async (query: string) => (ready ? lines(await hindsight.recall(query, 1_500, 15_000)) : "");
  zorro.services.recall = recall;

  // One recall per owner message, so every request of a run sends the same text.
  let cached: { key: string; text: Promise<string> } | undefined;
  const recallFor = (key: string, query: string) => {
    if (cached?.key !== key)
      cached = {
        key,
        text: recall(query).catch((error) => {
          log(`recall failed: ${error}`);
          return "";
        }),
      };
    return cached.text;
  };

  return {
    extension: {
      sections: [
        section("memory", () =>
          [
            `You have long-term memory of ${owner}. It learns from what they write, by itself, shortly after each chat.`,
            "What seems relevant comes along with their message in <memory>. Use it naturally, without announcing it. What they say now beats what memory says.",
            "Use memory_search to look further. When they ask you to forget something, find it with memory_search and pass every matching id to memory_forget.",
          ].join("\n"),
        ),
      ],
      tools: [
        defineTool({
          name: "memory_search",
          description: `Search long-term memory about ${owner}. Returns facts with their ids.`,
          parameters: obj({ query: str() }),
          execute: async ({ query }) => {
            if (!ready) return { ...say("Long-term memory is offline right now."), isError: true };
            // Raw facts only: those are what memory_forget can remove; summaries follow from them.
            const found = await hindsight.recall(query, 3_000, 30_000, ["world", "experience"]);
            return say(found.map((m) => `${m.id}: ${m.text}`).join("\n") || "Nothing found.");
          },
        }),
        defineTool({
          name: "memory_forget",
          description: "Forget facts for good, by the ids memory_search returned.",
          parameters: obj({ ids: arr(str()) }),
          execute: async ({ ids }) => {
            await hindsight.forget(ids);
            cached = undefined;
            return say(`Forgot ${ids.length} fact(s).`);
          },
        }),
      ],
      hooks: [
        hook(GenerationTask, {
          beforeRequest: async ({ messages }, api) => {
            if (api.conversationId !== zorro.main.id) return undefined;
            const at = messages.findLastIndex((message) => message.role === "user");
            const message = messages[at] as Extract<Message, { role: "user" }> | undefined;
            if (!message) return undefined;
            const parts =
              typeof message.content === "string"
                ? [{ type: "text" as const, text: message.content }]
                : [...message.content];
            const query = parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join(" ");
            const text = await recallFor(`${message.timestamp}:${query}`, query);
            if (!text) return undefined;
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
    start() {
      hindsight.run();
      void loop();
    },
    async stop() {
      clearTimeout(timer);
      await hindsight.stop();
    },
  };
};
export default plugin;
