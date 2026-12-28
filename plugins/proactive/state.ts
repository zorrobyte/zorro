/** What is kept between restarts: the opportunities, the review under way and the message one led to. */
import {
  type ConversationId,
  defineDoc,
  type EntryId,
  type SubmissionId,
  type TaskId,
} from "@earendil-works/pi-durable";
import { type InitiativeEvent, type InitiativeSettings, isExpired } from "./policy.ts";

type Decision = { id: string; at: number; result: string; source: string };

/** A message that waits for its moment. The first event is the one it is about. */
export type Proposal = {
  id: string;
  text: string;
  events: InitiativeEvent[];
  /** The newest entry of the owner chat when the review began. */
  head: EntryId | null;
  /** When the review began. Absent on proposals saved before it was recorded. */
  at?: number;
};

type Active = {
  events: InitiativeEvent[];
  head: EntryId | null;
  text?: string;
  selected?: string;
  mindId: ConversationId;
  at?: number;
  /** An event was withdrawn during the review, so a message that names none could be about that one. */
  narrowed?: true;
};

export type State = {
  nextAt: number;
  taskId?: TaskId<null>;
  submissionId?: SubmissionId;
  settings?: Partial<InitiativeSettings>;
  queue?: InitiativeEvent[];
  decisions?: Decision[];
  lastOwner?: string;
  runs?: number[];
  sent?: { at: number; text: string }[];
  active?: Active;
  proposal?: Proposal;
};

export const Proactive = defineDoc<State>({
  kind: "zorro.proactive",
  version: 1,
  scope: "session",
  initial: () => ({ nextAt: 0 }),
  checkpointWhen: () => true,
});

const MAX_QUEUE = 100;
const KEEP_DECISIONS = 500;

/** Records what became of an event. Its id is then known, so the event does not come back. */
export function decide(state: State, event: InitiativeEvent, at: number, result: string) {
  state.decisions ??= [];
  state.decisions.unshift({ id: event.id, source: event.source, at, result });
  state.decisions.splice(KEEP_DECISIONS);
}

export const isKnown = (state: State, id: string) =>
  [state.queue, state.active?.events, state.proposal?.events, state.decisions].some((entries) =>
    entries?.some((entry) => entry.id === id),
  );

/** Queues an event, unless it was seen before. */
export function addEvent(state: State, event: InitiativeEvent, now: number): boolean {
  if (isKnown(state, event.id)) return false;
  state.queue ??= [];
  if (state.queue.length >= MAX_QUEUE) {
    // A flood from a connector does not keep back what the owner asked for.
    const oldest = event.requested ? state.queue.findIndex((entry) => !entry.requested) : -1;
    if (oldest < 0) throw new Error("The initiative queue is full.");
    decide(state, state.queue[oldest]!, now, "queue full");
    state.queue.splice(oldest, 1);
  }
  state.queue.push(event);
  return true;
}

/**
 * Lets go of events whose review came to nothing for a reason that lies outside of them. Each gets one more review,
 * after `wait` milliseconds if it is not urgent.
 */
export function reconsider(
  state: State,
  events: readonly InitiativeEvent[],
  now: number,
  reason: string,
  wait = 0,
) {
  for (const event of events)
    if (event.retryAt !== undefined || isExpired(event, now)) decide(state, event, now, reason);
    else {
      state.queue ??= [];
      state.queue.push({ ...event, retryAt: now + (event.urgent ? 0 : wait) });
    }
}

/** Takes back events that no longer hold, wherever they are: also from a running review and a message not sent yet. */
export function withdrawEvents(state: State, prefix: string, now: number) {
  const gone = ({ id }: { id: string }) => id.startsWith(prefix);
  const left = (events: readonly InitiativeEvent[]) =>
    events.filter((event) => !gone(event)).map((event) => ({ ...event }));

  const { active, proposal } = state;
  if (state.queue?.some(gone)) state.queue = left(state.queue);
  if (active?.events.some(gone)) {
    const others = left(active.events);
    active.narrowed = true;
    if (active.text !== undefined && active.selected !== undefined && gone({ id: active.selected })) {
      // The review has chosen this event, so it says nothing about the others.
      delete active.text;
      delete active.selected;
      active.events = [];
      reconsider(state, others, now, "not selected");
    } else active.events = others;
  }
  if (proposal?.events.some(gone)) {
    const others = left(proposal.events);
    if (gone(proposal.events[0]!)) {
      delete state.proposal;
      reconsider(state, others, now, "not selected");
    } else proposal.events = others;
  }
}
