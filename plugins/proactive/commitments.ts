/** Things the owner waits for or promised, each tied to the words that show it, with follow-ups that end by themselves. */
import { type ConversationId, defineDoc, type EntryId } from "@earendil-works/pi-durable";
import { day, type InitiativeEvent } from "./policy.ts";

/** `chat` quotes a message of the owner. `page` is what the owner entered at /feedback. */
export type Evidence =
  | { kind: "chat"; conversationId: ConversationId; entryId: EntryId; quote: string; at: number }
  | { kind: "page"; quote: string; at: number };

export type Commitment = {
  id: string;
  title: string;
  /** Who it is with. */
  party?: string;
  status: "open" | "done" | "dropped";
  createdAt: number;
  closedAt?: number;
  /** When Zorro looks at it next. Absent once it is closed or the follow-ups are used up. */
  nextAt?: number;
  followUps: number;
  /** Oldest first: what opened it, then what changed it. */
  evidence: Evidence[];
};

export const Commitments = defineDoc<{ items: Record<string, Commitment> }>({
  kind: "zorro.commitments",
  version: 1,
  scope: "session",
  initial: () => ({ items: {} }),
  checkpointWhen: () => true,
});

export const FIRST_FOLLOW_UP = 3 * day;
/** The wait after each follow-up. After the last one Zorro leaves the commitment to the owner. */
const WAITS = [2 * day, 4 * day, 7 * day, 14 * day];
const MAX_OPEN = 50;
const KEEP_CLOSED = 100;
const MAX_EVIDENCE = 10;

export function commitmentText(value: unknown, name: string, max: number): string {
  const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  if (!text || text.length > max) throw new Error(`Give ${name} of 1 to ${max} characters.`);
  return text;
}

/** Checks a time for the next follow-up. */
export function followUpTime(at: number, now: number): number {
  if (!Number.isSafeInteger(at) || at <= now || at > now + 365 * day)
    throw new Error("Choose a follow-up time within the next year.");
  return at;
}

export function openCommitment(
  items: Record<string, Commitment>,
  input: { id: string; title: string; party?: string; nextAt: number; evidence: Evidence },
  now: number,
): Commitment {
  // A replayed tool call finds what it made.
  if (Object.hasOwn(items, input.id)) return items[input.id]!;
  const all = Object.values(items);
  if (all.filter((item) => item.status === "open").length >= MAX_OPEN)
    throw new Error(`At most ${MAX_OPEN} commitments can be open.`);
  for (const old of all
    .filter((item) => item.status !== "open")
    .sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0))
    .slice(KEEP_CLOSED))
    delete items[old.id];
  const { evidence, ...rest } = input;
  items[input.id] = { ...rest, status: "open", createdAt: now, followUps: 0, evidence: [evidence] };
  return items[input.id]!;
}

export function changeCommitment(
  item: Commitment,
  change: { status?: Commitment["status"]; nextAt?: number; evidence?: Evidence },
  now: number,
) {
  const { status, nextAt, evidence } = change;
  // A replayed tool call brings the same quote again.
  if (evidence && !item.evidence.some(({ quote, at }) => quote === evidence.quote && at === evidence.at)) {
    item.evidence.push(evidence);
    // What opened it stays.
    if (item.evidence.length > MAX_EVIDENCE) item.evidence.splice(1, 1);
  }
  if (status && status !== item.status) {
    item.status = status;
    if (status === "open") {
      delete item.closedAt;
      item.nextAt = now + FIRST_FOLLOW_UP;
      item.followUps = 0;
    } else item.closedAt = now;
  }
  if (item.status !== "open") delete item.nextAt;
  else if (nextAt !== undefined) {
    item.nextAt = nextAt;
    // The owner chose a time, so the follow-ups start over.
    item.followUps = 0;
  }
}

/** Removes quotes of messages the owner deleted. Without any evidence left the commitment ends. */
export function forgetEvidence(item: Commitment, deleted: (evidence: Evidence) => boolean, now: number) {
  if (!item.evidence.some(deleted)) return;
  item.evidence = item.evidence.filter((evidence) => !deleted(evidence)).map((evidence) => ({ ...evidence }));
  if (!item.evidence.length) changeCommitment(item, { status: "dropped" }, now);
}

export const isDue = (item: Commitment, now: number) =>
  item.status === "open" && item.nextAt !== undefined && item.nextAt <= now;

/** What every follow-up shares, enough to ask whether one could be sent. */
export const FOLLOW_UP = { source: "tracked commitments", category: "commitments" };

/** What the ids of a commitment's follow-ups start with. */
export const followUpPrefix = (id: string) => `commitment:${id}:`;

/** The opportunity for a due commitment. Moves the commitment on to its next follow-up. */
export function followUp(item: Commitment, now: number, show: (at: number) => string): InitiativeEvent {
  const quotes = item.evidence.map(({ quote, at }) => `- ${show(at)}: "${quote.slice(0, 300)}"`).slice(-5);
  const wait = WAITS[item.followUps];
  item.followUps++;
  if (wait === undefined) delete item.nextAt;
  else item.nextAt = now + wait;
  return {
    // The time keeps ids apart when the owner restarts the follow-ups.
    id: `${followUpPrefix(item.id)}${now}`,
    ...FOLLOW_UP,
    title: `Follow up: ${item.title}`,
    detail: `Open since ${show(item.createdAt)}${item.party ? `, with ${item.party}` : ""}. Follow-up ${item.followUps}. Evidence, in the owner's words:\n${quotes.join("\n")}\nCheck the recent chat first: if it is settled, or nothing useful can be said or prepared, stay silent.`,
    observedAt: now,
    expiresAt: now + day,
  };
}
