/** What page checks leave behind: a bounded history, what changed, and the timetable they follow. */
import { defineDoc, type Tx } from "@earendil-works/pi-durable";
import { minute } from "../proactive/policy.ts";

export type Trigger = "schedule" | "retry" | "manual";
export type Outcome =
  | "first"
  | "unchanged"
  | "changed"
  | "matched"
  | "unmatched"
  | "failed"
  /** Zorro stopped while the page was being read. */
  | "interrupted";

export type Check = {
  at: number;
  trigger: Trigger;
  outcome: Outcome;
  /** What changed, quoting the page. Page text is untrusted, so it is shown to the owner only. */
  summary?: string;
  error?: string;
  /** The reading that a change was compared with. */
  comparedAt?: number;
  /** The first good reading after failures. */
  recovered?: true;
  /** Scheduled times that had passed without a check. */
  missed?: number;
};

type Evidence = {
  /** Oldest first. */
  checks: Check[];
  missed: number;
  /** The start of the last good reading, to say what a change was. */
  baseline?: string;
};

// Kept apart from the watches themselves, which are listed for the model and the desk.
export const EvidenceDoc = defineDoc<{ watches: Record<string, Evidence> }>({
  kind: "zorro.watch-evidence",
  version: 1,
  scope: "session",
  initial: () => ({ watches: {} }),
  checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 64,
});

export const KEEP_CHECKS = 50;
export const SAMPLE = 8_000;
const EXCERPT = 160;
/** Waits before a failed scheduled check is tried again. They never move the timetable. */
const RETRY_DELAYS = [minute / 2, 2 * minute];

export async function evidenceOf(tx: Tx, id: string): Promise<Evidence> {
  const { watches } = await tx.doc(EvidenceDoc);
  if (!watches[id]) watches[id] = { checks: [], missed: 0 };
  return watches[id]!;
}

export function addCheck(evidence: Evidence, check: Check) {
  evidence.checks.push(check);
  if (evidence.checks.length > KEEP_CHECKS) evidence.checks.splice(0, evidence.checks.length - KEEP_CHECKS);
}

export const intervalOf = ({ minutes }: { minutes: number }) => Math.round(minutes * minute);

/** The next time on the timetable after `now`, and how many times after `due` have passed by then. */
export function advance(due: number, interval: number, now: number) {
  const missed = Math.max(0, Math.floor((now - due) / interval));
  return { nextAt: due + (missed + 1) * interval, missed };
}

/** When to try again, or undefined when the tries are used up or the next scheduled check comes first. */
export function retryTime(retries: number, now: number, nextAt: number): number | undefined {
  const delay = RETRY_DELAYS[retries];
  return delay !== undefined && now + delay < nextAt ? now + delay : undefined;
}

const clip = (text: string) => (text.length > EXCERPT ? `${text.slice(0, EXCERPT).toWellFormed()}…` : text);

/** Names the passage between the first and the last word that differ. */
export function changeSummary(before: string | undefined, after: string): string {
  if (before === undefined) return "The earlier text was not kept, so the difference is unknown.";
  const old = before.split(/\s+/);
  const now = after.slice(0, SAMPLE).split(/\s+/);
  const shorter = Math.min(old.length, now.length);
  let start = 0;
  while (start < shorter && old[start] === now[start]) start++;
  let end = 0;
  while (end < shorter - start && old[old.length - 1 - end] === now[now.length - 1 - end]) end++;
  const removed = clip(old.slice(start, old.length - end).join(" "));
  const added = clip(now.slice(start, now.length - end).join(" "));
  if (removed && added) return `“${removed}” became “${added}”`;
  if (removed) return `Removed “${removed}”`;
  if (added) return `Added “${added}”`;
  return `The change is after the first ${SAMPLE.toLocaleString("en-US")} characters, which are all that is compared here.`;
}

/** The words around a phrase that was found. */
export function phraseContext(text: string, phrase: string): string {
  const found = Math.max(0, text.toLowerCase().indexOf(phrase.toLowerCase()));
  const start = Math.max(0, found - 60);
  const end = Math.min(text.length, found + Math.min(phrase.length, EXCERPT) + 60);
  const words = text.slice(start, end).toWellFormed();
  return `Found in “${start ? "…" : ""}${words}${end < text.length ? "…" : ""}”`;
}
