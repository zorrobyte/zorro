/**
 * The decisions of one look at the queue: what is dropped, what may be sent, what a review is about. They work on the
 * documents of a single commit and wait for nothing, so each holds for the moment it is stored.
 */
import type { EntryId } from "@earendil-works/pi-durable";
import type { GoalView } from "../goals/model.ts";
import { type Commitment, FOLLOW_UP, followUp, isDue } from "./commitments.ts";
import { heldBack, isMuted, type Mutes, type Nudge, preference } from "./feedback.ts";
import { goalProblem } from "./guards.ts";
import { isAllowed, type Pace } from "./pace.ts";
import {
  categoryOf,
  day,
  type InitiativeEvent,
  type InitiativeSettings,
  isExpired,
  minute,
  quiet,
  rank,
} from "./policy.ts";
import { decide, isKnown, type Proposal, reconsider, type State } from "./state.ts";

/** Opportunities one review chooses from. */
const CHOICES = 5;
/** A scheduled review still happens this many minutes late, such as after a restart. */
const REVIEW_WINDOW = 120;
/** A message that waited longer than this, such as over a restart, is written anew: what it says may be over. */
const FRESH = 2 * 60 * minute;

export type Turn = {
  readonly state: State;
  readonly feedback: { nudges: Nudge[]; mutes: Mutes };
  readonly settings: InitiativeSettings;
  readonly now: number;
  readonly pace: Pace;
  readonly sameDay: (at: number) => boolean;
};

export const openTurn = (state: State, feedback: Turn["feedback"], pace: Pace, now: number): Turn => ({
  state,
  feedback,
  settings: pace.settingsOf(state),
  now,
  pace,
  sameDay: pace.sameDay(now),
});

const heldNow = ({ feedback, settings, now, sameDay }: Turn, event: InitiativeEvent) =>
  heldBack(event, feedback, settings, now, sameDay);

export const sentToday = ({ state, sameDay }: Turn) =>
  (state.sent ?? []).filter(({ at }) => sameDay(at)).length;

/** Whether today's budget has another review. */
export const mayReview = ({ state, settings, now, sameDay }: Turn) =>
  isAllowed(settings, now) && (state.runs ?? []).filter(sameDay).length < settings.modelDailyLimit;

/** Whether it comes from a look at things that the owner has since switched off. */
function switchedOff({ id, source }: InitiativeEvent, settings: InitiativeSettings): boolean {
  if (source === "conversation" && id.startsWith("chat:")) return !settings.afterChat;
  const review = source === "scheduled review" ? /^review:[\d-]+:(\d\d:\d\d)$/.exec(id)?.[1] : undefined;
  return review !== undefined && !settings.reviewTimes.includes(review);
}

/** Why an event is dropped for good, if it is. */
export function unwanted({ feedback, settings, now }: Turn, event: InitiativeEvent): string | undefined {
  if (isExpired(event, now)) return "expired";
  if (event.requested) return undefined;
  if (!settings.enabled) return "disabled";
  if (isMuted(feedback.mutes, categoryOf(event), now)) return "muted";
  return switchedOff(event, settings) ? "switched off" : undefined;
}

/** Whether a message about the event may go at this moment. */
export function mayGo(turn: Turn, event: InitiativeEvent): boolean {
  const { state, settings, now, pace } = turn;
  return (
    isAllowed(settings, now) &&
    (event.retryAt ?? 0) <= now &&
    (event.urgent === true || !quiet(settings, pace.local(now).time)) &&
    sentToday(turn) < settings.dailyLimit &&
    (state.sent?.at(-1)?.at ?? 0) + settings.spacingMinutes * minute <= now &&
    !heldNow(turn, event)
  );
}

/** Drops what is over or no longer wanted. */
export function tidy(turn: Turn) {
  const { state, now, sameDay } = turn;
  state.runs = (state.runs ?? []).filter(sameDay);
  state.sent = (state.sent ?? []).filter(({ at }) => at >= now - 7 * day);
  state.queue = (state.queue ?? []).filter((event) => {
    const reason = unwanted(turn, event);
    if (reason) decide(state, event, now, reason);
    return !reason;
  });
}

export const signatureOf = (text: string) => text.trim().toLowerCase().replace(/\s+/g, " ");

/**
 * Takes the message a review led to, and returns it if it may go now. Things can have changed since the review began, so
 * everything is checked again. A message that no longer fits is dropped, or its events get another review.
 */
export function takeProposal(
  turn: Turn,
  head: EntryId | null,
  goals: readonly GoalView[],
): Proposal | undefined {
  const { state, settings, now } = turn;
  if (!state.proposal) return undefined;
  const proposal: Proposal = {
    ...state.proposal,
    events: state.proposal.events.map((event) => ({ ...event })),
  };
  delete state.proposal;
  const { text, events, at } = proposal;
  const [event, ...others] = events;
  if (!event) return undefined;

  const drop = (reason: string) => {
    decide(state, event, now, reason);
    for (const other of others) decide(state, other, now, "not selected");
  };
  const again = (reason: string, wait = 0) => reconsider(state, events, now, reason, wait);

  // A cooldown can take days, so a message does not wait for its end.
  const over = unwanted(turn, event) ?? heldNow(turn, event);
  const goal = goalProblem(text, goals, at);
  if (over) drop(over);
  else if (goal === "muted goal") drop(goal);
  else if (state.sent?.some((item) => item.text === signatureOf(text))) drop("duplicate");
  // Whatever was written in the chat meanwhile may have settled it. The chat gets time to go quiet first.
  else if (proposal.head !== head) again("stale", settings.quietAfterMinutes * minute);
  else if (goal) again(goal);
  else if (at !== undefined && now - at > FRESH) again("stale");
  // Quiet hours or a pause began. By their end the message would be old, and until then it would be in the way.
  else if (!mayGo(turn, event)) again("held back");
  else return proposal;
  return undefined;
}

const minutesOf = (time: string) => {
  const [hours, minutes] = time.split(":").map(Number);
  return hours! * 60 + minutes!;
};

/** Adds the opportunities that come from the clock, the chat and commitments. */
export function gather(
  turn: Turn,
  {
    lastOwner,
    every,
    commitments,
  }: {
    /** The owner's newest message in the chat. */
    lastOwner?: { id: string; at?: number };
    /** Milliseconds between regular reviews, if there are any. */
    every?: number;
    commitments: readonly Commitment[];
  },
) {
  const { state, settings, now, pace } = turn;
  // These are few, so a queue that connectors have filled does not refuse them.
  const add = (event: InitiativeEvent) => {
    state.queue ??= [];
    if (!isKnown(state, event.id)) state.queue.push(event);
  };

  if (lastOwner) {
    const id = `chat:${lastOwner.id}`;
    // The conversation went on, so a look at an earlier point of it is too late.
    state.queue = (state.queue ?? []).filter((event) => {
      const superseded = event.source === "conversation" && event.id.startsWith("chat:") && event.id !== id;
      if (superseded) decide(state, event, now, "superseded");
      return !superseded;
    });
    if (
      lastOwner.at &&
      settings.afterChat &&
      state.lastOwner !== lastOwner.id &&
      now - lastOwner.at >= settings.quietAfterMinutes * minute &&
      now - lastOwner.at < day
    ) {
      state.lastOwner = lastOwner.id;
      add({
        id,
        source: "conversation",
        title: "Quiet after a chat",
        detail: "Check whether a loose end from the chat can be usefully worked on.",
        observedAt: lastOwner.at,
        expiresAt: lastOwner.at + day,
      });
    }
  }

  const { date, time } = pace.local(now);
  for (const at of settings.reviewTimes) {
    const elapsed = minutesOf(time) - minutesOf(at);
    if (elapsed >= 0 && elapsed < REVIEW_WINDOW)
      add({
        id: `review:${date}:${at}`,
        source: "scheduled review",
        title: `Day review at ${at}`,
        detail: "Review available commitments, plans and goals for a concrete useful opportunity.",
        observedAt: now,
        expiresAt: now + (REVIEW_WINDOW - elapsed) * minute,
      });
  }

  if (every !== undefined && !state.nextAt) state.nextAt = now + every;
  if (state.nextAt && state.nextAt <= now) {
    add({
      id: `interval:${state.nextAt}`,
      source: "scheduled review",
      title: "Regular review",
      detail: "Review recent developments for a useful opportunity.",
      observedAt: now,
      expiresAt: now + day,
    });
    state.nextAt = every === undefined ? 0 : now + every;
  }

  // Follow-ups are few, so none is used up while it could not be sent.
  if (!heldNow(turn, { ...FOLLOW_UP, id: "commitment:", title: "", detail: "" }))
    for (const item of commitments) if (isDue(item, now)) add(followUp(item, now, pace.show));
}

/** The strongest opportunities that could be sent now, as copies that outlive the commit. */
export function choose(turn: Turn): InitiativeEvent[] {
  const { state, feedback, settings, now } = turn;
  // Being liked moves an opportunity up by less than one rank.
  const score = (event: InitiativeEvent) => rank(event) + preference(feedback.nudges, categoryOf(event), now);
  /** Would be over before another message could follow this one. */
  const lastChance = (event: InitiativeEvent) =>
    Number(isExpired(event, now + settings.spacingMinutes * minute));
  return (state.queue ?? [])
    .filter((event) => mayGo(turn, event))
    .sort(
      (a, b) =>
        score(b) - score(a) || lastChance(b) - lastChance(a) || (b.observedAt ?? 0) - (a.observedAt ?? 0),
    )
    .slice(0, CHOICES)
    .map((event) => ({ ...event }));
}

/** Whether a review of these can still begin: none was withdrawn, dismissed or held back while it was prepared. */
export const stillChosen = (turn: Turn, events: readonly InitiativeEvent[]) =>
  mayReview(turn) &&
  events.every(
    (event) =>
      turn.state.queue?.some(({ id }) => id === event.id) && !unwanted(turn, event) && mayGo(turn, event),
  );
