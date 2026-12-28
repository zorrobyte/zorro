/** What the channels plugin stores, and what one check of a channel may do. */
import {
  type ConversationId,
  defineDoc,
  type EntryId,
  type SubmissionId,
  type TaskId,
  type Tx,
} from "@earendil-works/pi-durable";
import type { Notice, Seen } from "./compare.ts";
import type { Json } from "./results.ts";

export const apps = {
  telegram: {
    title: "Telegram",
    toolkit: "telegram",
    about: "Chat with Zorro in Telegram, kept in a side chat of its own. Only your account is answered.",
  },
  gmail: {
    title: "Gmail",
    toolkit: "gmail",
    about: "Look for new unread mail that Gmail marks as important.",
  },
  calendar: {
    title: "Google Calendar",
    toolkit: "googlecalendar",
    about: "Look for new, changed, cancelled and overlapping events in the next seven days.",
  },
} as const;
export type Name = keyof typeof apps;
export type Feed = Exclude<Name, "telegram">;
export const names = Object.keys(apps) as Name[];
export const isFeed = (name: unknown): name is Feed => name === "gmail" || name === "calendar";

export type Channel = {
  enabled: boolean;
  enabledAt: number;
  nextAt: number;
  failures: number;
  checkedAt?: number;
  /** Changes up to here were seen. Behind `checkedAt` while the app returns only a part of its list. */
  syncedAt?: number;
  lastError?: string;
  /** The one task that may act for this channel. Any other one ends at its next wake. */
  taskId?: TaskId<null>;
  /** When the latest check of a feed began. */
  startedAt?: number;
  /** When a check that was asked for may begin. Further requests join it. */
  wakeAt?: number;
  /** Wakes the sleeping task. Absent while a feed is being checked, and on channels saved before there was one. */
  wakeKey?: string;
};
/** One part of an answer on its way to Telegram: which one, counted from 1, of how many, and since when. */
type Part = { part: number; parts: number; at: number };
/** A part that may or may not have arrived. It is never sent again. */
export type Uncertain = Part & { id: SubmissionId };
export type Reply = {
  id: SubmissionId;
  /** The side chat that took the message in. Absent on replies from before there was one, which are never sent. */
  chat?: ConversationId;
  /** Parts of a long answer that were sent. */
  part: number;
  /** Tries of the current part. */
  attempts: number;
  /** Stored before a part is handed over, and removed once Telegram said what became of it. */
  sending?: Part & { answer?: EntryId };
};
export type State = {
  channels: Record<Name, Channel>;
  telegram: {
    owner?: string;
    /** The Composio account the channel was switched on with. Nothing is read or sent through another one. */
    account?: string;
    offset?: number;
    receivedAt?: number;
    answered?: EntryId;
    replies: Reply[];
    /** Kept until the owner settles them or switches to another account or user ID. */
    uncertain?: Uncertain[];
  };
  seen: Partial<Record<Feed, Seen[]>>;
  /** Calendar notices that a later check may prove wrong before anyone reads them. */
  notices?: Notice[];
};

export const off = (): Channel => ({ enabled: false, enabledAt: 0, nextAt: 0, failures: 0 });
export const Channels = defineDoc<State>({
  kind: "zorro.channels",
  version: 1,
  scope: "session",
  initial: () => ({
    channels: { telegram: off(), gmail: off(), calendar: off() },
    telegram: { replies: [] },
    seen: {},
  }),
  checkpointWhen: () => true,
});

/** Gives up replies for good, all of them by default. One that was just being sent is kept as uncertain. */
export function dropReplies(telegram: State["telegram"], drop: (reply: Reply) => boolean = () => true) {
  const dropped = telegram.replies.filter(drop);
  if (!dropped.length) return;
  telegram.replies = telegram.replies.filter((reply) => !drop(reply));
  for (const { id, sending } of dropped) {
    if (!sending) continue;
    const { part, parts, at, answer } = sending;
    telegram.uncertain = [...(telegram.uncertain ?? []), { id, part, parts, at }];
    // Another message may share this answer, and must not send it again.
    if (answer !== undefined) telegram.answered = answer;
  }
}

/** One check by the task that owns a channel. */
export type Job = {
  now: number;
  state: State;
  /** With an `account`, the call must run on that account or be refused. */
  call(slug: string, args: Json, account?: string): Promise<unknown>;
  /** The account Telegram is signed in to now; undefined when it cannot be used. */
  account(): Promise<string | undefined>;
  /** False, with nothing written, once the owner switched the channel off or reset it. */
  commit(change: (state: State, tx: Tx) => unknown): Promise<boolean>;
};
