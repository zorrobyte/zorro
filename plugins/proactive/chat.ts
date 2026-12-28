/** What the owner did in the chat, and what counts as their own words there. */
import type { ConversationId, EntryId } from "@earendil-works/pi-durable";
import { history, scanHistory, toMessage } from "../../src/history.ts";
import type { Zorro } from "../../src/plugin.ts";
import { Marks } from "../chat/threads.ts";
import { Commitments, commitmentText, type Evidence, followUpPrefix, forgetEvidence } from "./commitments.ts";
import { Feedback, type Nudge } from "./feedback.ts";
import { day } from "./policy.ts";
import { Proactive, withdrawEvents } from "./state.ts";

/**
 * Takes over what the owner did in the chat: reactions to messages Zorro sent, whether they wrote anything in the day
 * after one, and deleted messages that a commitment quotes.
 */
export async function syncChat({ harness, main, ctx }: Zorro, now: number) {
  const [feedback, commitments] = await Promise.all([
    harness.snapshot(Feedback, ctx),
    harness.snapshot(Commitments, ctx),
  ]);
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
  const deleted = new Set<number>();
  for (const { evidence } of Object.values(commitments?.items ?? {}))
    for (const entry of evidence)
      if (
        entry.kind === "chat" &&
        (await harness.snapshot(Marks, entry.conversationId, ctx))?.deleted[entry.entryId]
      )
        deleted.add(entry.entryId);
  if (!seen.size && !deleted.size) return;
  await harness.commit(async (tx) => {
    for (const nudge of (await tx.doc(Feedback)).nudges) {
      const found = seen.get(nudge.id);
      if (!found) continue;
      if (found.entryId !== undefined) nudge.entryId = found.entryId;
      if (found.attention) nudge.attention = found.attention;
      if (found.reaction) nudge.reaction = found.reaction;
      else delete nudge.reaction;
    }
    if (!deleted.size) return;
    const state = await tx.doc(Proactive);
    const isGone = (entry: Evidence) => entry.kind === "chat" && deleted.has(entry.entryId);
    for (const item of Object.values((await tx.doc(Commitments)).items)) {
      if (!item.evidence.some(isGone)) continue;
      forgetEvidence(item, isGone, now);
      // A follow-up that waits still quotes the message.
      withdrawEvents(state, followUpPrefix(item.id), now);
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
