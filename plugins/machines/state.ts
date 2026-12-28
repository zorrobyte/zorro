import { defineDoc } from "@earendil-works/pi-durable";
import type { Command, Platform } from "./settings.ts";

const HOUR = 3_600_000;
export const PENDING_MS = 24 * HOUR;
export const APPROVED_MS = HOUR;
export const RECEIPT_MS = 24 * HOUR;
export const MAX_RECEIPTS = 500;
export const MAX_PENDING = 50;
export const MAX_OPEN_PER_MACHINE = 12;
const KEEP_PER_MACHINE = 20;
const KEEP_SETTLED = 120;

export type Status =
  | "pending"
  | "approved"
  | "running"
  | "succeeded"
  | "failed"
  | "uncertain"
  | "denied"
  | "blocked"
  | "expired";

export type Source = "owner" | "assistant" | "schedule";

/** Owner-visible records. All times are ISO 8601 strings and all durations are milliseconds. */
export type Run = {
  id: string;
  machineId: string;
  machineLabel: string;
  target: string;
  platform: Platform;
  transport: "ssh" | "local";
  source: Source;
  commandId?: string;
  commandLabel?: string;
  command: string;
  consequences: string;
  status: Status;
  requestedAt: string;
  updatedAt: string;
  expiresAt?: string;
  decidedAt?: string;
  startedAt?: string;
  endedAt?: string;
  timeoutMs: number;
  durationMs?: number;
  output?: string;
  error?: string;
  exitCode?: number;
  truncated?: boolean;
};

export type MachineView = {
  id: string;
  label: string;
  platform: Platform;
  transport: "ssh" | "local";
  target: string;
  allowOneOff: boolean;
  allowScheduled: boolean;
  commands: Command[];
  timeoutMs: number;
  status: "unchecked" | "reachable" | "unknown";
  lastContactAt?: string;
};

export type State = { enabled: boolean; machines: MachineView[]; runs: Run[]; problem?: string };

/** Metadata for the approval inbox and activity consumers. Exact review details exist while pending. */
export type RequestRun = Pick<
  Run,
  | "id"
  | "machineId"
  | "machineLabel"
  | "platform"
  | "transport"
  | "source"
  | "commandId"
  | "status"
  | "requestedAt"
  | "updatedAt"
  | "expiresAt"
  | "decidedAt"
  | "startedAt"
  | "endedAt"
  | "timeoutMs"
  | "durationMs"
  | "exitCode"
> &
  Partial<Pick<Run, "command" | "commandLabel" | "target" | "consequences">>;

export type Requests = { enabled: boolean; runs: RequestRun[] };

export function toRequest(run: Run): RequestRun {
  return {
    id: run.id,
    machineId: run.machineId,
    machineLabel: run.machineLabel,
    platform: run.platform,
    transport: run.transport,
    source: run.source,
    commandId: run.commandId,
    status: run.status,
    requestedAt: run.requestedAt,
    updatedAt: run.updatedAt,
    expiresAt: run.expiresAt,
    decidedAt: run.decidedAt,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    timeoutMs: run.timeoutMs,
    durationMs: run.durationMs,
    exitCode: run.exitCode,
    ...(run.status === "pending"
      ? {
          command: run.command,
          commandLabel: run.commandLabel,
          target: run.target,
          consequences: run.consequences,
        }
      : {}),
  };
}

export type Record = Run & {
  /** The policy plus actual host identity approved by the owner. */
  targetKey: string;
  /** The configured destination, command catalog and limits, independent of current trust files. */
  policyKey: string;
};
export type Receipt = { requestId: string; signature: string; runId: string; expiresAt: number };
export type Ledger = { runs: Record[]; receipts: Receipt[] };

export const MachineRuns = defineDoc<Ledger>({
  kind: "zorro.machines",
  version: 1,
  scope: "session",
  initial: () => ({ runs: [], receipts: [] }),
  checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 32,
});

export const Proposal = defineDoc<{ runId?: string }>({
  kind: "zorro.machines.proposal",
  version: 1,
  scope: "task",
  initial: () => ({}),
  checkpointWhen: () => true,
});

export const iso = (time: number) => new Date(time).toISOString();

export const isOpen = (status: Status) =>
  status === "pending" || status === "approved" || status === "running";

export const toRun = ({ policyKey: _policy, targetKey: _target, ...run }: Record): Run => run;

export function transition(record: Record, status: Status, now: number, error?: string) {
  const at = iso(now);
  record.status = status;
  record.updatedAt = at;
  if (status === "approved") {
    record.decidedAt = at;
    record.expiresAt = iso(now + APPROVED_MS);
  } else {
    delete record.expiresAt;
    if (status === "running") record.startedAt = at;
    if (status === "denied") record.decidedAt = at;
    if (!isOpen(status)) {
      record.endedAt = at;
      if (record.startedAt) record.durationMs = Math.max(0, now - Date.parse(record.startedAt));
    }
  }
  if (error) record.error = error;
}

export const elapsed = (run: Run, now: number) =>
  (run.status === "pending" || run.status === "approved") &&
  run.expiresAt !== undefined &&
  Date.parse(run.expiresAt) <= now;

export function sweep(ledger: Ledger, now: number) {
  for (const record of ledger.runs) {
    if (elapsed(record, now))
      transition(
        record,
        "expired",
        now,
        record.status === "pending"
          ? "The request expired before a decision."
          : "The approval expired before the command started.",
      );
  }
  ledger.receipts = ledger.receipts.filter((receipt) => receipt.expiresAt > now);
}

export function trim(ledger: Ledger) {
  const byMachine = new Map<string, number>();
  let settled = 0;
  ledger.runs = ledger.runs.filter((record) => {
    if (isOpen(record.status)) return true;
    const count = byMachine.get(record.machineId) ?? 0;
    if (count >= KEEP_PER_MACHINE || settled >= KEEP_SETTLED) return false;
    byMachine.set(record.machineId, count + 1);
    settled++;
    return true;
  });
}
