/**
 * Public page watches. A worker reads and fingerprints the page without invoking the model.
 * What each check found is kept as evidence, which the owner sees at /watches.
 */
import { createHash } from "node:crypto";
import {
  defineDoc,
  defineSignal,
  defineTask,
  defineTool,
  type TaskId,
  type Tx,
} from "@earendil-works/pi-durable";
import { bool, lit, num, obj, opt, str } from "@earendil-works/pi-schema";
import { type Plugin, say } from "../../src/plugin.ts";
import { readJson } from "../actions/json.ts";
import type { InitiativeEvent } from "../proactive/index.ts";
import { day, minute } from "../proactive/policy.ts";
import {
  addCheck,
  advance,
  type Check,
  changeSummary,
  EvidenceDoc,
  evidenceOf,
  intervalOf,
  phraseContext,
  retryTime,
  SAMPLE,
  type Trigger,
} from "./evidence.ts";
import { PAGE, PAGE_POLICY } from "./page.ts";
import { readWatchPage, watchUrl } from "./read.ts";

type Watch = {
  id: string;
  title: string;
  url: string;
  minutes: number;
  contains?: string;
  expiresAt: number;
  once: boolean;
  requested: boolean;
  status: "active" | "cancelled" | "complete" | "expired";
  /** The next time on the timetable. Retries and checks the owner asks for leave it alone. */
  nextAt: number;
  /** The last attempt, whether or not the page could be read. */
  checkedAt?: number;
  succeededAt?: number;
  /** Scheduled checks that failed in a row. */
  failures: number;
  lastError?: string;
  fingerprint?: string;
  version: number;
  taskId: TaskId<null>;
  pausedAt?: number;
  /** When the owner asked for a check that has not finished yet. */
  refreshAt?: number;
  retryAt?: number;
  retries?: number;
  /** Set while the page is being read. Still being there at the start of a check means the last one was cut off. */
  checking?: { at: number; trigger: Trigger; due: boolean };
  /** Wakes the sleeping check. Absent once used, and on watches saved before there was one. */
  wakeKey?: string;
};

const Watches = defineDoc<{ watches: Record<string, Watch> }>({
  kind: "zorro.watches",
  version: 1,
  scope: "session",
  initial: () => ({ watches: {} }),
  checkpointWhen: () => true,
});

const Receipt = defineDoc<{ created?: Watch }>({
  kind: "zorro.watch-receipt",
  scope: "task",
  version: 1,
  initial: () => ({}),
  checkpointWhen: () => true,
});
const Wake = defineSignal({ name: "zorro.watch-wake", version: 1, schema: lit(true) });

const checkpoint = { phase: "check" } as const;
const terminal = { status: "terminal", outcome: { status: "completed", result: null } } as const;
const parameters = {
  title: str(),
  url: str(),
  minutes: opt(num()),
  contains: opt(str()),
  expiresAt: opt(num()),
  once: opt(bool()),
};

/** A request from the page that names something which is not there, or cannot change now. */
class Refusal extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** A copy that shares nothing with the stored document, so it can outlive the commit. */
const copyOf = (watch: Watch): Watch => ({
  ...watch,
  ...(watch.checking ? { checking: { ...watch.checking } } : {}),
});

/** Why the watch should be checked now, if it should. */
function triggerOf(watch: Watch, now: number): Trigger | undefined {
  if (watch.refreshAt !== undefined) return "manual";
  if (watch.pausedAt !== undefined) return undefined;
  if (watch.nextAt <= now) return "schedule";
  return watch.retryAt !== undefined && watch.retryAt <= now ? "retry" : undefined;
}

function wakeTime(watch: Watch): number {
  if (watch.refreshAt !== undefined) return watch.refreshAt;
  if (watch.pausedAt !== undefined) return watch.expiresAt;
  return Math.min(watch.nextAt, watch.retryAt ?? Infinity, watch.expiresAt);
}

async function end(tx: Tx, watch: Watch, status: Exclude<Watch["status"], "active">) {
  const evidence = await evidenceOf(tx, watch.id);
  watch.status = status;
  delete watch.pausedAt;
  delete watch.refreshAt;
  delete watch.retryAt;
  delete watch.checking;
  delete evidence.baseline;
}

/** Ends the check's task, or lets it sleep until the watch needs it, but for `hold` milliseconds at least. */
async function rest(tx: Tx, id: string, taskId: number, now: number, hold = 0) {
  const watch = (await tx.doc(Watches)).watches[id];
  if (watch?.status !== "active" || watch.taskId !== taskId) return terminal;
  if (watch.expiresAt <= now) {
    await end(tx, watch, "expired");
    return terminal;
  }
  const key = crypto.randomUUID();
  watch.wakeKey = key;
  return {
    status: "sleeping" as const,
    checkpoint,
    until: Math.max(now, Math.min(Math.max(wakeTime(watch), now + hold), watch.expiresAt)),
    signals: [Wake.key(key)],
  };
}

/** Lets a changed watch be looked at now. It writes a task, so do table reads first. */
async function wake(tx: Tx, watch: Watch) {
  // Without a key the check is running, and reads the watch again before it sleeps.
  if (watch.wakeKey === undefined) return;
  await tx.signal(watch.taskId, Wake, watch.wakeKey, true);
  delete watch.wakeKey;
}

/** Back to the timetable. Times before the pause that had no check count as missed, those during it do not. */
async function unpause(tx: Tx, watch: Watch, now: number) {
  const { pausedAt } = watch;
  if (pausedAt === undefined) return;
  delete watch.pausedAt;
  // A scheduled check that is still running moves the timetable on by itself.
  if (watch.nextAt > now || watch.checking?.due) return;
  const interval = intervalOf(watch);
  if (watch.nextAt <= pausedAt)
    (await evidenceOf(tx, watch.id)).missed += advance(watch.nextAt, interval, pausedAt).missed + 1;
  watch.nextAt = advance(watch.nextAt, interval, now).nextAt;
}

export function createWatches(readPage = readWatchPage): Plugin {
  return (zorro) => {
    type Begun = Pick<Watch, "url" | "nextAt" | "refreshAt"> & { trigger: Trigger; due: boolean };
    type Reading = { text: string } | { failure: string };

    /** Writes down what a check found, moves the timetable on if it was due, and tells the owner what is new. */
    const record = async (tx: Tx, watch: Watch, begun: Begun, reading: Reading, at: number) => {
      const evidence = await evidenceOf(tx, watch.id);
      const check: Check = { at, trigger: begun.trigger, outcome: "unchanged" };
      const notify = (kind: "change" | "degraded", event: Pick<InitiativeEvent, "title" | "detail">) =>
        zorro.services.initiative!.enqueue(
          {
            ...event,
            id: `watch:${watch.id}:${kind}:${++watch.version}`,
            source: watch.url,
            requested: watch.requested,
            observedAt: at,
            expiresAt: at + day,
          },
          tx,
        );
      /** Takes back a notice that was not sent yet, once a later check overtakes it. */
      const withdraw = (kind: "change" | "degraded") =>
        zorro.services.initiative!.withdraw(`watch:${watch.id}:${kind}:`, tx);

      delete watch.checking;
      if (watch.refreshAt === begun.refreshAt) delete watch.refreshAt;
      watch.checkedAt = at;
      if (begun.due && watch.nextAt === begun.nextAt) {
        const { nextAt, missed } = advance(begun.nextAt, intervalOf(watch), at);
        watch.nextAt = nextAt;
        if (missed) {
          check.missed = missed;
          evidence.missed += missed;
        }
      }

      if ("failure" in reading) {
        check.outcome = "failed";
        check.error = reading.failure;
        watch.lastError = reading.failure;
        if (begun.due) {
          watch.failures++;
          watch.retries = 0;
        }
        // A check the owner asked for in between is not tried again by itself.
        if (begun.due || begun.trigger === "retry") {
          const retries = watch.retries ?? 0;
          const retryAt = watch.pausedAt === undefined ? retryTime(retries, at, watch.nextAt) : undefined;
          if (retryAt === undefined) delete watch.retryAt;
          else {
            watch.retryAt = retryAt;
            watch.retries = retries + 1;
          }
        }
        if (begun.due && watch.failures === 3)
          await notify("degraded", {
            title: `Watch degraded: ${watch.title}`,
            detail: `Three checks failed. Last read error: ${reading.failure} The page's current state is unknown.`,
          });
        addCheck(evidence, check);
        return;
      }

      const { text } = reading;
      const previousAt = watch.succeededAt;
      if (watch.lastError !== undefined) {
        check.recovered = true;
        await withdraw("degraded");
      }
      watch.succeededAt = at;
      watch.failures = 0;
      delete watch.lastError;
      delete watch.retryAt;
      delete watch.retries;

      const match =
        watch.contains === undefined ? undefined : text.toLowerCase().includes(watch.contains.toLowerCase());
      const fingerprint =
        match === undefined ? createHash("sha256").update(text).digest("hex") : String(match);
      const first = watch.fingerprint === undefined;
      const changed = watch.fingerprint !== fingerprint;
      watch.fingerprint = fingerprint;
      if (match && changed) check.summary = phraseContext(text, watch.contains!);
      if (first) check.outcome = match ? "matched" : "first";
      else if (changed) {
        check.outcome = match === undefined ? "changed" : match ? "matched" : "unmatched";
        if (match === undefined) check.summary = changeSummary(evidence.baseline, text);
        if (previousAt !== undefined) check.comparedAt = previousAt;
      }
      if (match === undefined && (changed || evidence.baseline === undefined))
        evidence.baseline = text.slice(0, SAMPLE);
      addCheck(evidence, check);

      if (!changed) return;
      await withdraw("change");
      if (!(match ?? !first)) return;
      // The notice goes into the chat, which the model reads, so it does not quote the page.
      await notify("change", {
        title: watch.title,
        detail: match
          ? `The page now contains “${watch.contains}”.`
          : "The page's readable content changed. What changed is at /watches.",
      });
      if (watch.once) await end(tx, watch, "complete");
    };

    const check = defineTask<{ id: string }, { phase: "check" }, null>({
      name: "zorro.watches.check",
      version: 1,
      initial: () => ({ phase: "check" }),
      phases: {
        check: async (task, runtime, ctx) => {
          const { id } = task.input;
          let begun = undefined as Begun | undefined;
          await runtime.commit(async (tx) => {
            begun = undefined;
            const now = runtime.now();
            const watch = (await tx.doc(Watches)).watches[id];
            if (watch?.status !== "active" || watch.taskId !== task.id) return terminal;
            if (watch.checking) {
              const { at, trigger } = watch.checking;
              addCheck(await evidenceOf(tx, id), { at, trigger, outcome: "interrupted" });
              watch.checkedAt = at;
              delete watch.checking;
            }
            const trigger = triggerOf(watch, now);
            if (!trigger || watch.expiresAt <= now) return rest(tx, id, task.id, now);
            const { initiative } = zorro.services;
            if (!initiative || (!watch.requested && trigger !== "manual" && !(await initiative.enabled(tx))))
              return rest(tx, id, task.id, now, minute);
            const due = watch.pausedAt === undefined && watch.nextAt <= now;
            begun = { url: watch.url, nextAt: watch.nextAt, refreshAt: watch.refreshAt, trigger, due };
            watch.checking = { at: now, trigger, due };
            delete watch.wakeKey;
            return undefined;
          }, ctx);
          if (!begun) return;
          const started = begun;

          let reading: Reading;
          try {
            reading = { text: await readPage(watchUrl(started.url), runtime.signal) };
          } catch (error) {
            if (runtime.signal.aborted) throw error;
            reading = { failure: (error instanceof Error ? error.message : String(error)).slice(0, 300) };
          }
          try {
            await runtime.commit(async (tx) => {
              const now = runtime.now();
              const watch = (await tx.doc(Watches)).watches[id];
              if (watch?.status === "active" && watch.taskId === task.id && watch.expiresAt > now)
                await record(tx, watch, started, reading, now);
              return rest(tx, id, task.id, now);
            }, ctx);
          } catch (error) {
            if (runtime.signal.aborted) throw error;
            // The result could not be saved, for one because the queue of notices is full. The check stays due.
            runtime.report(error);
            await runtime.commit(async (tx) => {
              const watch = (await tx.doc(Watches)).watches[id];
              if (watch?.taskId === task.id) delete watch.checking;
              return rest(tx, id, task.id, runtime.now(), minute);
            }, ctx);
          }
        },
      },
      abort: (_task, runtime, ctx) =>
        runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
    });
    const createCheck = (tx: Tx, id: string) =>
      tx.createTask(
        check,
        { id },
        {
          conversationId: zorro.main.id,
          ownership: { kind: "conversation" },
          background: true,
        },
      );

    const create = async (value: unknown, requested: boolean, taskId?: TaskId<unknown>) => {
      if (!zorro.services.initiative) throw new Error("Enable the proactive plugin to use watches.");
      if (!value || typeof value !== "object" || Array.isArray(value))
        throw new Error("Expected watch settings.");
      if (taskId !== undefined) {
        const saved = await zorro.harness.snapshot(Receipt, taskId, zorro.ctx);
        if (saved?.created) return { ...saved.created };
      }
      const input = value as Partial<Watch>;
      const { title, url, minutes = 30, contains, once = false, expiresAt = Date.now() + 30 * day } = input;
      const now = Date.now();
      if (
        typeof title !== "string" ||
        !title.trim() ||
        title.length > 140 ||
        typeof url !== "string" ||
        url.length > 1000 ||
        typeof minutes !== "number" ||
        !Number.isFinite(minutes) ||
        minutes < 1 / 60 ||
        minutes > 1440 ||
        (contains !== undefined &&
          (typeof contains !== "string" || !contains.trim() || contains.length > 300)) ||
        typeof once !== "boolean" ||
        !Number.isSafeInteger(expiresAt) ||
        expiresAt <= now ||
        expiresAt > now + 365 * day
      )
        throw new Error("Invalid watch settings.");
      const address = watchUrl(url).href;
      // Encoding can lengthen an address, and a notice takes no longer one as its source.
      if (address.length > 1000) throw new Error("Invalid watch settings.");
      const id = crypto.randomUUID();
      return zorro.harness.commit(async (tx) => {
        const { watches } = await tx.doc(Watches);
        const existing = Object.values(watches).filter((watch) => watch.status === "active");
        const match = existing.find(
          (watch) =>
            watch.url === address &&
            watch.contains === contains &&
            watch.requested === requested &&
            watch.minutes === minutes &&
            watch.once === once,
        );
        if (match) {
          // Asking for a watch that is paused means wanting it back.
          if (match.pausedAt !== undefined) {
            await unpause(tx, match, now);
            await wake(tx, match);
          }
          if (taskId !== undefined) (await tx.doc(Receipt, taskId)).created = copyOf(match);
          return copyOf(match);
        }
        if (existing.length >= 30) throw new Error("The active watch limit is 30.");
        const evidence = (await tx.doc(EvidenceDoc)).watches;
        for (const entry of Object.values(watches)
          .filter((watch) => watch.status !== "active")
          .sort((a, b) => (b.checkedAt ?? b.nextAt) - (a.checkedAt ?? a.nextAt))
          .slice(100)) {
          delete evidence[entry.id];
          delete watches[entry.id];
        }
        const watch: Watch = {
          id,
          title,
          url: address,
          minutes,
          expiresAt,
          once,
          requested,
          status: "active",
          nextAt: now,
          failures: 0,
          version: 0,
          ...(contains === undefined ? {} : { contains }),
          taskId: await createCheck(tx, id),
        };
        watches[id] = watch;
        if (taskId !== undefined) (await tx.doc(Receipt, taskId)).created = { ...watch };
        return watch;
      }, zorro.ctx);
    };
    const list = async () => ({
      watches: Object.values((await zorro.harness.snapshot(Watches, zorro.ctx))?.watches ?? {}),
    });
    const cancel = async (id: unknown) => {
      if (typeof id !== "string" || !/^[\da-f-]{36}$/.test(id)) throw new Error("Invalid watch id.");
      const taskId = await zorro.harness.commit(async (tx) => {
        const watch = (await tx.doc(Watches)).watches[id];
        if (watch?.status !== "active") return undefined;
        await end(tx, watch, "cancelled");
        await zorro.services.initiative?.withdraw(`watch:${id}:`, tx);
        return watch.taskId;
      }, zorro.ctx);
      if (taskId !== undefined) await zorro.harness.abortTask(taskId, zorro.ctx);
      return { cancelled: taskId !== undefined };
    };

    /** Changes one active watch for the owner and lets its check see the change. */
    const change = async (id: unknown, work: (tx: Tx, watch: Watch, now: number) => unknown) => {
      await zorro.harness.commit(async (tx) => {
        const { watches } = await tx.doc(Watches);
        if (typeof id !== "string" || !Object.hasOwn(watches, id))
          throw new Refusal(404, "That watch is no longer listed.");
        const watch = watches[id]!;
        if (watch.status !== "active") throw new Refusal(409, "That watch has ended.");
        await work(tx, watch, Date.now());
        await wake(tx, watch);
      }, zorro.ctx);
      return { ok: true };
    };
    const pause = (id: unknown) =>
      change(id, (_tx, watch, now) => {
        // A check that is running still ends and is recorded.
        watch.pausedAt ??= now;
        delete watch.retryAt;
      });
    const refresh = (id: unknown) => {
      if (!zorro.services.initiative)
        throw new Refusal(409, "Watches need the proactive plugin, which is switched off.");
      return change(id, (_tx, watch, now) => {
        watch.refreshAt ??= now;
      });
    };

    const snapshots = () =>
      Promise.all([
        zorro.harness.snapshot(Watches, zorro.ctx),
        zorro.harness.snapshot(EvidenceDoc, zorro.ctx),
      ]);
    const overview = async () => {
      const now = Date.now();
      const [saved, evidence] = await snapshots();
      const watches = Object.values(saved?.watches ?? {}).map((watch) => {
        const active = watch.status === "active";
        const paused = active && watch.pausedAt !== undefined;
        const running = active && !paused;
        const interval = intervalOf(watch);
        const checks = evidence?.watches[watch.id]?.checks ?? [];
        // Two whole intervals without a good reading: what was last read may not be true any more.
        const stale =
          running &&
          watch.checkedAt !== undefined &&
          (watch.succeededAt === undefined || now - watch.succeededAt > 2 * interval);
        const overdue = running && watch.nextAt <= now ? advance(watch.nextAt, interval, now).missed : 0;
        const state = !active
          ? watch.status
          : watch.checking
            ? "checking"
            : paused
              ? "paused"
              : watch.lastError !== undefined
                ? "failing"
                : stale
                  ? "stale"
                  : "watching";
        return {
          id: watch.id,
          title: watch.title,
          url: watch.url,
          minutes: watch.minutes,
          once: watch.once,
          contains: watch.contains,
          status: watch.status,
          state,
          paused,
          stale,
          checkedAt: watch.checkedAt,
          succeededAt: watch.succeededAt,
          nextAt: running ? watch.nextAt : undefined,
          retryAt: running ? watch.retryAt : undefined,
          error: active ? watch.lastError : undefined,
          missed: (evidence?.watches[watch.id]?.missed ?? 0) + overdue,
          checks: checks.slice(-5).reverse(),
          more: checks.length > 5,
        };
      });
      // Active watches by what is due first, ended ones by what was checked last.
      const time = (watch: { nextAt?: number; checkedAt?: number }) =>
        watch.nextAt ?? -(watch.checkedAt ?? 0);
      watches.sort(
        (a, b) => Number(b.status === "active") - Number(a.status === "active") || time(a) - time(b),
      );
      return { timezone: zorro.config.timezone, watches };
    };
    const history = async (id: string | null) => {
      const [saved, evidence] = await snapshots();
      if (id === null || !saved || !Object.hasOwn(saved.watches, id))
        throw new Refusal(404, "That watch is no longer listed.");
      return { url: saved.watches[id]!.url, checks: [...(evidence?.watches[id]?.checks ?? [])].reverse() };
    };

    const respond = async (work: () => Promise<unknown>) => {
      try {
        return Response.json(await work());
      } catch (error) {
        if (error instanceof Refusal)
          return Response.json({ error: error.message }, { status: error.status });
        return Response.json({ error: String(error) }, { status: 400 });
      }
    };
    const post = (work: (id: unknown) => Promise<unknown>) => (request: Request) =>
      respond(async () => {
        const body = await readJson(request, 4096);
        if (!body) throw new Refusal(400, "Expected a JSON object.");
        return work(body.id);
      });
    return {
      extension: {
        tasks: [check],
        tools: [
          defineTool({
            name: "watch_page",
            description:
              "Create a real watch before promising to follow a public page. When contains is provided, notify when that text first appears. Otherwise silently record the first reading and report material changes in readable content. Use only when the owner asks you to watch a page.",
            parameters: obj(parameters),
            replay: "safe",
            execute: async (input, api) => say(JSON.stringify(await create(input, true, api.taskId))),
          }),
          defineTool({
            name: "watch_list",
            description: "List the owner's watches and their current status.",
            parameters: obj({}),
            execute: async () => say(JSON.stringify(await list())),
          }),
          defineTool({
            name: "watch_cancel",
            description: "Cancel a watch when the owner asks.",
            parameters: obj({ id: str() }),
            replay: "safe",
            execute: async ({ id }) => say(JSON.stringify(await cancel(id))),
          }),
        ],
      },
      routes: {
        "GET /api/watches": () => respond(list),
        "POST /api/watches": (request) =>
          respond(async () => ({ watch: await create(await request.json(), true) })),
        "POST /api/watches/cancel": (request) => respond(async () => cancel((await request.json()).id)),
        "GET /watches": () =>
          new Response(PAGE, {
            headers: {
              "cache-control": "no-store",
              "x-content-type-options": "nosniff",
              "content-type": "text/html; charset=utf-8",
              "content-security-policy": PAGE_POLICY,
            },
          }),
        "GET /watches/data": () => respond(overview),
        "GET /watches/history": (request) =>
          respond(() => history(new URL(request.url).searchParams.get("id"))),
        "POST /watches/pause": post(pause),
        "POST /watches/resume": post((id) => change(id, unpause)),
        "POST /watches/refresh": post(async (id) => refresh(id)),
      },
      start: () =>
        zorro.harness.commit(async (tx) => {
          const { watches } = await tx.doc(Watches);
          const evidence = (await tx.doc(EvidenceDoc)).watches;
          const active = Object.values(watches).filter((watch) => watch.status === "active");
          const tasks = await Promise.all(active.map((watch) => tx.task(watch.taskId)));
          // Watches saved before there was a history kept one time for both the last attempt and the last success.
          for (const watch of Object.values(watches))
            if (
              !evidence[watch.id] &&
              watch.succeededAt === undefined &&
              watch.checkedAt !== undefined &&
              watch.failures === 0
            )
              watch.succeededAt = watch.checkedAt;
          for (const [index, watch] of active.entries()) {
            const task = tasks[index];
            const lost = !task || task.state.status === "terminal" || task.abortRequested;
            // A sleeping check without a key cannot be woken. The old task ends when its time comes.
            const deaf = task?.state.status === "sleeping" && watch.wakeKey === undefined;
            if (!lost && !deaf) continue;
            delete watch.wakeKey;
            watch.taskId = await createCheck(tx, watch.id);
          }
        }, zorro.ctx),
    };
  };
}
export default createWatches();
