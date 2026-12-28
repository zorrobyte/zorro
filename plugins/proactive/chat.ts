/** What the owner did in the chat, and what counts as their own words there. */
import type { ConversationId, EntryId } from "@earendil-works/pi-durable";
import { history, scanHistory, toMessage } from "../../src/history.ts";
import type { Zorro } from "../../src/plugin.ts";
import { Marks, marksView } from "../chat/threads.ts";
import {
  type Commitment,
  Commitments,
  changeCommitment,
  commitmentText,
  type Evidence,
  followUpPrefix,
  forgetEvidence,
} from "./commitments.ts";
import { Feedback, type Nudge } from "./feedback.ts";
import { day } from "./policy.ts";
import { Proactive, withdrawEvents } from "./state.ts";

/** Stands in for a quote while its message is hidden. The owner's page shows it too, with the link to the message. */
const WITHHELD = "(From a message that is hidden from Zorro)";

/** `withheld` keeps the words of a hidden message, where nothing that reads quotes finds them. */
type Quote = Evidence & { withheld?: string };
type Tracked = Omit<Commitment, "evidence"> & {
  evidence: Quote[];
  /** Only while it is closed because all of its messages are hidden: what to go back to when one is shown. */
  suspended?: { closedAt: number; nextAt?: number };
};
type Gone = { deleted(quote: Quote): boolean; hidden(quote: Quote): boolean };

const isWithheld = (quote: Quote) => quote.withheld !== undefined;
const restsOnHidden = ({ evidence }: Tracked) => evidence.length > 0 && evidence.every(isWithheld);

/** Which quotes are from messages that were deleted, or that are hidden from Zorro at the moment. */
async function goneFrom(
  items: readonly Tracked[],
  marksOf: (id: ConversationId) => Promise<Parameters<typeof marksView>[0]>,
): Promise<Gone> {
  const quotes = items.flatMap(({ evidence }) => evidence);
  const chats = new Set(quotes.flatMap((quote) => (quote.kind === "chat" ? [quote.conversationId] : [])));
  // Entry ids are unique across all chats.
  const deleted = new Set<string>();
  const hidden = new Set<string>();
  for (const id of chats) {
    const marks = marksView(await marksOf(id));
    for (const entry of marks.deleted) deleted.add(entry);
    for (const entry of marks.hidden) hidden.add(entry);
  }
  const from = (ids: ReadonlySet<string>) => (quote: Quote) =>
    quote.kind === "chat" && ids.has(String(quote.entryId));
  return { deleted: from(deleted), hidden: from(hidden) };
}

const isStale = (item: Tracked, { deleted, hidden }: Gone) =>
  item.evidence.some((quote) => deleted(quote) || hidden(quote) !== isWithheld(quote)) ||
  (item.suspended !== undefined && !restsOnHidden(item));

/**
 * Brings a commitment in line with the chat. A deleted message takes its quote along for good. A hidden one only has its
 * words put aside, and a commitment that rests on nothing else is closed until one of its messages is shown again.
 * Returns whether words were taken away that a waiting follow-up may still quote.
 */
function settle(item: Tracked, { deleted, hidden }: Gone, now: number): boolean {
  const taken = item.evidence.some((quote) => deleted(quote) || (hidden(quote) && !isWithheld(quote)));
  forgetEvidence(item, deleted, now);
  for (const quote of item.evidence) {
    const words = quote.withheld;
    if (hidden(quote) && words === undefined) {
      quote.withheld = quote.quote;
      quote.quote = WITHHELD;
    } else if (!hidden(quote) && words !== undefined) {
      quote.quote = words;
      delete quote.withheld;
    }
  }
  if (restsOnHidden(item)) {
    if (item.status !== "open") return taken;
    const { nextAt } = item;
    changeCommitment(item, { status: "dropped" }, now);
    item.suspended = { closedAt: now, ...(nextAt === undefined ? {} : { nextAt }) };
  } else if (item.suspended) {
    const { closedAt, nextAt } = item.suspended;
    delete item.suspended;
    // Unless it was closed or opened by hand since, or the last message was deleted.
    if (item.evidence.length && item.status === "dropped" && item.closedAt === closedAt) {
      item.status = "open";
      delete item.closedAt;
      if (nextAt !== undefined) item.nextAt = nextAt;
    }
  }
  return taken;
}

/** Takes over which messages that a commitment quotes the owner deleted, hid from Zorro or showed again. */
export async function syncCommitments({ harness, ctx }: Zorro, now: number) {
  const tracked = Object.values(
    (await harness.snapshot(Commitments, ctx))?.items ?? {},
  ) as readonly Tracked[];
  const seen = await goneFrom(tracked, (id) => harness.snapshot(Marks, id, ctx));
  if (!tracked.some((item) => isStale(item, seen))) return;
  await harness.commit(async (tx) => {
    const items = Object.values((await tx.doc(Commitments)).items) as Tracked[];
    // Read again here: with older marks, one that was hidden meanwhile would come back.
    const gone = await goneFrom(items, (id) => tx.doc(Marks, id));
    const state = await tx.doc(Proactive);
    for (const item of items)
      if (isStale(item, gone) && settle(item, gone, now)) withdrawEvents(state, followUpPrefix(item.id), now);
  }, ctx);
}

/**
 * Takes over what the owner did in the chat: to the messages that commitments quote, reactions to messages Zorro sent,
 * and whether they wrote anything in the day after one.
 */
export async function syncChat(zorro: Zorro, now: number) {
  const { harness, main, ctx } = zorro;
  await syncCommitments(zorro, now);
  const feedback = await harness.snapshot(Feedback, ctx);
  const recent = (feedback?.nudges ?? []).filter((nudge) => nudge.sentAt > now - 30 * day);
  const reactions = recent.length ? (await harness.snapshot(Marks, main.id, ctx))?.reactions : undefined;
  const seen = new Map<string, Pick<Nudge, "entryId" | "reaction" | "attention">>();
  for (const nudge of recent) {
    const entryId =
      nudge.entryId ?? (await (await harness.submission(nudge.submissionId, ctx))?.status(ctx))?.entry;
    if (entryId === undefined) continue;
    const reaction = reactions?.[entryId];
    let { attention } = nudge;
    if (!attention && nudge.sentAt + day <= now) {
      const [reply] = await scanHistory(
        main,
        ctx,
        1,
        (entry) => {
          const message = toMessage(entry);
          return message?.role === "owner" ? (message.at ?? now) : undefined;
        },
        { after: entryId, from: "oldest" },
      );
      attention = reply !== undefined && reply < nudge.sentAt + day ? "answered" : "ignored";
    }
    if (entryId !== nudge.entryId || reaction !== nudge.reaction || attention !== nudge.attention)
      seen.set(nudge.id, { entryId, reaction, attention });
  }
  if (!seen.size) return;
  await harness.commit(async (tx) => {
    for (const nudge of (await tx.doc(Feedback)).nudges) {
      const found = seen.get(nudge.id);
      if (!found) continue;
      if (found.entryId !== undefined) nudge.entryId = found.entryId;
      if (found.attention) nudge.attention = found.attention;
      if (found.reaction) nudge.reaction = found.reaction;
      else delete nudge.reaction;
    }
  }, ctx);
}

/** Finds the owner's own message with these words. What Zorro or an outside source wrote proves nothing. */
export async function ownerQuote(
  { harness, config, ctx }: Zorro,
  conversationId: ConversationId,
  value: string,
): Promise<Evidence> {
  const quote = commitmentText(value, "a quote", 500);
  const conversation = await harness.conversation(conversationId, ctx);
  const messages = conversation ? await history(conversation, ctx, 200) : [];
  const message = messages.findLast(
    ({ role, text }) =>
      role === "owner" && text.replace(/\s+/g, " ").toLowerCase().includes(quote.toLowerCase()),
  );
  if (quote.length < 3 || !message)
    throw new Error(`Quote ${config.owner}'s exact words from a recent message in this chat.`);
  return {
    kind: "chat",
    conversationId,
    entryId: Number(message.id) as EntryId,
    quote,
    at: message.at ?? Date.now(),
  };
}
