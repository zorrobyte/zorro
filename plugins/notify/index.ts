/**
 * Optional push notifications to the owner's phone through an ntfy topic they configure:
 *
 *   plugins:
 *     notify:
 *       url: https://ntfy.example.com/my-topic
 *       tokenEnv: ZORRO_NTFY_TOKEN   # optional: name of the variable in secrets.env that holds the token
 *       message: Zorro has a new message for you.   # optional: fixed text, never chat content
 *       approvalSeconds: 15                         # optional: how often to look for waiting approvals
 *       retrySeconds: 30                            # optional: wait before the first retry; it then doubles
 *
 * Nothing is sent without a url, nor before the owner switches it on with POST /notify. Alerts for new messages and
 * for actions that wait for approval have separate switches. New messages are those in the main chat and, see side.ts,
 * in the owner's side chats. Alerts go through a durable outbox: see outbox.ts for what can happen to one and worker.ts
 * for the sending.
 */
import type { Cursor, EntryRecord } from "@earendil-works/pi-durable";
import { toMessage } from "../../src/history.ts";
import type { Plugin } from "../../src/plugin.ts";
import { cancel, change, clear, enqueue, Notify, Outbox, requeue } from "./outbox.ts";
import { watchSideChats } from "./side.ts";
import { createWorker } from "./worker.ts";

const DEFAULT_MESSAGE = "Zorro has a new message for you.";
const APPROVAL_MESSAGE = "Zorro needs your approval for an action.";
const STOP_TIMEOUT = 2_000;
const REOPEN_DELAY = 5_000;
/** How many approvals are remembered as alerted. Far more than can wait at once. */
const MAX_ALERTED = 500;

/** The topic URL, or undefined when not configured. Errors never repeat the value: it may hold a password. */
function parseEndpoint(value: unknown): URL | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || !URL.canParse(value)) throw new Error("notify.url must be a valid URL.");
  const url = new URL(value);
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new Error("notify.url must be an HTTP or HTTPS URL.");
  if (url.username || url.password || url.search || url.hash)
    throw new Error("notify.url must not contain credentials, a query or a fragment. Use notify.tokenEnv.");
  if (!/\/[-\w]{1,64}$/.test(url.pathname)) throw new Error("notify.url must end in an ntfy topic name.");
  return url;
}

/** A setting in seconds, as milliseconds. */
function parseSeconds(name: string, value: unknown, fallback: number): number {
  const delay = Number(value ?? fallback) * 1000;
  if (!Number.isFinite(delay) || delay < 1 || delay > 3_600_000)
    throw new Error(`notify.${name} must be a positive number of at most 3600.`);
  return delay;
}

/** Something new for the owner to read: a nudge or a finished reply, not a step on the way to one. */
function forOwner(entry: EntryRecord): boolean {
  if (toMessage(entry)?.role !== "zorro") return false;
  if (entry.kind === "zorro.nudge") return true;
  const message = entry.model?.[0];
  return message?.role === "assistant" && (message.stopReason === "stop" || message.stopReason === "length");
}

const plugin: Plugin = (zorro, options) => {
  const endpoint = parseEndpoint(options.url);
  const { tokenEnv, message = DEFAULT_MESSAGE } = options;
  if (tokenEnv !== undefined && (typeof tokenEnv !== "string" || !/^[A-Za-z_]\w*$/.test(tokenEnv)))
    throw new Error("notify.tokenEnv must be the name of an environment variable.");
  if (typeof message !== "string" || !message.trim()) throw new Error("notify.message must be some text.");
  if (
    tokenEnv &&
    endpoint?.protocol === "http:" &&
    !["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname)
  )
    throw new Error("Use HTTPS for authenticated phone alerts.");
  const approvalDelay = parseSeconds("approvalSeconds", options.approvalSeconds, 15);
  const retryDelay = parseSeconds("retrySeconds", options.retrySeconds, 30);
  const log = (text: string) => zorro.log("notify", text);
  const worker =
    endpoint &&
    createWorker(zorro, {
      url: endpoint,
      tokenEnv,
      texts: { chat: message, approval: APPROVAL_MESSAGE },
      retryDelay,
    });

  let enabled = false;
  let approvals: { since: number; alerted: string[] } | undefined;
  let watermark = 0;

  let stopping = false;
  let checking: Promise<void> | undefined;
  let approvalTimer: ReturnType<typeof setTimeout> | undefined;
  let opening: Promise<void> | undefined;
  let reopenTimer: ReturnType<typeof setTimeout> | undefined;
  let closeWatch: (() => unknown) | undefined;
  let closeSide: (() => Promise<void>) | undefined;

  const deliveries = async () => (await zorro.harness.snapshot(Outbox, zorro.ctx))?.deliveries ?? [];

  const status = async () => {
    if (!endpoint) return { configured: false, enabled: false };
    const state = await zorro.harness.snapshot(Notify, zorro.ctx);
    const nextRetryAt = (await deliveries()).find((item) => item.status === "pending")?.nextAttemptAt;
    return {
      configured: true,
      enabled,
      ...(approvals ? { approvals: true } : {}),
      ...(state?.lastError === undefined ? {} : { lastError: state.lastError }),
      ...(state?.lastSentAt === undefined ? {} : { lastSentAt: state.lastSentAt }),
      ...(nextRetryAt === undefined ? {} : { nextRetryAt }),
    };
  };

  /** Alerts once for each approval that began waiting after the owner asked for these alerts. */
  const checkApprovals = async () => {
    const current = approvals;
    if (!current) return;
    const waiting = ((await zorro.services.pendingApprovals?.()) ?? [])
      .filter((item) => item.createdAt >= current.since)
      .map((item) => item.id);
    if (stopping || waiting.every((id) => current.alerted.includes(id))) return;
    // Ids that are missing now stay for a while: a plugin that could not be read for a moment is no reason to alert twice.
    const alerted = [...current.alerted.filter((id) => !waiting.includes(id)), ...waiting].slice(
      -MAX_ALERTED,
    );
    const queued = await change(zorro, (box, state) => {
      if (state.approvals?.since !== current.since) return false;
      state.approvals.alerted = [...alerted];
      enqueue(box, "approval", Date.now());
      return true;
    });
    if (!queued || approvals !== current) return;
    approvals = { since: current.since, alerted };
    worker?.wake();
  };

  const scheduleApprovals = () => {
    if (stopping) return;
    approvalTimer = setTimeout(() => {
      checking = checkApprovals()
        .catch(() => log("could not check for waiting approvals"))
        .finally(scheduleApprovals);
    }, approvalDelay);
  };

  /** Queues an alert for new messages. `through` is the newest entry of the main chat that it covers, if any. */
  const alertChat = async (through = 0) => {
    try {
      // Together, so that an entry is queued once or not at all.
      await change(zorro, (box, state) => {
        state.watermark = Math.max(state.watermark, through);
        if (state.enabled) enqueue(box, "chat", Date.now());
      });
    } catch {
      log("could not save progress; skipped a notification");
      return;
    }
    worker?.wake();
  };

  const observe = async (entries: readonly EntryRecord[]) => {
    const fresh = entries.filter((entry) => entry.id > watermark);
    if (!fresh.length) return;
    const through = fresh.reduce((newest, entry) => Math.max(newest, entry.id), watermark);
    watermark = through;
    if (enabled && fresh.some(forOwner)) await alertChat(through);
  };

  const open = async () => {
    const { main, ctx } = zorro;
    const watch = await main.watch(ctx);
    try {
      // What arrived while no watch was open.
      const query = {
        order: "ascending" as const,
        minEntryId: (watermark || undefined) as EntryRecord["id"] | undefined,
      };
      const missed: EntryRecord[] = [];
      let cursor: Cursor | undefined;
      do {
        const page = await main.entries(query, 200, cursor, ctx);
        missed.push(...page.items);
        cursor = page.next;
      } while (cursor && !stopping);
      await observe(missed);
    } catch (error) {
      await watch.stop();
      throw error;
    }
    if (stopping) {
      await watch.stop();
      return;
    }
    closeWatch = () => watch.stop();
    let ended = false;
    watch.start(async (call) => {
      if (ended) return;
      if (call.kind === "value") return observe(call.value.entries);
      ended = true;
      closeWatch = undefined;
      void watch.stop();
      reopen();
    });
  };

  const reopen = () => {
    if (stopping) return;
    reopenTimer = setTimeout(() => {
      opening = open().catch(() => {
        log("could not watch the chat; trying again");
        reopen();
      });
    }, REOPEN_DELAY);
  };

  return {
    routes: {
      "GET /notify": async () => Response.json(await status()),

      "POST /notify": async (incoming) => {
        const body = (await incoming.json().catch(() => null)) ?? {};
        const changes = [body.enabled, body.approvals].filter((value) => value !== undefined);
        if (!changes.length || changes.some((value) => typeof value !== "boolean"))
          return new Response("Expected { enabled: boolean } or { approvals: boolean }", { status: 400 });
        if (!endpoint) return new Response("Set plugins.notify.url in config.yaml first", { status: 409 });
        const nextEnabled: boolean = body.enabled ?? enabled;
        const switched = body.approvals !== undefined && body.approvals !== (approvals !== undefined);
        const nextApprovals = body.approvals ? { since: Date.now(), alerted: [] } : undefined;
        await change(zorro, (box, state) => {
          state.enabled = nextEnabled;
          if (!nextEnabled) cancel(box, "chat");
          if (!switched) return;
          if (nextApprovals) state.approvals = { ...nextApprovals, alerted: [] };
          else {
            delete state.approvals;
            cancel(box, "approval");
          }
        });
        enabled = nextEnabled;
        if (switched) approvals = nextApprovals;
        worker?.wake();
        return Response.json(await status());
      },

      "GET /notify/deliveries": async () => Response.json({ deliveries: (await deliveries()).toReversed() }),

      "POST /notify/retry": async (incoming) => {
        const id = (await incoming.json().catch(() => null))?.id;
        if (typeof id !== "string") return new Response("Expected { id: string }", { status: 400 });
        if (!endpoint) return new Response("Set plugins.notify.url in config.yaml first", { status: 409 });
        const result = await change(zorro, (box, state) => requeue(box, state, id, Date.now()));
        if (result === "missing") return new Response("No such alert", { status: 404 });
        if (result === "settled")
          return new Response("Only a failed or unknown alert can be retried", { status: 409 });
        if (result === "off") return new Response("Turn on these alerts first", { status: 409 });
        worker?.wake();
        return Response.json({ queued: true });
      },

      "POST /notify/clear": async () => Response.json({ cleared: await change(zorro, clear) }),
    },

    async start() {
      if (!endpoint) return;
      const { harness, main, ctx } = zorro;
      await harness.commit(async (tx) => {
        const state = await tx.doc(Notify);
        state.watermark = Math.max(state.watermark, (await tx.latestEntryId(main.id)) ?? 0);
      }, ctx);
      const state = await harness.snapshot(Notify, ctx);
      if (!state) throw new Error("Missing notification state.");
      ({ enabled, watermark } = state);
      if (state.approvals)
        approvals = { since: state.approvals.since, alerted: [...state.approvals.alerted] };
      closeSide = watchSideChats(
        zorro,
        (entry) => enabled && forOwner(entry),
        () => alertChat(),
      );
      await open();
      scheduleApprovals();
      // What was still waiting when Zorro last stopped.
      worker?.wake();
    },

    async stop() {
      stopping = true;
      clearTimeout(reopenTimer);
      clearTimeout(approvalTimer);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const bound = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, STOP_TIMEOUT);
      });
      try {
        await Promise.race([
          Promise.all([closeWatch?.(), closeSide?.(), opening, worker?.stop(), checking]),
          bound,
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
};
export default plugin;
