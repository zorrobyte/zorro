/**
 * What the plugin remembers, and every change a delivery can go through. The changes work on documents inside a
 * transaction and do no I/O. No alert text, address or token is stored, only which kind of alert it is.
 */
import { defineDoc } from "@earendil-works/pi-durable";
import type { Zorro } from "../../src/plugin.ts";

export type Kind = "chat" | "approval";

export type Delivery = {
  id: string;
  kind: Kind;
  /**
   * "sent": the server accepted it, which does not prove that the phone showed it. "unknown": the request may or may
   * not have arrived, so only the owner can send it again. "cancelled": the owner switched these alerts off first.
   */
  status: "pending" | "sending" | "sent" | "failed" | "unknown" | "cancelled";
  createdAt: number;
  /** When it last entered the queue: on creation or when the owner asked to retry it. */
  queuedAt: number;
  attempts: number;
  /** Automatic attempts that remain. */
  triesLeft: number;
  /** Present while it waits for another attempt. */
  nextAttemptAt?: number;
  lastAttemptAt?: number;
  sentAt?: number;
  /** The server's answer to the last attempt, if there was one. */
  httpStatus?: number;
  error?: string;
};

/** How one request ended. "unsent": shutdown came first, so no request was made. */
export type Outcome =
  | { status: "sent"; httpStatus: number }
  | { status: "retry"; error: string; httpStatus?: number; retryAfter?: number }
  | { status: "failed" | "unknown"; error: string; httpStatus?: number }
  | { status: "unsent" };

type State = {
  enabled: boolean;
  /** Present while approval alerts are on: when that began, and the waiting approvals already queued for an alert. */
  approvals?: { since: number; alerted: string[] };
  /** Newest chat entry that was history at startup or that an alert was queued for. Only goes up. */
  watermark: number;
  lastSentAt?: number;
  lastError?: string;
};

/** Oldest first, which is also the order of sending. */
type Box = { deliveries: Delivery[] };

export const Notify = defineDoc<State>({
  kind: "zorro.notify",
  version: 1,
  scope: "session",
  initial: () => ({ enabled: false, watermark: 0 }),
  checkpointWhen: () => true,
});

export const Outbox = defineDoc<Box>({
  kind: "zorro.notify-outbox",
  version: 1,
  scope: "session",
  initial: () => ({ deliveries: [] }),
  checkpointWhen: () => true,
});

export const MAX_ATTEMPTS = 8;
const MAX_DELAY = 3_600_000;
/** An alert older than this says nothing useful anymore. */
export const MAX_AGE = 86_400_000;
const KEEP = 50;

export const INTERRUPTED = "Interrupted by shutdown; it may or may not have arrived.";

/** Applies one of the changes below, or several, in a single transaction. */
export const change = <T>(zorro: Zorro, work: (box: Box, state: State) => T) =>
  zorro.harness.commit(async (tx) => work(await tx.doc(Outbox), await tx.doc(Notify)), zorro.ctx);

const wanted = (state: State, kind: Kind) => (kind === "chat" ? state.enabled : !!state.approvals);
const isOpen = ({ status }: Delivery) => status === "pending" || status === "sending";

function removeWhere(box: Box, matches: (delivery: Delivery) => boolean): number {
  let removed = 0;
  for (let index = box.deliveries.length - 1; index >= 0; index--)
    if (matches(box.deliveries[index]!)) {
      box.deliveries.splice(index, 1);
      removed++;
    }
  return removed;
}

function end(delivery: Delivery, state: State, status: "failed" | "unknown", error: string) {
  delivery.status = status;
  delivery.error = error;
  state.lastError = error;
  delete delivery.nextAttemptAt;
}

function drop(delivery: Delivery) {
  delivery.status = "cancelled";
  delete delivery.nextAttemptAt;
}

/** Adds an alert, unless one of its kind still waits: the text is the same, so that one covers both. */
export function enqueue(box: Box, kind: Kind, now: number) {
  if (box.deliveries.some((delivery) => delivery.kind === kind && delivery.status === "pending")) return;
  box.deliveries.push({
    id: crypto.randomUUID(),
    kind,
    status: "pending",
    createdAt: now,
    queuedAt: now,
    attempts: 0,
    triesLeft: MAX_ATTEMPTS,
  });
  while (box.deliveries.length > KEEP) {
    const oldest = box.deliveries.findIndex((delivery) => !isOpen(delivery));
    if (oldest < 0) break;
    box.deliveries.splice(oldest, 1);
  }
}

type Claim = { before: Delivery } | { wait: number };

/**
 * Marks the first waiting alert as being sent and returns how it was before, or how long to wait for it. There is one
 * worker, so an alert that is already marked lost its outcome in a crash.
 */
export function claim(box: Box, state: State, now: number): Claim | undefined {
  for (const delivery of box.deliveries) {
    if (delivery.status === "sending") end(delivery, state, "unknown", INTERRUPTED);
    if (delivery.status !== "pending") continue;
    if (!wanted(state, delivery.kind)) drop(delivery);
    else if (now - delivery.queuedAt >= MAX_AGE)
      end(delivery, state, "failed", "The alert waited too long to be sent.");
  }
  const next = box.deliveries.find((delivery) => delivery.status === "pending");
  if (!next) return undefined;
  if (next.nextAttemptAt !== undefined && next.nextAttemptAt > now)
    return { wait: Math.min(next.nextAttemptAt - now, MAX_AGE) };
  const before = { ...next };
  next.status = "sending";
  next.attempts++;
  next.triesLeft--;
  next.lastAttemptAt = now;
  delete next.nextAttemptAt;
  return { before };
}

/** Records how the request for a claimed alert ended. `delay` is the wait after a first failure; it then doubles. */
export function settle(
  box: Box,
  state: State,
  before: Delivery,
  outcome: Outcome,
  delay: number,
  now: number,
) {
  const index = box.deliveries.findIndex(({ id }) => id === before.id);
  const delivery = box.deliveries[index];
  if (delivery?.status !== "sending") return;
  if (outcome.status === "unsent") {
    box.deliveries[index] = before;
    return;
  }
  if (outcome.httpStatus === undefined) delete delivery.httpStatus;
  else delivery.httpStatus = outcome.httpStatus;
  if (outcome.status === "sent") {
    delivery.status = "sent";
    delivery.sentAt = now;
    state.lastSentAt = now;
    delete delivery.error;
    delete state.lastError;
    return;
  }
  if (outcome.status !== "retry") {
    end(delivery, state, outcome.status, outcome.error);
    return;
  }
  const backoff = Math.min(delay * 2 ** (MAX_ATTEMPTS - delivery.triesLeft - 1), MAX_DELAY);
  const nextAttemptAt = now + Math.max(backoff, outcome.retryAfter ?? 0);
  if (delivery.triesLeft < 1 || nextAttemptAt >= delivery.queuedAt + MAX_AGE) {
    end(delivery, state, "failed", outcome.error);
    return;
  }
  delivery.status = "pending";
  delivery.nextAttemptAt = nextAttemptAt;
  delivery.error = outcome.error;
  state.lastError = outcome.error;
  // The retry also covers what arrived during the request.
  removeWhere(
    box,
    (other) =>
      other.id !== before.id &&
      other.kind === before.kind &&
      other.status === "pending" &&
      other.attempts === 0,
  );
}

/** For a switch turned off: nothing of this kind starts another request, also after it is turned on again. */
export function cancel(box: Box, kind: Kind) {
  for (const delivery of box.deliveries) {
    if (delivery.kind !== kind) continue;
    if (delivery.status === "pending") drop(delivery);
    else if (delivery.status === "sending") delivery.triesLeft = 0;
  }
}

/** Puts a failed or unknown alert at the end of the queue with a new set of attempts. */
export function requeue(
  box: Box,
  state: State,
  id: string,
  now: number,
): "queued" | "missing" | "settled" | "off" {
  const index = box.deliveries.findIndex((delivery) => delivery.id === id);
  const found = box.deliveries[index];
  if (!found) return "missing";
  if (found.status !== "failed" && found.status !== "unknown") return "settled";
  if (!wanted(state, found.kind)) return "off";
  const again: Delivery = { ...found, status: "pending", queuedAt: now, triesLeft: MAX_ATTEMPTS };
  box.deliveries.splice(index, 1);
  box.deliveries.push(again);
  return "queued";
}

/** Forgets every alert that is done, and the last error. What still waits stays. */
export function clear(box: Box, state: State): number {
  delete state.lastError;
  return removeWhere(box, (delivery) => !isOpen(delivery));
}
