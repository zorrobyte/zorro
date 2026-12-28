/** What an attempt really did, read from the committed transcript and never from what the model says about it. */
import type { ConversationId, Cursor, EntryId, SubmissionRecord, Tx } from "@earendil-works/pi-durable";
import { effectOf, isAsk, isRead, resultOf, type ToolResult } from "./effects.ts";
import { excerpt, type Outcome, type Request, type Run } from "./state.ts";

const MAX_REQUESTS = 10;
const PAGE = 500;

export type Evidence = {
  calls: number;
  failedCalls: number;
  requests: Request[];
  /** Something was changed, or asked for, with a clear result. */
  changed: boolean;
  /** Something may have been changed, and nothing shows whether it was. */
  unclear: boolean;
  /** How the last call that was more than a look ended. */
  last?: "ok" | "refused" | "failed" | "unknown";
  problem?: string;
};

const nothing = (unclear = false): Evidence => ({
  calls: 0,
  failedCalls: 0,
  requests: [],
  changed: false,
  unclear,
});

function weigh(seen: Evidence, name: string, result: ToolResult) {
  if (result.failed) seen.failedCalls++;
  if (isRead(name)) return;
  delete seen.problem;
  const { outcome, record } = effectOf(name, result);
  if (outcome === "done" || outcome === "proposed" || outcome === "submitted") {
    seen.changed = true;
    seen.last = "ok";
    if (outcome !== "done" && record) seen.requests.push(record);
    return;
  }
  seen.problem = excerpt(result.text);
  if (outcome === "uncertain") {
    seen.last = "unknown";
    seen.unclear = true;
  } else if (outcome === "failed") {
    seen.last = "failed";
    if (!isAsk(name)) seen.unclear = true;
  } else seen.last = "refused";
}

/** Reads the calls between the start of the attempt and its answer, or the end of the chat when there is none. */
export async function inspectAttempt(
  tx: Tx,
  conversationId: ConversationId,
  sent: { readonly from?: number },
  last: SubmissionRecord | undefined,
): Promise<Evidence> {
  if (!last) return nothing(true);
  // The message never reached the chat, so the model never saw it.
  if (last.type !== "continue" && last.entry === undefined) return nothing();
  const from = sent.from === undefined ? last.entry : sent.from + 1;
  if (from === undefined) return nothing(true);
  const to = last.answer === undefined ? Number.POSITIVE_INFINITY : Number(last.answer);

  const seen = nothing();
  // Some models use a call id again in a later turn, so a call leaves this list with its result.
  const open = new Map<string, string>();
  let cursor: Cursor | undefined;
  do {
    const page = await tx.scanEntries(
      { conversationId, minEntryId: Number(from) as EntryId, order: "ascending" },
      PAGE,
      cursor,
    );
    for (const entry of page.items) {
      if (Number(entry.id) > to) break;
      const message = entry.model?.[0];
      if (message?.role === "assistant") {
        // Calls in an answer that broke off were never made.
        if (message.stopReason === "error" || message.stopReason === "aborted") continue;
        for (const part of message.content) {
          if (part.type !== "toolCall") continue;
          seen.calls++;
          open.set(part.id, part.name);
        }
      } else if (message?.role === "toolResult") {
        const name = open.get(message.toolCallId);
        if (name === undefined) continue;
        open.delete(message.toolCallId);
        weigh(seen, name, resultOf(message));
      }
    }
    const end = page.items.at(-1);
    cursor = end && Number(end.id) > to ? undefined : page.next;
  } while (cursor);

  if ([...open.values()].some((name) => !isRead(name))) {
    seen.unclear = true;
    seen.last = "unknown";
    seen.problem = "A step has no recorded result.";
  }
  return seen;
}

/** Adds what one attempt did to the record of its run. */
export function addEvidence(run: Run, seen: Evidence) {
  if (seen.calls) run.calls = (run.calls ?? 0) + seen.calls;
  if (seen.failedCalls) run.failedCalls = (run.failedCalls ?? 0) + seen.failedCalls;
  if (seen.requests.length) run.requests = [...(run.requests ?? []), ...seen.requests].slice(-MAX_REQUESTS);
}

/** How a run that ended with an answer went. An answer alone does not mean that the work succeeded. */
export function verdict(run: Run, seen: Evidence): Outcome {
  if (seen.last === "unknown") return "uncertain";
  if (seen.last === "failed") return "failed";
  if (seen.last === "refused") return "blocked";
  return run.requests?.length ? "submitted" : "done";
}
