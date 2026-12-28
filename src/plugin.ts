import type { Context } from "@earendil-works/chord/context";
import type {
  AgentChange,
  Conversation,
  Extension,
  Harness,
  SubmissionDraft,
} from "@earendil-works/pi-durable";
import type { Config } from "./config.ts";

/** What plugins offer each other. A plugin adds its own key with `declare module`; it is absent when that plugin is off. */
// biome-ignore lint/suspicious/noEmptyInterface: plugins extend it
export interface Services {}

export interface Zorro {
  readonly config: Config;
  readonly home: string;
  /** Passed to every pi-durable call. */
  readonly ctx: Context;
  readonly services: Partial<Services>;
  /** The durable session. Usable from `start()` on, and inside tools and hooks. */
  readonly harness: Harness;
  /** The one chat with the owner. */
  readonly main: Conversation;
  /** Another lasting conversation, created on first use. */
  conversation(name: string, agent?: AgentChange): Promise<Conversation>;
  /** A message for a conversation, stamped with the time so the model always knows when it is. */
  message(text: string, source: string): Extract<SubmissionDraft, { type: "input" }>;
  now(): string;
  /**
   * Answers a GET route of any plugin within this process; undefined when nothing serves it. It is trusted: no sign-in
   * is checked, so pass only paths fixed in code, never one from a request or a model. It cannot reach a POST route.
   * Usable once every plugin has started.
   */
  get?(path: string): Response | Promise<Response> | undefined;
  log(plugin: string, message: string): void;
}

export interface PluginParts {
  /** Tools, prompt sections and hooks every conversation gets. */
  extension?: Omit<Extension, "name">;
  /** The same, for conversations that ask for it by selecting `extensionOf(plugin)`. */
  privateExtension?: Extension;
  /** HTTP routes, keyed "GET /path". */
  routes?: Record<string, (request: Request) => Response | Promise<Response>>;
  start?(): void | Promise<void>;
  stop?(): void | Promise<void>;
}

export type Plugin = (zorro: Zorro, options: Record<string, unknown>) => PluginParts | Promise<PluginParts>;

/** Tool result helper. */
export const say = (text: string) => ({ output: [{ type: "text" as const, text }] });
