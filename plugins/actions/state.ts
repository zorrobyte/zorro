/** What is stored about actions, and the rules that decide whether one may run. No I/O. */
import type { Origin } from "./origin.ts";
import { type Action, type ActionKind, definitions, scope } from "./types.ts";

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
/** How long an approval stays valid when the action cannot start at once. */
export const APPROVAL_TTL = HOUR;
export const TASK_GRANT_TTL = 12 * HOUR;
export const PENDING_HOURS = 24;
export const GRANT_DAYS = 30;
export const MAX_PENDING = 50;
const KEEP_SETTLED = 500;
const KEEP_CLOSED_PERMISSIONS = 100;
const KEEP_CHANGES = 200;

export type Status =
  | "pending"
  | "approved"
  | "running"
  | "succeeded"
  | "failed"
  | "uncertain"
  | "denied"
  | "expired"
  | "blocked";
export type Approver = "owner" | "task" | "permission" | "policy";

/** The optional fields are missing on records saved by earlier versions. */
export type ActionRecord = Action & {
  id: string;
  summary: string;
  status: Status;
  createdAt: number;
  updatedAt: number;
  permissionId?: string;
  connector: string;
  result?: string;
  error?: string;
  /** The model's own reason. The origin is the evidence for it. */
  why?: string;
  origin?: Origin;
  expiresAt?: number;
  approvedBy?: Approver;
  approvedUntil?: number;
  events?: { at: number; what: string }[];
};

export type Permission = {
  id: string;
  kind: ActionKind;
  scope: string;
  connector: string;
  createdAt: number;
  expiresAt?: number;
  revokedAt?: number;
  /** Also covers work the owner did not start. */
  unattended?: boolean;
  /** Limits the permission to one task. */
  task?: string;
  uses?: number;
  lastUsedAt?: number;
};

/** From loosest to strictest. */
export const modes = ["allow", "ask", "deny"] as const;
export type Mode = (typeof modes)[number];
export type Rule = { connector: string; kind: ActionKind; attended: Mode; unattended: Mode };

export type State = {
  actions: ActionRecord[];
  permissions: Permission[];
  rules?: Rule[];
  pendingHours?: number;
  /** Changes the owner made to permissions and rules, newest first. */
  changes?: { at: number; text: string }[];
};

type Request = { action: Action; connector: string; origin: Pick<Origin, "attended" | "task"> };
type Verdict =
  | { status: "approved"; by: Exclude<Approver, "owner">; permissionId?: string }
  | { status: "pending" | "blocked" };

export const isMode = (value: unknown): value is Mode => modes.includes(value as Mode);
export const isOpen = (status: Status) => ["pending", "approved", "running"].includes(status);
export const isActive = (permission: Permission, now: number) =>
  permission.revokedAt === undefined && (permission.expiresAt ?? Number.POSITIVE_INFINITY) > now;

/** Unattended work never gets a looser rule than the owner's own requests. */
export function modeFor(
  rules: Rule[] | undefined,
  kind: ActionKind,
  connector: string,
  attended: boolean,
): Mode {
  const rule = rules?.find((entry) => entry.kind === kind && entry.connector === connector);
  const own = rule?.attended ?? "ask";
  const alone = rule?.unattended ?? "ask";
  const mode = attended || modes.indexOf(own) > modes.indexOf(alone) ? own : alone;
  return mode === "allow" && !definitions[kind].standing ? "ask" : mode;
}

/** What may happen without asking the owner. Kinds without `standing` always need a decision of their own. */
export function authorize(state: State, { action, connector, origin }: Request, now: number): Verdict {
  const mode = modeFor(state.rules, action.kind, connector, origin.attended);
  if (mode === "deny") return { status: "blocked" };
  if (!definitions[action.kind].standing) return { status: "pending" };
  if (mode === "allow") return { status: "approved", by: "policy" };
  const target = scope(action);
  const permission = state.permissions.find(
    (entry) =>
      isActive(entry, now) &&
      entry.kind === action.kind &&
      entry.scope === target &&
      entry.connector === connector &&
      (entry.task === undefined || entry.task === origin.task) &&
      (origin.attended || entry.unattended === true),
  );
  return permission
    ? { status: "approved", by: permission.task ? "task" : "permission", permissionId: permission.id }
    : { status: "pending" };
}

export const originFor = (record: ActionRecord): Pick<Origin, "attended" | "task"> =>
  record.origin ?? { attended: true, task: `action:${record.id}` };

/** Checks an approval again right before execution: rules and permissions may have changed since. */
export function recheck(state: State, record: ActionRecord, now: number): Verdict["status"] {
  const { status } = authorize(
    state,
    { action: record, connector: record.connector, origin: originFor(record) },
    now,
  );
  const byOwner = record.approvedBy ? record.approvedBy === "owner" : record.permissionId === undefined;
  return status === "pending" && byOwner ? "approved" : status;
}

/** When a request or an unused approval lapses. */
export function deadline(
  record: Pick<ActionRecord, "status" | "createdAt" | "updatedAt" | "expiresAt" | "approvedUntil">,
  pendingHours = PENDING_HOURS,
): number {
  if (record.status === "pending") return record.expiresAt ?? record.createdAt + pendingHours * HOUR;
  if (record.status === "approved") return record.approvedUntil ?? record.updatedAt + APPROVAL_TTL;
  return Number.POSITIVE_INFINITY;
}

export function move(record: ActionRecord, status: Status, what: string, now: number) {
  record.status = status;
  record.updatedAt = now;
  record.events ??= [];
  record.events.push({ at: now, what });
}

export function approve(record: ActionRecord, by: Approver, permissionId: string | undefined, now: number) {
  record.approvedBy = by;
  record.approvedUntil = now + APPROVAL_TTL;
  if (permissionId !== undefined) record.permissionId = permissionId;
  move(record, "approved", approvals[by], now);
}

export const approvals: Record<Approver, string> = {
  owner: "Approved by you",
  task: "Allowed by a permission for this task",
  permission: "Allowed by a standing permission",
  policy: "Allowed by the connector rule",
};

/** Back to the owner, with a full review period. */
export function reopen(state: State, record: ActionRecord, what: string, now: number) {
  delete record.permissionId;
  delete record.approvedBy;
  delete record.approvedUntil;
  record.expiresAt = now + (state.pendingHours ?? PENDING_HOURS) * HOUR;
  move(record, "pending", what, now);
}

export const lapsed = (state: State, now: number) =>
  state.actions.some((record) => deadline(record, state.pendingHours) <= now);

export function sweep(state: State, now: number) {
  for (const record of state.actions) {
    if (deadline(record, state.pendingHours) > now) continue;
    const what =
      record.status === "pending" ? "Expired before a decision" : "The approval expired before it started";
    move(record, "expired", what, now);
  }
}

export function change(state: State, text: string, now: number) {
  state.changes = [{ at: now, text }, ...(state.changes ?? [])].slice(0, KEEP_CHANGES);
}

/** Drops the oldest finished records. Open ones always stay. */
export function trim(state: State, now: number) {
  const settled = state.actions.filter((record) => !isOpen(record.status));
  if (settled.length > KEEP_SETTLED) {
    const old = new Set(settled.slice(0, settled.length - KEEP_SETTLED).map((record) => record.id));
    state.actions = state.actions.filter((record) => !old.has(record.id));
  }
  const closed = state.permissions.filter((permission) => !isActive(permission, now));
  if (closed.length > KEEP_CLOSED_PERMISSIONS) {
    const old = new Set(closed.slice(0, closed.length - KEEP_CLOSED_PERMISSIONS).map(({ id }) => id));
    state.permissions = state.permissions.filter((permission) => !old.has(permission.id));
  }
}
