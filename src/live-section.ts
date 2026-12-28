/** Prompt text that is true only right now, such as a list the owner can change. */
import type { Context } from "@earendil-works/chord/context";
import {
  type ConversationId,
  type DocumentReader,
  GenerationTask,
  type HookRegistration,
  hook,
} from "@earendil-works/pi-durable";
import type { Zorro } from "./plugin.ts";
import { withSection } from "./request-context.ts";

/** What Pi accepts as the key of a tagged section. It keeps `instructions` for itself. */
const KEY = /^(?!instructions$)[a-z][a-z0-9_-]*$/;

/**
 * Like Pi's `section()`, but goes in a plugin's `extension.hooks`. The text is rendered anew for each request, retries
 * included, and never stored: Pi stores its own sections, and may send an earlier text again after a change or removal.
 * What an earlier version stored under the key is left out of the request as well.
 */
export function liveSection(
  zorro: Zorro,
  key: string,
  render: (
    input: { conversationId: ConversationId; read: DocumentReader },
    ctx: Context,
  ) => string | undefined | Promise<string | undefined>,
): HookRegistration {
  if (!KEY.test(key)) throw new TypeError(`Invalid live section key ${JSON.stringify(key)}`);
  // Nothing in the text can pass for the tag that ends its block.
  const ownTag = new RegExp(`<(?=/?${key}[\\s/>])`, "gi");

  return hook(GenerationTask, {
    beforeRequest: async ({ messages }, { conversationId }, ctx) => {
      let text: string | undefined;
      try {
        text = await render({ conversationId, read: zorro.harness }, ctx);
      } catch (error) {
        // Stopped, or closing: Pi ends the request on this error.
        if (ctx.abortSignal?.aborted) throw error;
        // An answer without the text beats no answer, and one that is out of date. The error's message may quote what
        // the owner wrote, so only its kind is logged.
        zorro.log(key, `left out of a request: ${error instanceof Error ? error.name : "unknown error"}`);
      }
      const block = text === undefined ? undefined : `<${key}>\n${text.replace(ownTag, "‹")}\n</${key}>`;
      return { messages: withSection(messages, key, block) };
    },
  });
}
