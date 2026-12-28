/**
 * Optional push notifications to the owner's phone through an ntfy topic they configure:
 *
 *   plugins:
 *     notify:
 *       url: https://ntfy.example.com/my-topic
 *       tokenEnv: ZORRO_NTFY_TOKEN   # optional: name of the variable in secrets.env that holds the token
 *       message: Zorro has a new message for you.   # optional: fixed text, never chat content
 *       approvalSeconds: 15                         # optional: how often to look for waiting approvals
 *
 * Nothing is sent without a url, nor before the owner switches it on with POST /notify. Alerts for new messages and
 * for actions that wait for approval have separate switches.
 */
import { type Cursor, defineDoc, type EntryRecord } from "@earendil-works/pi-durable";
import { toMessage } from "../../src/history.ts";
import type { Plugin } from "../../src/plugin.ts";

const DEFAULT_MESSAGE = "Zorro has a new message for you.";
const APPROVAL_MESSAGE = "Zorro needs your approval for an action.";
const SEND_TIMEOUT = 10_000;
const STOP_TIMEOUT = 2_000;
const REOPEN_DELAY = 5_000;

type Kind = "chat" | "approval";

const Notify = defineDoc<{
  enabled: boolean;
  /** Present while approval alerts are on: when that began, and the waiting approvals already claimed for an alert. */
  approvals?: { since: number; alerted: string[] };
  /** Newest chat entry that was history at startup or that a notification was claimed for. Only goes up. */
  watermark: number;
  lastSentAt?: number;
  lastError?: string;
}>({
  kind: "zorro.notify",
  version: 1,
  scope: "session",
  initial: () => ({ enabled: false, watermark: 0 }),
  checkpointWhen: () => true,
});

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
  const approvalDelay = Number(options.approvalSeconds ?? 15) * 1000;
  if (!Number.isFinite(approvalDelay) || approvalDelay < 1 || approvalDelay > 3_600_000)
    throw new Error("notify.approvalSeconds must be a positive number of at most 3600.");
  const log = (text: string) => zorro.log("notify", text);

  let enabled = false;
  let approvals: { since: number; alerted: string[] } | undefined;
  let watermark = 0;
  let lastSentAt: number | undefined;
  let lastError: string | undefined;

  let stopping = false;
  const pending = new Set<Kind>();
  let sending: Promise<void> | undefined;
  let checking: Promise<void> | undefined;
  let approvalTimer: ReturnType<typeof setTimeout> | undefined;
  let request: AbortController | undefined;
  let opening: Promise<void> | undefined;
  let reopenTimer: ReturnType<typeof setTimeout> | undefined;
  let closeWatch: (() => unknown) | undefined;

  const status = () => ({
    configured: endpoint !== undefined,
    enabled,
    ...(approvals ? { approvals: true } : {}),
    ...(lastError === undefined ? {} : { lastError }),
    ...(lastSentAt === undefined ? {} : { lastSentAt }),
  });
  const wanted = (kind: Kind) => (kind === "chat" ? enabled : approvals !== undefined);

  /** One attempt. Returns what went wrong, in our own words: fetch errors can quote the token or the URL. */
  const post = async (url: URL, body: string): Promise<string | undefined> => {
    const headers: Record<string, string> = { "content-type": "text/plain; charset=utf-8" };
    if (tokenEnv !== undefined) {
      const token = process.env[tokenEnv]?.trim();
      if (!token || !/^[\x21-\x7e]+$/.test(token)) return "The access token is missing or invalid.";
      headers.authorization = `Bearer ${token}`;
    }
    const controller = new AbortController();
    request = controller;
    const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT);
    try {
      // A redirect counts as a failure, so the token only ever goes to the configured address.
      const response = await fetch(url, {
        method: "POST",
        headers,
        body,
        redirect: "manual",
        signal: controller.signal,
      });
      await response.body?.cancel().catch(() => {});
      return response.ok ? undefined : `The server answered HTTP ${response.status}.`;
    } catch {
      if (stopping) return "Interrupted by shutdown; it may or may not have arrived.";
      if (controller.signal.aborted) return "The server took too long; it may or may not have arrived.";
      return "The connection failed; it may or may not have arrived.";
    } finally {
      clearTimeout(timer);
      request = undefined;
    }
  };

  const drain = async (url: URL) => {
    try {
      // A kind that arrives again during its own request comes back into this loop.
      for (const kind of pending) {
        pending.delete(kind);
        if (stopping) break;
        if (!wanted(kind)) continue;
        const error = await post(url, kind === "chat" ? message : APPROVAL_MESSAGE);
        lastError = error;
        if (error === undefined) lastSentAt = Date.now();
        else log(error);
        await zorro.harness.commit(async (tx) => {
          const state = await tx.doc(Notify);
          if (error === undefined) {
            state.lastSentAt = lastSentAt;
            delete state.lastError;
          } else state.lastError = error;
        }, zorro.ctx);
      }
    } catch {
      log("could not save the delivery status");
    } finally {
      pending.clear();
      sending = undefined;
    }
  };

  /** What arrives during a request shares the next one of its kind: the text is the same for all of them. */
  const notify = (kind: Kind) => {
    if (!endpoint || !wanted(kind) || stopping) return;
    pending.add(kind);
    sending ??= drain(endpoint);
  };

  /** Alerts once for each approval that began waiting after the owner asked for these alerts. */
  const checkApprovals = async () => {
    const current = approvals;
    if (!current) return;
    const waiting = (await zorro.services.pendingApprovals?.()) ?? [];
    const alerted = waiting.filter((item) => item.createdAt >= current.since).map((item) => item.id);
    if (stopping || alerted.every((id) => current.alerted.includes(id))) return;
    // Claimed before sending, as for messages.
    const claimed = await zorro.harness.commit(async (tx) => {
      const state = await tx.doc(Notify);
      if (state.approvals?.since !== current.since) return false;
      state.approvals.alerted = [...alerted];
      return true;
    }, zorro.ctx);
    if (!claimed || approvals !== current) return;
    approvals = { since: current.since, alerted };
    notify("approval");
  };

  const scheduleApprovals = () => {
    if (stopping) return;
    approvalTimer = setTimeout(() => {
      checking = checkApprovals()
        .catch(() => log("could not check for waiting approvals"))
        .finally(scheduleApprovals);
    }, approvalDelay);
  };

  const observe = async (entries: readonly EntryRecord[]) => {
    const fresh = entries.filter((entry) => entry.id > watermark);
    if (!fresh.length) return;
    const through = fresh.reduce((newest, entry) => Math.max(newest, entry.id), watermark);
    watermark = through;
    if (!enabled || !fresh.some(forOwner)) return;
    // Claimed before sending: a crash can lose a notification but never repeat one.
    try {
      await zorro.harness.commit(async (tx) => {
        const state = await tx.doc(Notify);
        state.watermark = Math.max(state.watermark, through);
      }, zorro.ctx);
    } catch {
      log("could not save progress; skipped a notification");
      return;
    }
    notify("chat");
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
      "GET /notify": () => Response.json(status()),

      "POST /notify": async (incoming) => {
        const body = (await incoming.json().catch(() => null)) ?? {};
        const changes = [body.enabled, body.approvals].filter((value) => value !== undefined);
        if (!changes.length || changes.some((value) => typeof value !== "boolean"))
          return new Response("Expected { enabled: boolean } or { approvals: boolean }", { status: 400 });
        if (!endpoint) return new Response("Set plugins.notify.url in config.yaml first", { status: 409 });
        const nextEnabled: boolean = body.enabled ?? enabled;
        const switched = body.approvals !== undefined && body.approvals !== (approvals !== undefined);
        const nextApprovals = body.approvals ? { since: Date.now(), alerted: [] } : undefined;
        await zorro.harness.commit(async (tx) => {
          const state = await tx.doc(Notify);
          state.enabled = nextEnabled;
          if (!switched) return;
          if (nextApprovals) state.approvals = { ...nextApprovals, alerted: [] };
          else delete state.approvals;
        }, zorro.ctx);
        enabled = nextEnabled;
        if (switched) approvals = nextApprovals;
        return Response.json(status());
      },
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
      ({ enabled, watermark, lastSentAt, lastError } = state);
      if (state.approvals)
        approvals = { since: state.approvals.since, alerted: [...state.approvals.alerted] };
      await open();
      scheduleApprovals();
    },

    async stop() {
      stopping = true;
      clearTimeout(reopenTimer);
      clearTimeout(approvalTimer);
      request?.abort();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const bound = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, STOP_TIMEOUT);
      });
      try {
        await Promise.race([Promise.all([closeWatch?.(), opening, sending, checking]), bound]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
};
export default plugin;
