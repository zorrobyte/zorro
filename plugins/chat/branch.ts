/**
 * What a side chat that was started from a message keeps about it: where it came from, and never what was said there.
 * threads.ts decides whether that message may still be seen. This file holds the shapes and the request ids.
 */
import { createHash } from "node:crypto";
import { defineDoc, type Tx } from "@earendil-works/pi-durable";

/** The message a side chat continues from, by the ids of `/history`: "main" or the id of a side chat. */
export type BranchSource = { thread: string; message: string };
/** The same while it can be seen, with the name its chat has now. The name is empty when the chat has none. */
export type BranchPoint = BranchSource & { title: string };

export interface BranchInput {
  source: BranchSource;
  /** Empty unless the owner gave one. */
  title: string;
  /** Chosen by the client for one click. The same id with the same source and title is the same request. */
  requestId: string;
}

declare module "../../src/plugin.ts" {
  interface Services {
    /**
     * The message that the side chat with this conversation id continues from, checked again on every call. Undefined for
     * other conversations, and once the message or its chat was deleted, or the message hidden from Zorro. The title is
     * what Zorro may know. It makes commits, so do not call it inside one.
     */
    branchPoint(id: number): Promise<BranchPoint | undefined>;
  }
}

/** The name of a side chat with a source until its first message, or the owner, gives it one. It is never stored. */
export const BRANCH_TITLE = "Side chat";

const CHAT_ID = /^(?:main|[1-9]\d{0,14})$/;
const MESSAGE_ID = /^[1-9]\d{0,14}$/;

/** The source in a request, or undefined when it is not one. Every message has one spelling, so digests compare. */
export function readSource(value: unknown): BranchSource | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const { thread, message } = value as Record<string, unknown>;
  if (typeof thread !== "string" || !CHAT_ID.test(thread)) return undefined;
  if (typeof message !== "string" || !MESSAGE_ID.test(message)) return undefined;
  return { thread, message };
}

type Receipt = { id: string; digest: string; thread: string };

/** The newest request ids that made a side chat, stored in the commit that made it. */
const BranchReceipts = defineDoc<{ receipts: Receipt[] }>({
  kind: "zorro.branch-receipts",
  version: 1,
  scope: "session",
  initial: () => ({ receipts: [] }),
  checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 50,
});
export const KEEP_BRANCH_RECEIPTS = 500;

const digestOf = ({ source, title }: BranchInput) =>
  createHash("sha256")
    .update(JSON.stringify([source.thread, source.message, title]))
    .digest("hex");

/** The side chat this request id made before, and whether it was asked for in the same way. */
export async function branchedBefore(tx: Tx, input: BranchInput) {
  const { receipts } = await tx.doc(BranchReceipts);
  const receipt = receipts.find(({ id }) => id === input.requestId);
  return receipt && { thread: receipt.thread, same: receipt.digest === digestOf(input) };
}

export async function keepReceipt(tx: Tx, input: BranchInput, thread: string) {
  const { receipts } = await tx.doc(BranchReceipts);
  receipts.push({ id: input.requestId, digest: digestOf(input), thread });
  if (receipts.length > KEEP_BRANCH_RECEIPTS) receipts.splice(0, receipts.length - KEEP_BRANCH_RECEIPTS);
}
