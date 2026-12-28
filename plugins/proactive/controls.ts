/** Everything the owner can change, from the page or by telling Zorro. */
import type { Zorro } from "../../src/plugin.ts";
import { localTime } from "../schedule/index.ts";
import {
  type Commitment,
  Commitments,
  changeCommitment,
  commitmentText,
  type Evidence,
  FIRST_FOLLOW_UP,
  followUpPrefix,
  followUpTime,
  openCommitment,
} from "./commitments.ts";
import { Feedback, isMuted, type Nudge, type Rating } from "./feedback.ts";
import { type Pace, usageToday } from "./pace.ts";
import { day, isCategory, settingsPatch } from "./policy.ts";
import { decide, Proactive, withdrawEvents } from "./state.ts";

/** A request from the page that names something which is not there, or cannot change now. */
export class Refusal extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** The time that many days from now, if a number of days was given. */
function daysFrom(now: number, days: unknown): number | undefined {
  if (days === undefined) return undefined;
  if (typeof days !== "number" || !Number.isSafeInteger(days) || days < 1 || days > 365)
    throw new Error("Give 1 to 365 days.");
  return now + days * day;
}

export function createControls(zorro: Zorro, { timezone, sameDay, settingsOf }: Pace) {
  const { ctx } = zorro;

  const getSettings = async () => {
    const state = await zorro.harness.snapshot(Proactive, ctx);
    return {
      timezone,
      today: usageToday(state, sameDay(Date.now())),
      settings: settingsOf(state),
      pending: [
        ...(state?.queue ?? []),
        ...(state?.active?.events ?? []),
        ...(state?.proposal?.events ?? []),
      ],
      decisions: state?.decisions ?? [],
    };
  };
  const updateSettings = async (patch: unknown) => {
    const changes = settingsPatch(patch);
    await zorro.harness.commit(async (tx) => {
      const state = await tx.doc(Proactive);
      state.settings = { ...state.settings, ...changes };
    }, ctx);
    return getSettings();
  };

  const onNudge = (id: unknown, change: (nudge: Nudge) => void) =>
    zorro.harness.commit(async (tx) => {
      const nudge = (await tx.doc(Feedback)).nudges.find((item) => item.id === id);
      if (!nudge) throw new Refusal(404, "That message is no longer listed.");
      change(nudge);
    }, ctx);
  const rate = (id: unknown, rating: unknown) => {
    if (rating !== null && rating !== "useful" && rating !== "not_useful")
      throw new Error("Rate a message as useful or not_useful, or null to take the rating back.");
    const value: Rating | null = rating;
    return onNudge(id, (nudge) => {
      if (value) nudge.rating = { value, at: Date.now() };
      else delete nudge.rating;
    });
  };
  const dismiss = (id: unknown, dismissed: unknown = true) =>
    onNudge(id, (nudge) => {
      if (dismissed === false) delete nudge.dismissedAt;
      else nudge.dismissedAt ??= Date.now();
    });

  /** Drops an opportunity before it becomes a message. Its id is kept, so it does not come back. */
  const dismissPending = (id: unknown) =>
    zorro.harness.commit(async (tx) => {
      const state = await tx.doc(Proactive);
      const now = Date.now();
      const queued = state.queue?.find((event) => event.id === id);
      if (queued) {
        decide(state, queued, now, "dismissed by the owner");
        state.queue = state.queue!.filter((event) => event.id !== id);
        return;
      }
      const events = state.proposal?.events ?? [];
      if (events[0]?.id !== id || !events.length)
        throw new Refusal(409, "It is being reviewed, or no longer waits.");
      for (const [index, event] of events.entries())
        decide(state, event, now, index ? "not selected" : "dismissed by the owner");
      delete state.proposal;
    }, ctx);

  const mute = (category: unknown, muted: unknown, days?: unknown) => {
    if (!isCategory(category)) throw new Error("Name a category in lowercase words joined by dashes.");
    if (typeof muted !== "boolean") throw new Error("Say whether the category is muted.");
    const now = Date.now();
    const until = daysFrom(now, days);
    return zorro.harness.commit(async (tx) => {
      const { mutes } = await tx.doc(Feedback);
      for (const name of Object.keys(mutes)) if (!isMuted(mutes, name, now)) delete mutes[name];
      if (muted) mutes[category] = { at: now, ...(until === undefined ? {} : { until }) };
      else delete mutes[category];
    }, ctx);
  };

  /** When to look at a commitment next, from a local time the owner or Zorro gave. */
  const nextLook = (value: unknown, now: number) => followUpTime(localTime(String(value), timezone), now);
  const partyOf = (value: unknown) =>
    value === undefined ? {} : { party: commitmentText(value, "a name", 100) };
  /** The fields of a new commitment. An error here comes before anything is stored. */
  const newCommitment = (
    id: string,
    { title, party, followUpAt }: Record<string, unknown>,
    evidence: Evidence,
    now: number,
  ) => ({
    id,
    title: commitmentText(title, "a title", 140),
    ...partyOf(party),
    nextAt: followUpAt === undefined ? now + FIRST_FOLLOW_UP : nextLook(followUpAt, now),
    evidence,
  });
  const addCommitment = async (body: Record<string, unknown>) => {
    const now = Date.now();
    const evidence = { kind: "page" as const, quote: commitmentText(body.quote, "evidence", 500), at: now };
    const input = newCommitment(crypto.randomUUID(), body, evidence, now);
    await zorro.harness.commit(async (tx) => {
      openCommitment((await tx.doc(Commitments)).items, input, now);
    }, ctx);
    return { id: input.id };
  };
  const editCommitment = (id: unknown, change: Parameters<typeof changeCommitment>[1]) =>
    zorro.harness.commit(async (tx) => {
      const { items } = await tx.doc(Commitments);
      if (typeof id !== "string" || !Object.hasOwn(items, id))
        throw new Refusal(404, "That commitment is no longer listed.");
      const now = Date.now();
      const item = items[id]!;
      changeCommitment(item, change, now);
      // A follow-up from before the change asks about something settled, or too early.
      if (item.status !== "open" || change.nextAt !== undefined)
        withdrawEvents(await tx.doc(Proactive), followUpPrefix(id), now);
    }, ctx);
  const updateCommitment = ({ id, status, days }: Record<string, unknown>) => {
    if (status !== undefined && status !== "open" && status !== "done" && status !== "dropped")
      throw new Error("A commitment is open, done or dropped.");
    const next: Commitment["status"] | undefined = status;
    const now = Date.now();
    const nextAt = daysFrom(now, days);
    const evidence: Evidence | undefined = next && {
      kind: "page",
      quote: `You marked it ${next} on the feedback page.`,
      at: now,
    };
    return editCommitment(id, { status: next, nextAt, evidence });
  };

  return {
    getSettings,
    updateSettings,
    rate,
    dismiss,
    dismissPending,
    mute,
    nextLook,
    newCommitment,
    addCommitment,
    editCommitment,
    updateCommitment,
  };
}
export type Controls = ReturnType<typeof createControls>;
