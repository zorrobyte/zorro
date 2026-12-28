/** What the page at /feedback shows. */
import type { Zorro } from "../../src/plugin.ts";
import { syncChat } from "./chat.ts";
import { Commitments } from "./commitments.ts";
import {
  categoryLabel,
  cooldownMinutes,
  duration,
  explain,
  Feedback,
  heldBack,
  isMuted,
  type Mutes,
  type Nudge,
  opinion,
  originalLink,
  preference,
  usualCategories,
} from "./feedback.ts";
import { isAllowed, type Pace } from "./pace.ts";
import { categoryOf, type InitiativeEvent, type InitiativeSettings } from "./policy.ts";
import { Proactive } from "./state.ts";

function eventView(event: InitiativeEvent, waiting: string | undefined, removable: boolean) {
  const category = categoryOf(event);
  return {
    id: event.id,
    title: event.title,
    detail: event.detail,
    source: event.source,
    category,
    label: categoryLabel(category),
    removable,
    ...(waiting ? { waiting } : {}),
  };
}

function nudgeView(nudge: Nudge, show: Pace["show"]) {
  const original = originalLink(nudge);
  return {
    id: nudge.id,
    text: nudge.text,
    detail: nudge.detail,
    source: nudge.source,
    category: nudge.category,
    label: categoryLabel(nudge.category),
    sentAt: nudge.sentAt,
    requested: nudge.requested === true,
    rating: nudge.rating?.value ?? null,
    dismissed: nudge.dismissedAt !== undefined,
    why: explain(nudge, show),
    ...(nudge.reaction ? { reaction: nudge.reaction } : {}),
    ...(original ? { original } : {}),
    ...(nudge.entryId === undefined ? {} : { message: `/#thread/main/message/${nudge.entryId}` }),
  };
}

function categoryView(
  name: string,
  nudges: readonly Nudge[],
  mutes: Readonly<Mutes>,
  settings: InitiativeSettings,
  now: number,
) {
  const sent = nudges.filter((nudge) => nudge.category === name && !nudge.requested);
  const count = (value: number) => sent.filter((nudge) => opinion(nudge) === value).length;
  const liking = preference(nudges, name, now);
  const wait = cooldownMinutes(liking, settings);
  const muted = isMuted(mutes, name, now);
  const until = muted ? mutes[name]?.until : undefined;
  const pace = wait ? `At least ${duration(wait)} between messages from one source` : "No cooldown";
  const change = liking < -0.1 ? ", rarer after your feedback" : liking > 0.1 ? ", as you like it" : "";
  return {
    name,
    label: categoryLabel(name),
    muted,
    ...(until === undefined ? {} : { until }),
    pace: `${pace}${change}`,
    record: sent.length
      ? `${sent.length} sent · ${count(1)} useful · ${count(-1)} not useful · ${count(-0.5)} dismissed · ${count(-0.25)} ignored`
      : "None sent",
  };
}

export async function feedbackData(zorro: Zorro, { timezone, show, sameDay, settingsOf }: Pace) {
  const { harness, ctx, main } = zorro;
  const now = Date.now();
  await syncChat(zorro, now);
  const [state, feedback, commitments] = await Promise.all([
    harness.snapshot(Proactive, ctx),
    harness.snapshot(Feedback, ctx),
    harness.snapshot(Commitments, ctx),
  ]);
  const settings = settingsOf(state);
  const nudges: readonly Nudge[] = feedback?.nudges ?? [];
  const mutes: Mutes = feedback?.mutes ?? {};
  const today = sameDay(now);
  const queue = state?.queue ?? [];
  const proposed = state?.proposal?.events[0];
  const names = new Set([
    ...usualCategories,
    ...nudges.map((nudge) => nudge.category),
    ...queue.map(categoryOf),
    ...Object.keys(mutes).filter((name) => isMuted(mutes, name, now)),
  ]);
  return {
    timezone,
    status: !settings.enabled
      ? "Zorro does not write by itself. Reminders and notices you asked for still arrive."
      : isAllowed(settings, now)
        ? "Zorro may write to you by itself."
        : `Paused until ${show(settings.pausedUntil!)}. Reminders and notices you asked for still arrive.`,
    settings,
    today: {
      sent: (state?.sent ?? []).filter((item) => today(item.at)).length,
      reviews: (state?.runs ?? []).filter(today).length,
    },
    nudges: nudges.slice(0, 50).map((nudge) => nudgeView(nudge, show)),
    pending: [
      ...(proposed ? [eventView(proposed, "Ready to send", true)] : []),
      ...(state?.active?.events ?? []).map((event) => eventView(event, "Being reviewed", false)),
      ...queue.map((event) => {
        const reason = heldBack(event, { nudges, mutes }, settings, now, today);
        return eventView(event, reason && `Held back: ${reason}`, true);
      }),
    ],
    categories: [...names].map((name) => categoryView(name, nudges, mutes, settings, now)),
    commitments: Object.values(commitments?.items ?? {})
      .sort((a, b) => (b.closedAt ?? b.createdAt) - (a.closedAt ?? a.createdAt))
      .map((item) => ({
        ...item,
        evidence: item.evidence.map((entry) => ({
          quote: entry.quote,
          at: entry.at,
          ...(entry.kind === "page"
            ? {}
            : {
                href: `/#thread/${entry.conversationId === main.id ? "main" : entry.conversationId}/message/${entry.entryId}`,
              }),
        })),
      })),
  };
}
