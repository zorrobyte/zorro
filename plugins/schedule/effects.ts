/**
 * What the committed result of a tool call says about its effect. The verdict on a run and the activity list both ask
 * here, so they cannot disagree. A new tool counts as one that may change something until it is listed as a read.
 */
import type { Status as ActionStatus } from "../actions/state.ts";
import { definitions } from "../actions/types.ts";
import { type Status as AppStatus, IMMEDIATE_READ, refused } from "../connections/requests.ts";
import { refused as machineRefusal } from "../machines/requests.ts";
import type { Status as MachineStatus } from "../machines/state.ts";
import type { Outcome, Request } from "./state.ts";

/** Tools that change nothing, so repeating them is harmless. Whether Pi may replay a tool says nothing about that. */
const READS = new Set([
  "action_status",
  "browser_status",
  "chat_list",
  "chat_read",
  "chat_search",
  "connection_schema",
  "connection_search",
  "connection_status",
  "delegate",
  "image_status",
  "intelligence_search",
  "library_list",
  "library_read",
  "library_search",
  "machines_list",
  "machine_status",
  "memory_get",
  "memory_search",
  "skills_search",
  "skills_read",
  "space_list",
  "space_read",
  "watch_list",
  "web_read",
  "web_search",
  "workspace_list",
  "workspace_read",
  "workspace_run_status",
]);
export const isRead = (name: string, result?: ToolResult) =>
  READS.has(name) || (name === "connection_run" && result?.details === IMMEDIATE_READ);

/** Where the records are that the owner decides on, by what the tools call them. */
const RECORDS = {
  Action: "/desk#actions",
  Request: "/connections",
  Command: "/workspace",
  Operation: "/machines",
} as const;
type RecordName = keyof typeof RECORDS;

/** Tools that only record a request, or read, and the records they make. When one fails, nothing has happened. */
const ASKS = new Map<string, RecordName | undefined>([
  ...Object.keys(definitions).map((kind) => [kind, "Action"] as const),
  ["connection_run", "Request"],
  ["workspace_run", "Command"],
  ["machine_request", "Operation"],
  ["browser_task", undefined],
  ["schedule_add", undefined],
  ["schedule_cancel", undefined],
]);
export const isAsk = (name: string) => ASKS.has(name);

export type ToolOutcome =
  | Extract<Outcome, "done" | "submitted" | "blocked" | "failed" | "uncertain">
  /** It waits for the owner's decision, and nothing has happened. */
  | "proposed"
  /** The owner declined it, it lapsed or it was withdrawn, so it never ran. */
  | "denied"
  | "expired"
  | "revoked"
  /** No result is recorded. */
  | "unfinished";

/** What each status of such a record means. The types make a new status of a provider an error here. */
const STATUSES: Record<ActionStatus | AppStatus | MachineStatus, ToolOutcome> = {
  pending: "proposed",
  approved: "submitted",
  running: "submitted",
  succeeded: "done",
  failed: "failed",
  uncertain: "uncertain",
  blocked: "blocked",
  denied: "denied",
  expired: "expired",
  revoked: "revoked",
};

/** A provider's opening sentence names the record, its id and whether it waits, has a status or was refused. */
const RECORD =
  /^(Action|Request|Command|Operation) ([\da-f-]{36}) (?:((?:is )?wait(?:ing|s))\b|(?:status )?is (\w+)\.|was (refused)\b)/;
const STARTED = /^Started\. The report will arrive here/;

export type ToolResult = { failed: boolean; text: string; details?: unknown };
export type Effect = {
  outcome: ToolOutcome;
  /** Where the real outcome is recorded, when the call made or found a record of its own. */
  record?: Request;
};

/** The parts of a tool result in the transcript that count here. */
export const resultOf = (message: {
  readonly isError: boolean;
  readonly content: readonly { readonly type: string; readonly text?: string }[];
  readonly details?: unknown;
}): ToolResult => ({
  failed: message.isError,
  text: message.content.flatMap((part) => (part.type === "text" && part.text ? [part.text] : [])).join("\n"),
  details: message.details,
});

export function effectOf(name: string, result: ToolResult | undefined): Effect {
  if (!result) return { outcome: "unfinished" };
  const { failed, text } = result;
  const plain: Effect = { outcome: failed ? "failed" : "done" };
  // Only these tools write such sentences themselves. In the result of any other they are quoted text.
  if (!isAsk(name) || isRead(name, result)) return plain;
  if (name === "browser_task" && !failed && STARTED.test(text))
    return { outcome: "submitted", record: { href: "/computer" } };
  if (name === "connection_run" && failed && text.startsWith(refused)) return { outcome: "blocked" };
  if (name === "machine_request" && failed && text.startsWith(machineRefusal)) return { outcome: "blocked" };

  const [, kind, id, waits, status, refusal] = RECORD.exec(text) ?? [];
  const expected = ASKS.get(name);
  if (id === undefined || expected === undefined || kind !== expected)
    return name === "machine_request" && !failed ? { outcome: "uncertain" } : plain;
  const record = { href: RECORDS[expected], id };
  if (waits) return { outcome: "proposed", record };
  if (refusal) return { outcome: "blocked", record };
  // A status nobody has described here must not pass for success.
  const known = status !== undefined && Object.hasOwn(STATUSES, status);
  return { outcome: known ? STATUSES[status as keyof typeof STATUSES] : "uncertain", record };
}

/** The id under which Actions keeps what the call proposed. */
export const actionIdOf = ({ record }: Effect) => (record?.href === RECORDS.Action ? record.id : undefined);
