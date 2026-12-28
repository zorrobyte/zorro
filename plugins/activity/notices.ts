/**
 * Messages Zorro sent by itself, and alerts to the phone. What a message was about can come from an email or a web page,
 * so only its category is shown, with a link to the message in the chat.
 */
import type { Delivery } from "../notify/outbox.ts";
import { categoryLabel, Feedback, type Nudge } from "../proactive/feedback.ts";
import { count, type Entry, fact, type Meaning, meaningOf, page, type Source, time } from "./types.ts";

const RATINGS: Record<string, string> = { useful: "Useful", not_useful: "Not useful" };

function nudgeEntry(nudge: Readonly<Nudge>): Entry {
  const { submissionId, category, sentAt, observedAt, entryId, requested, urgent, pacing, rating } = nudge;
  return {
    // The id of the event can hold the id of an email, so the message's own is used.
    key: `notices:${submissionId}`,
    kind: "notice",
    source: "notices",
    at: sentAt,
    title: `Message to you: ${categoryLabel(category)}`,
    status: "sent",
    state: "done",
    summary: "Zorro wrote it in the chat. Whether you read it is not recorded.",
    origin: requested
      ? { by: "owner", text: "You asked for this kind of notice" }
      : { by: "zorro", text: "Zorro wrote on its own" },
    evidence: [
      time("Noticed", observedAt),
      time("Sent", sentAt),
      ...(urgent ? [fact("Marked", "Urgent")] : []),
      ...(pacing ? [count("Number that day", pacing.number), count("Daily limit", pacing.dailyLimit)] : []),
      ...(rating ? [fact("Your rating", RATINGS[rating.value] ?? "Given")] : []),
    ],
    links: [
      ...(entryId === undefined ? [] : [page("The message", `/#thread/main/message/${entryId}`)]),
      page("Why you got it", "/feedback"),
    ],
  };
}

export const notices: Source = {
  id: "notices",
  name: "Messages Zorro sent by itself",
  plugin: "proactive",
  keeps: "The last 300 messages",
  async read({ zorro }) {
    const feedback = await zorro.harness.snapshot(Feedback, zorro.ctx);
    return (feedback?.nudges ?? []).map(nudgeEntry);
  },
};

const DELIVERIES: Record<Delivery["status"], Meaning> = {
  pending: { state: "waiting", summary: "It waits to be sent, or to be tried again." },
  sending: { state: "active", summary: "It is being sent." },
  sent: { state: "done", summary: "The server accepted it. That does not prove that your phone showed it." },
  failed: { state: "attention", summary: "It was not delivered." },
  unknown: { state: "attention", summary: "It may or may not have arrived." },
  cancelled: { state: "ended", summary: "You switched these alerts off before it was sent." },
};
const ALERTS: Record<Delivery["kind"], { title: string; why: string }> = {
  chat: { title: "Phone alert: new message", why: "There was something new for you to read" },
  approval: { title: "Phone alert: approval needed", why: "An action began to wait for you" },
};

export const alerts: Source = {
  id: "alerts",
  name: "Phone alerts",
  plugin: "notify",
  keeps: "The last 50 alerts, until you clear them",
  async read({ get }) {
    const found = await get<{ deliveries: Delivery[] }>("/notify/deliveries");
    if (!found) return "missing";
    return found.deliveries.map((delivery): Entry => {
      const { id, kind, status, createdAt, attempts, lastAttemptAt, nextAttemptAt, sentAt, httpStatus } =
        delivery;
      return {
        key: `alerts:${id}`,
        kind: "notice",
        source: "alerts",
        at: createdAt,
        title: ALERTS[kind].title,
        status,
        ...meaningOf(DELIVERIES, status),
        origin: { by: "zorro", text: ALERTS[kind].why },
        evidence: [
          time("Queued", createdAt),
          count("Attempts", attempts),
          ...(lastAttemptAt === undefined ? [] : [time("Last attempt", lastAttemptAt)]),
          ...(nextAttemptAt === undefined ? [] : [time("Next attempt", nextAttemptAt)]),
          ...(sentAt === undefined ? [] : [time("Accepted by the server", sentAt)]),
          ...(httpStatus === undefined ? [] : [fact("Server's answer", `HTTP ${httpStatus}`)]),
        ],
        links: kind === "approval" ? [page("Actions", "/desk#actions")] : [page("Chat", "/")],
      };
    });
  },
};
