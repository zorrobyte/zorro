/**
 * The side chat that belongs to the owner's chat with a bot, such as the one on Telegram. The owner reads it in the app
 * like any other, but only the channel puts messages into it. threads.ts keeps the chat; this file says whose it is.
 */
import { createHash } from "node:crypto";
import type { Conversation, Tx } from "@earendil-works/pi-durable";
import { Threads } from "./threads.ts";

export type ChannelProvider = "telegram";
/** What a side chat keeps about its channel. The digest covers the provider, the account and the owner's id there. */
export type ChannelLink = { provider: ChannelProvider; digest: string };

declare module "../../src/plugin.ts" {
  interface Services {
    /**
     * The one side chat for this account and owner, made when there is none that is not deleted. `binding` is
     * `JSON.stringify([accountId, ownerId])`, of which only a digest is stored. An archived chat stays archived. It makes
     * commits, so do not call it inside one: check there with `channelMatches`, as the chat may be deleted in between.
     */
    channelChat(provider: ChannelProvider, binding: string): Promise<Conversation>;
  }
}

export const channelLink = (provider: ChannelProvider, binding: string): ChannelLink => ({
  provider,
  digest: createHash("sha256")
    .update(JSON.stringify([provider, binding]))
    .digest("hex"),
});

/**
 * Whether this conversation is the chat of this account and owner, and not deleted, as of this transaction. It goes by
 * the stored list alone, so only ask while the chat plugin is on: Pi would store an empty list where there is none.
 */
export async function channelMatches(
  tx: Tx,
  id: number,
  provider: ChannelProvider,
  binding: string,
): Promise<boolean> {
  const thread = (await tx.doc(Threads)).threads[id];
  return thread?.deleted === false && thread.channel?.digest === channelLink(provider, binding).digest;
}
