/** Private text that earlier versions stored in chats, kept out of requests once its plugin is off. */
import type { Message } from "@earendil-works/pi-ai";
import { type Extension, GenerationTask, hook } from "@earendil-works/pi-durable";
import { withSection } from "./request-context.ts";

/**
 * Sections of earlier versions that held what the owner wrote or did. Plugins now add these texts to each request
 * themselves and take out the stored ones, but a plugin that is off cannot. The list is complete: new private text
 * belongs in a `liveSection()`, which is never stored.
 */
const KEYS = [
  "standing_memory",
  "commitments",
  "goals",
  "library",
  "spaces",
  "schedule",
  "computer",
  "intelligence",
];

/**
 * Has to come before the extensions of all plugins. Their hooks then add the current text after this took out the old
 * one, so it need not know which plugins are on. A key that the chat has a Pi section for is left alone.
 */
export const disabledContext: Extension = {
  name: "zorro.disabled-context",
  hooks: [
    hook(GenerationTask, {
      beforeRequest: async ({ messages }, api, ctx) => {
        const active = new Set((await api.agent(ctx)).sections.map(({ key }) => key));
        let kept: readonly Message[] = messages;
        for (const key of KEYS) if (!active.has(key)) kept = withSection(kept, key, undefined);
        return { messages: kept };
      },
    }),
  ],
};
