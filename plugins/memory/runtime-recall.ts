/** Facts as the model gets them, and the ones that go along with each owner message. */
import type { ConversationId, EntryId } from "@earendil-works/pi-durable";
import type { Memory } from "./claims.ts";
import { cause, type NativeMemory } from "./native.ts";
import { cite } from "./retrieval.ts";
import { asData } from "./runtime-statements.ts";

/** Chats whose latest recall is kept. One that drops out costs another lookup if its run goes on. */
const MAX_RECALLED = 32;
export const RECALL = { tokens: 1_500, limit: 12 };

/** Where a fact is written down. It always has the exact URI, which memory_get takes. */
const source = (item: Memory) => {
  const citation = cite(item);
  return citation.includes(item.uri) ? citation : `${citation} ${item.uri}`;
};

/** One line per fact, with when it was said and where it is written down. */
export const factLines = (items: readonly Memory[], prefix: (item: Memory) => string) =>
  items
    .map((item) => {
      const said = item.mentioned_at ? ` (said ${item.mentioned_at.slice(0, 10)})` : "";
      return `${prefix(item)}${asData(item.text).replace(/\s+/g, " ")}${said} ${source(item)}`;
    })
    .join("\n");

export function createRecall(memory: NativeMemory, log: (message: string) => void) {
  // One lookup per owner message, so every request of a run sends the same text. Holds the latest of each chat.
  const recalled = new Map<ConversationId, { entry: EntryId; picked: Promise<Memory[]> }>();
  return {
    clear: () => recalled.clear(),
    /** The lines for this message. A fact that was corrected, edited or forgotten since the lookup is not among them. */
    async for(chat: ConversationId, entry: EntryId, query: string): Promise<string> {
      for (let attempt = 0; ; attempt++) {
        let found = recalled.get(chat);
        if (found?.entry !== entry)
          found = {
            entry,
            picked: memory.search([query], RECALL).catch((error) => {
              log(`recall failed: ${cause(error)}`);
              return [];
            }),
          };
        // Setting it anew keeps the chats in order of use, so the one that goes is the one idle for longest.
        recalled.delete(chat);
        recalled.set(chat, found);
        if (recalled.size > MAX_RECALLED) recalled.delete(recalled.keys().next().value!);
        const picked = await found.picked;
        const current = await memory.current(picked);
        if (current.length === picked.length || attempt) return factLines(current, () => "- ");
        if (recalled.get(chat) === found) recalled.delete(chat);
      }
    },
  };
}
