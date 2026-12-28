/** What the owner thought of the messages Zorro sent by itself, and how that paces the next ones. */
import { defineDoc, type EntryId, type SubmissionId } from "@earendil-works/pi-durable";
import {
  categoryOf,
  day,
  type InitiativeEvent,
  type InitiativeSettings,
  minute,
  webAddress,
} from "./policy.ts";

export type Rating = "useful" | "not_useful";

/** The numbers a message was sent under, kept so that the reason stays true after settings change. */
export type Pacing = {
  /** Which message of that day it was, counting itself. */
  number: number;
  dailyLimit: number;
  /** Opportunities the review chose from. */
  considered: number;
  cooldownMinutes: number;
  preference: number;
};

export type Nudge = {
  /** The id of the event it is about. An event is delivered at most once. */
  id: string;
  title: string;
  detail: string;
  source: string;
  category: string;
  url?: string;
  observedAt: number;
  text: string;
  sentAt: number;
  submissionId: SubmissionId;
  /** The message in the chat, once it is known. */
  entryId?: EntryId;
  /** The owner asked for it, so it neither teaches anything nor counts against a limit. */
  requested?: true;
  urgent?: true;
  pacing?: Pacing;
  rating?: { value: Rating; at: number };
  dismissedAt?: number;
  /** The owner's reaction to the message in the chat. */
  reaction?: string;
  /** Whether the owner wrote anything in the chat in the day after it. */
  attention?: "answered" | "ignored";
};

/** `until` is absent for a mute without an end. */
export type Mutes = Record<string, { at: number; until?: number }>;

export const Feedback = defineDoc<{ nudges: Nudge[]; mutes: Mutes }>({
  kind: "zorro.initiative-feedback",
  version: 1,
  scope: "session",
  initial: () => ({ nudges: [], mutes: {} }),
  checkpointWhen: () => true,
});

const KEEP = 300;
const WEEK = 7 * 24 * 60;
/** An opinion counts half after this long, and not at all after three times that. */
const HALF_LIFE = 30 * day;

/** Adds a sent message, newest first. */
export function remember(state: { nudges: Nudge[] }, nudge: Nudge) {
  state.nudges.unshift(nudge);
  state.nudges.splice(KEEP);
}

export function nudgeFrom(
  event: InitiativeEvent,
  sent: Pick<Nudge, "text" | "sentAt" | "submissionId"> & { pacing?: Pacing },
): Nudge {
  return {
    id: event.id,
    title: event.title,
    detail: event.detail.slice(0, 1500).toWellFormed(),
    source: event.source,
    category: categoryOf(event),
    ...(event.url === undefined ? {} : { url: event.url }),
    observedAt: event.observedAt ?? sent.sentAt,
    ...sent,
    ...(event.requested ? { requested: true as const } : {}),
    ...(event.urgent ? { urgent: true as const } : {}),
  };
}

/** From -1, unwelcome, to 1, welcome. What the owner said outright beats what they merely did. */
export function opinion(nudge: Nudge) {
  if (nudge.requested) return 0;
  if (nudge.rating) return nudge.rating.value === "useful" ? 1 : -1;
  if (nudge.reaction === "👎") return -1;
  if (nudge.reaction && ["👍", "❤️", "🎉"].includes(nudge.reaction)) return 1;
  if (nudge.dismissedAt !== undefined) return -0.5;
  return nudge.attention === "ignored" ? -0.25 : 0;
}

/** How welcome a category is, between -1 and 1. One opinion moves it by a third. */
export function preference(nudges: readonly Nudge[], category: string, now: number) {
  let good = 0;
  let bad = 0;
  for (const nudge of nudges) {
    const age = Math.max(0, now - nudge.sentAt);
    if (nudge.category !== category || age > 3 * HALF_LIFE) continue;
    const value = opinion(nudge) * 0.5 ** (age / HALF_LIFE);
    if (value > 0) good += value;
    else bad -= value;
  }
  return (good - bad) / (good + bad + 2);
}

/**
 * Minutes between messages. Disliked categories wait longer, but never more than a week: a message now and then is how
 * Zorro finds out that the owner changed their mind. Only a mute silences a category. Liked ones wait less, within the
 * daily limits, which no feedback raises.
 */
export function cooldownMinutes(liking: number, settings: Pick<InitiativeSettings, "sourceCooldownMinutes">) {
  const base = settings.sourceCooldownMinutes;
  return Math.round(
    liking < 0 ? Math.min(WEEK, Math.max(base, 60) * 2 ** (-6 * liking)) : base * 2 ** (-2 * liking),
  );
}

export function isMuted(mutes: Readonly<Mutes>, category: string, now: number) {
  return Object.hasOwn(mutes, category) && (mutes[category]!.until ?? Number.POSITIVE_INFINITY) > now;
}

/** Why an event may not become a message now, as far as its source and category go. */
export function heldBack(
  event: InitiativeEvent,
  { nudges, mutes }: { readonly nudges: readonly Nudge[]; readonly mutes: Readonly<Mutes> },
  settings: InitiativeSettings,
  now: number,
  sameDay: (at: number) => boolean,
): "muted" | "source limit reached" | "source cooldown" | undefined {
  if (event.requested) return undefined;
  const category = categoryOf(event);
  if (isMuted(mutes, category, now)) return "muted";
  const sent = nudges.filter((nudge) => !nudge.requested);
  const fromSource = sent.filter((nudge) => nudge.source === event.source);
  if (fromSource.filter((nudge) => sameDay(nudge.sentAt)).length >= settings.sourceDailyLimit)
    return "source limit reached";
  if (event.urgent) return undefined;
  const liking = preference(nudges, category, now);
  // Dislike is about the category, whichever of its sources comes next.
  const related = liking < 0 ? sent.filter((nudge) => nudge.category === category) : [];
  const last = Math.max(0, ...[...fromSource, ...related].map((nudge) => nudge.sentAt));
  return last + cooldownMinutes(liking, settings) * minute > now ? "source cooldown" : undefined;
}

const LABELS: Record<string, string> = {
  commitments: "Commitments",
  conversation: "After a chat",
  reviews: "Scheduled reviews",
  watches: "Page watches",
  email: "Email",
  calendar: "Calendar",
};
export const usualCategories = Object.keys(LABELS);
export function categoryLabel(category: string) {
  if (Object.hasOwn(LABELS, category)) return LABELS[category]!;
  const words = category.replaceAll("-", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Where the owner can see what a message was about. Sources are outside text, so only known forms become links. */
export function originalLink({ id, url, source }: Pick<Nudge, "id" | "url" | "source">) {
  const address = webAddress(url) ?? webAddress(source);
  if (address) return { href: address, label: `Open ${new URL(address).hostname}` };
  const entry = /^chat:(\d{1,15})$/.exec(id)?.[1];
  if (entry) return { href: `/#thread/main/message/${entry}`, label: "Open your message" };
  const commitment = /^commitment:([\w-]{1,60}):\d+$/.exec(id)?.[1];
  if (commitment) return { href: `/feedback#commitment-${commitment}`, label: "See the commitment" };
  if (id.startsWith("channel:")) return { href: "/channels", label: "Open Channels" };
  return undefined;
}

/** Answers "why am I getting this?" from what was recorded when it was sent. */
export function explain(nudge: Nudge, show: (at: number) => string): string[] {
  const { pacing, title, source } = nudge;
  const reasons = [`It came from ${source}, noticed ${show(nudge.observedAt)}: “${title}”.`];
  if (nudge.requested)
    return [...reasons, "You asked for this kind of notice, so limits, mutes and pauses do not apply to it."];
  if (nudge.urgent)
    reasons.push("It was marked urgent, so quiet hours and the source cooldown did not hold it back.");
  if (!pacing) return reasons;
  if (pacing.considered > 1)
    reasons.push(`A review picked it as the strongest of ${pacing.considered} opportunities.`);
  reasons.push(`It was message ${pacing.number} of at most ${pacing.dailyLimit} that day.`);
  const label = categoryLabel(nudge.category);
  if (pacing.preference > 0.1) reasons.push(`You found earlier messages in “${label}” useful.`);
  else if (pacing.preference < -0.1)
    reasons.push(
      `You liked earlier messages in “${label}” less, so they were at least ${duration(pacing.cooldownMinutes)} apart.`,
    );
  return reasons;
}

export function duration(minutes: number) {
  const [count, unit] =
    minutes < 120
      ? [minutes, "minute"]
      : minutes < 2880
        ? [Math.round(minutes / 60), "hour"]
        : [Math.round(minutes / 1440), "day"];
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

/** The owner's latest opinions, for the next review to learn from. */
export function lessons(nudges: readonly Nudge[]) {
  return nudges
    .map((nudge) => ({ nudge, value: opinion(nudge) }))
    .filter(({ value }) => value !== 0)
    .slice(0, 10)
    .map(({ nudge, value }) => ({
      category: nudge.category,
      message: nudge.text.slice(0, 200).toWellFormed(),
      owner: value === 1 ? "useful" : value === -1 ? "not useful" : value === -0.5 ? "dismissed" : "ignored",
    }));
}
