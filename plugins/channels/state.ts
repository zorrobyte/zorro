/** What the channels plugin stores, and what one check of a channel may do. */
import {
  defineDoc,
  type EntryId,
  type EntryRecord,
  type SubmissionId,
  type TaskId,
  type Tx,
} from "@earendil-works/pi-durable";
import type { Notice, Seen } from "./compare.ts";
import type { Call } from "./results.ts";

export const apps = {
  telegram: {
    title: "Telegram",
    toolkit: "telegram",
    about: "Chat with Zorro in a private Telegram chat. Only your account is answered.",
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
export type Reply = {
  id: SubmissionId;
  /** Parts of a long answer that were sent. */
  part: number;
  /** Tries of the current part. */
  attempts: number;
};
export type State = {
  channels: Record<Name, Channel>;
  telegram: { owner?: string; offset?: number; receivedAt?: number; answered?: EntryId; replies: Reply[] };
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

/** One check by the task that owns a channel. */
export type Job = {
  now: number;
  state: State;
  call: Call;
  entry(id: EntryId): Promise<EntryRecord | undefined>;
  /** False, with nothing written, once the owner switched the channel off or reset it. */
  commit(change: (state: State, tx: Tx) => unknown): Promise<boolean>;
};
