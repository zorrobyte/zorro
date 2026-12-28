/** What is kept across restarts: tasks, history, permissions and the list of downloads. */
import { type Conversation, defineDoc, type Tx } from "@earendil-works/pi-durable";
import type { Zorro } from "../../src/plugin.ts";
import type { SavedFile } from "./browser.ts";

export type ConversationId = Conversation["id"];
export type TaskStatus = "running" | "done" | "failed" | "cancelled";
export type Task = {
  id: string;
  text: string;
  status: TaskStatus;
  at: number;
  endedAt?: number;
  result?: string;
  /** Where the work happens, and the chat that asked for it. */
  conversationId: ConversationId;
  from: ConversationId;
  /** Set in the commit that puts the report in a chat, so it is told once. */
  reported: boolean;
};
export type EntryStatus =
  "waiting" | "running" | "done" | "failed" | "denied" | "expired" | "stopped" | "uncertain";
/** One line of history. */
export type Entry = {
  id: string;
  at: number;
  taskId?: string;
  kind: "navigate" | "click" | "type" | "download" | "question" | "blocked" | "owner";
  site?: string;
  summary: string;
  /** The exact address or text. */
  detail?: string;
  reason?: string;
  status: EntryStatus;
  /** Who allowed it: the owner for this step, or a permission given before. */
  allowed?: string;
  outcome?: string;
  shot?: boolean;
};
/** Routine steps on one site, for one task or for good. */
export type Permission = { id: string; site: string; createdAt: number; taskId?: string };

export type State = {
  tasks: Task[];
  log: Entry[];
  permissions: Permission[];
  files: SavedFile[];
};

export const Computer = defineDoc<State>({
  kind: "zorro.computer",
  version: 1,
  scope: "session",
  initial: () => ({ tasks: [], log: [], permissions: [], files: [] }),
  checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 64,
});

// A replayed browser_task call finds the id it chose before, and so the same task.
export const TaskReceipt = defineDoc<{ id?: string }>({
  kind: "zorro.computer.task",
  version: 1,
  scope: "task",
  initial: () => ({}),
  checkpointWhen: () => true,
});

export interface Store {
  /** Undefined until something was stored. */
  read(): Promise<Readonly<State> | undefined>;
  /** `tx` is for what has to be stored together with the change. */
  commit<T>(change: (state: State, tx: Tx) => T | Promise<T>): Promise<T>;
}

/** Usable once the harness is open, like the harness itself. */
export function openStore(zorro: Zorro): Store {
  const { ctx } = zorro;
  return {
    read: () => zorro.harness.snapshot(Computer, ctx),
    commit: (change) => zorro.harness.commit(async (tx) => change(await tx.doc(Computer), tx), ctx),
  };
}
