/**
 * Opt-in channels through apps the owner already connected in Composio: a Telegram chat with the owner, and quiet
 * checks of Gmail and Google Calendar that hand changes to the proactive plugin. See README.md.
 *
 * One durable task per channel decides when to check it. What a check does is in telegram.ts and observe.ts.
 */
import { defineSignal, defineTask, type Tx } from "@earendil-works/pi-durable";
import { lit } from "@earendil-works/pi-schema";
import type { Plugin } from "../../src/plugin.ts";
import { readJson } from "../actions/json.ts";
import { day, minute } from "../proactive/policy.ts";
import { observe } from "./observe.ts";
import { PAGE, PAGE_POLICY } from "./page.ts";
import { screened } from "./private.ts";
import { bounded, type Json } from "./results.ts";
import {
  apps,
  type Channel,
  Channels,
  type Feed,
  isFeed,
  type Job,
  type Name,
  names,
  off,
  type State,
} from "./state.ts";
import { deliver, receive } from "./telegram.ts";

export { compare } from "./compare.ts";

declare module "../../src/plugin.ts" {
  interface Services {
    /**
     * Asks for a check of a feed now instead of at its next time. True when one will follow; false while the channel
     * is off or proactive reviews are paused. It takes no data: the check reads the app itself.
     */
    wakeChannel?(name: "gmail" | "calendar"): Promise<boolean>;
  }
}

const CALL_TIMEOUT = 45_000;
const STATUS_TIMEOUT = 10_000;
/** How often to see whether an awaited answer is finished. This reads local state only. */
const ANSWER_EVERY = 1_000;
/** Failed checks in a row before the owner hears about it, once. */
const DEGRADED_AFTER = 4;
/** The least time from the start of one check to one that was asked for, however often it was. */
const WAKE_SPACING = minute;

const Wake = defineSignal({ name: "zorro.channel-wake", version: 1, schema: lit(true) });
const checkpoint = { phase: "check" } as const;
const terminal = { status: "terminal", outcome: { status: "completed", result: null } } as const;

/** When to check next. While an app fails, requests do not shorten the wait. */
const dueAt = ({ nextAt, wakeAt, failures }: Channel) =>
  failures || wakeAt === undefined ? nextAt : Math.min(nextAt, wakeAt);

/** Lets a feed's task sleep until its next check, or until it is woken. */
function rest(channel: Channel) {
  const key = crypto.randomUUID();
  channel.wakeKey = key;
  return { status: "sleeping" as const, checkpoint, until: dueAt(channel), signals: [Wake.key(key)] };
}

const plugin: Plugin = (zorro, options) => {
  const { ctx } = zorro;
  const duration = (key: string, fallback: number, unit: number) => {
    const value = Number(options[key] ?? fallback) * unit;
    if (!Number.isFinite(value) || value < 1 || value > day)
      throw new Error(`channels.${key} must be a positive duration of at most a day.`);
    return Math.ceil(value);
  };
  const telegramEvery = duration("telegramSeconds", 15, 1000);
  const feedEvery = duration("minutes", 5, minute);
  const every = (name: Name) => (name === "telegram" ? telegramEvery : feedEvery);

  /** Whether the app was checked. */
  const run = async (name: Name, job: Job): Promise<boolean> => {
    if (isFeed(name)) {
      await observe(zorro, name, job);
      return true;
    }
    await deliver(zorro, job);
    // Awake early only to look for a finished answer.
    if (job.state.channels.telegram.nextAt > job.now) return false;
    await receive(zorro, job);
    return true;
  };

  const poll = defineTask<{ name: Name }, typeof checkpoint, null>({
    name: "zorro.channels.poll",
    version: 1,
    initial: () => checkpoint,
    phases: {
      check: async (task, runtime, ctx) => {
        const { name } = task.input;
        const { taskId, signal } = runtime;
        if (isFeed(name)) {
          let begun = false as boolean;
          await runtime.commit(async (tx) => {
            begun = false;
            const channel = (await tx.doc(Channels)).channels[name];
            if (channel.taskId !== taskId) return terminal;
            const now = runtime.now();
            if (dueAt(channel) > now) return rest(channel);
            delete channel.wakeAt;
            if (!(await zorro.services.initiative?.enabled(tx))) {
              channel.nextAt = now + every(name);
              return rest(channel);
            }
            // Requests from here on need another check. Still being due means a check that is cut off is repeated.
            delete channel.wakeKey;
            channel.startedAt = now;
            channel.nextAt = now;
            begun = true;
            return undefined;
          }, ctx);
          if (!begun) return;
        }
        const state = await runtime.snapshot(Channels, ctx);
        if (state?.channels[name].taskId !== taskId) {
          await runtime.commit(() => terminal, ctx);
          return;
        }
        const job: Job = {
          now: runtime.now(),
          state: state as State,
          call: async (slug, args) => {
            const { composio } = zorro.services;
            if (!composio) throw new Error("The Composio plugin is off.");
            return bounded(composio.execute(slug, args), CALL_TIMEOUT, signal);
          },
          entry: (id) => runtime.entry(id, ctx),
          commit: async (change) => {
            let current = false;
            await runtime.commit(async (tx) => {
              const doc = await tx.doc(Channels);
              current = doc.channels[name].taskId === taskId;
              if (current) await change(doc, tx);
              return undefined;
            }, ctx);
            return current;
          },
        };

        let checked = false;
        let failure: string | undefined;
        try {
          checked = await run(name, job);
        } catch (error) {
          if (signal.aborted) throw error;
          failure = screened(error instanceof Error ? error.message : String(error)).slice(0, 300);
        }
        await runtime.commit(async (tx) => {
          const { channels, telegram } = await tx.doc(Channels);
          const channel = channels[name];
          if (channel.taskId !== taskId) return terminal;
          const now = runtime.now();
          const { initiative } = zorro.services;
          if (failure !== undefined) {
            channel.failures++;
            channel.lastError = failure;
            channel.nextAt = now + every(name) * 2 ** Math.min(channel.failures - 1, 4);
            delete channel.wakeAt;
            if (channel.failures === DEGRADED_AFTER)
              await initiative
                ?.enqueue(
                  {
                    id: `channel:${name}:degraded:${now}`,
                    source: "Channels",
                    title: `${apps[name].title} checks are failing`,
                    detail: `The last ${DEGRADED_AFTER} checks failed, so new activity there may be missed. Zorro keeps trying. Open /channels for the error.`,
                    requested: true,
                    observedAt: now,
                    expiresAt: now + day,
                  },
                  tx,
                )
                .catch((error) => runtime.report(error));
          } else if (checked) {
            if (channel.failures >= DEGRADED_AFTER)
              await initiative?.withdraw(`channel:${name}:degraded:`, tx);
            channel.failures = 0;
            delete channel.lastError;
            // The time the reading began: what changes during a check counts for the next one.
            channel.checkedAt = job.now;
            channel.nextAt = now + every(name);
          }
          if (isFeed(name)) return rest(channel);
          // After a failure everything waits for the next check, so a reply does not use up its attempts at once.
          const awaiting = telegram.replies.length > 0 && !channel.failures;
          const until = awaiting ? Math.min(channel.nextAt, now + ANSWER_EVERY) : channel.nextAt;
          return { status: "sleeping" as const, checkpoint, until };
        }, ctx);
      },
    },
    abort: (_task, runtime, ctx) =>
      runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
  });
  const createPoll = (tx: Tx, name: Name) =>
    tx.createTask(
      poll,
      { name },
      { conversationId: zorro.main.id, ownership: { kind: "conversation" }, background: true },
    );

  const askForCheck = (name: Feed) =>
    zorro.harness.commit(async (tx) => {
      const channel = (await tx.doc(Channels)).channels[name];
      if (!channel.enabled || !(await zorro.services.initiative?.enabled(tx))) return false;
      const at = Math.max(Date.now(), (channel.startedAt ?? 0) + WAKE_SPACING);
      // Without a key the task is running, and looks at the request before it sleeps.
      const { wakeKey: key, taskId } = channel;
      const soon = key !== undefined && (channel.failures > 0 || channel.nextAt <= at);
      if (channel.wakeAt !== undefined || soon) return true;
      channel.wakeAt = at;
      if (key !== undefined && taskId !== undefined) {
        delete channel.wakeKey;
        await tx.signal(taskId, Wake, key, true);
      }
      return true;
    }, ctx);
  /** Requests that arrive while one is being stored share it, so a flood costs few writes. */
  const asking = new Map<Feed, Promise<boolean>>();
  zorro.services.wakeChannel = async (name) => {
    if (!isFeed(name)) return false;
    const pending = asking.get(name);
    if (pending) return pending;
    const request = askForCheck(name).finally(() => asking.delete(name));
    asking.set(name, request);
    return request;
  };

  const connected = async (name: Name) => {
    const { composio } = zorro.services;
    return composio ? bounded(composio.connected(apps[name].toolkit), STATUS_TIMEOUT) : false;
  };

  const status = async () => {
    const state = await zorro.harness.snapshot(Channels, ctx);
    const { initiative } = zorro.services;
    const reviewing = (await initiative?.enabled()) ?? false;
    return {
      channels: await Promise.all(
        names.map(async (name) => {
          const { enabled, checkedAt, syncedAt, lastError } = state?.channels[name] ?? off();
          return {
            name,
            title: apps[name].title,
            about: apps[name].about,
            enabled,
            connected: await connected(name).catch(() => false),
            paused: enabled && name !== "telegram" && !reviewing,
            ...(checkedAt === undefined ? {} : { checkedAt }),
            ...(checkedAt === undefined || syncedAt === undefined
              ? {}
              : { syncedAt, partial: syncedAt < checkedAt }),
            ...(lastError === undefined ? {} : { lastError }),
            ...(name === "telegram" ? { owner: state?.telegram.owner ?? "" } : {}),
          };
        }),
      ),
    };
  };

  const update = async (body: Json | undefined) => {
    const name = names.find((entry) => entry === body?.channel);
    if (!body || !name || typeof body.enabled !== "boolean")
      throw new Error("Expected a channel and whether it is enabled.");
    const { enabled, owner } = body as { enabled: boolean; owner?: unknown };
    if (owner !== undefined && (typeof owner !== "string" || !/^[1-9]\d{0,19}$/.test(owner)))
      throw new Error("Enter your numeric Telegram user ID.");
    const { title } = apps[name];
    if (enabled) {
      if (!zorro.services.composio) throw new Error("Turn on the Composio plugin first.");
      if (!(await connected(name))) throw new Error(`Connect ${title} in Composio first.`);
      if (name !== "telegram" && !zorro.services.initiative)
        throw new Error(`Turn on the proactive plugin to use ${title}.`);
    }
    await zorro.harness.commit(async (tx) => {
      const state = await tx.doc(Channels);
      const { telegram } = state;
      const peer = (owner as string | undefined) ?? telegram.owner;
      if (name === "telegram" && enabled && !peer) throw new Error("Enter your numeric Telegram user ID.");
      const samePeer = name !== "telegram" || peer === telegram.owner;
      if (state.channels[name].enabled === enabled && samePeer) return;
      // Switching starts afresh: earlier messages, unsent replies and known items no longer count.
      const now = Date.now();
      if (name === "telegram") {
        telegram.replies = [];
        if (peer) telegram.owner = peer;
      } else {
        delete state.seen[name];
        if (name === "calendar") delete state.notices;
        await zorro.services.initiative?.withdraw(`channel:${name}:`, tx);
      }
      state.channels[name] = {
        ...off(),
        enabled,
        enabledAt: now,
        nextAt: now,
        ...(enabled ? { taskId: await createPoll(tx, name) } : {}),
      };
    }, ctx);
    return status();
  };

  const respond = async (work: () => Promise<unknown>) => {
    try {
      return Response.json(await work());
    } catch (cause) {
      const error = cause instanceof Error ? cause.message : String(cause);
      return Response.json({ error }, { status: 400 });
    }
  };

  return {
    extension: { tasks: [poll] },
    routes: {
      "GET /channels": () =>
        new Response(PAGE, {
          headers: {
            "content-type": "text/html; charset=utf-8",
            "content-security-policy": PAGE_POLICY,
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          },
        }),
      "GET /api/channels": () => respond(status),
      "POST /api/channels": (request) => respond(async () => update(await readJson(request, 4_096))),
    },
    // Recover a poll that ended without the owner switching its channel off.
    start: () =>
      zorro.harness.commit(async (tx) => {
        const { channels } = await tx.doc(Channels);
        const active = names.filter((name) => channels[name].enabled);
        const tasks = await Promise.all(
          active.map((name) => {
            const id = channels[name].taskId;
            return id === undefined ? undefined : tx.task(id);
          }),
        );
        for (const [index, name] of active.entries()) {
          const channel = channels[name];
          const task = tasks[index];
          const lost = !task || task.state.status === "terminal";
          // A feed that sleeps without a key cannot be woken. The old task ends when its time comes.
          const deaf = isFeed(name) && task?.state.status === "sleeping" && channel.wakeKey === undefined;
          if (!lost && !deaf) continue;
          delete channel.wakeKey;
          channel.taskId = await createPoll(tx, name);
        }
      }, ctx),
  };
};
export default plugin;
