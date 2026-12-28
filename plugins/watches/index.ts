/** Public page watches. A worker reads and fingerprints the page without invoking the model. */
import { createHash } from "node:crypto";
import { defineDoc, defineTask, defineTool, type TaskId } from "@earendil-works/pi-durable";
import { bool, num, obj, opt, str } from "@earendil-works/pi-schema";
import { type Plugin, say } from "../../src/plugin.ts";
import type { InitiativeEvent } from "../proactive/index.ts";
import { day, minute } from "../proactive/policy.ts";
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
  nextAt: number;
  checkedAt?: number;
  failures: number;
  lastError?: string;
  fingerprint?: string;
  version: number;
  taskId: TaskId<null>;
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
const terminal = { status: "terminal", outcome: { status: "completed", result: null } } as const;
const sleep = (until: number) => ({ status: "sleeping", until, checkpoint: { phase: "check" } }) as const;
const parameters = {
  title: str(),
  url: str(),
  minutes: opt(num()),
  contains: opt(str()),
  expiresAt: opt(num()),
  once: opt(bool()),
};

export function createWatches(readPage = readWatchPage): Plugin {
  return (zorro) => {
    const check = defineTask<{ id: string }, { phase: "check" }, null>({
      name: "zorro.watches.check",
      version: 1,
      initial: () => ({ phase: "check" }),
      phases: {
        check: async (task, runtime, ctx) => {
          const { id } = task.input;
          const watch = (await runtime.snapshot(Watches, ctx))?.watches[id];
          const now = runtime.now();
          if (watch?.status !== "active") {
            await runtime.commit(() => terminal, ctx);
            return;
          }
          if (watch.expiresAt <= now) {
            await runtime.commit(async (tx) => {
              const current = (await tx.doc(Watches)).watches[id];
              if (current?.status === "active") current.status = "expired";
              return terminal;
            }, ctx);
            return;
          }
          if (watch.nextAt > now) {
            await runtime.sleepUntil(Math.min(watch.nextAt, watch.expiresAt), { phase: "check" }, ctx);
            return;
          }
          const initiative = zorro.services.initiative;
          if (!initiative || (!watch.requested && !(await initiative.enabled()))) {
            await runtime.sleepUntil(Math.min(now + minute, watch.expiresAt), { phase: "check" }, ctx);
            return;
          }

          let text: string | undefined;
          let failure: string | undefined;
          try {
            text = await readPage(watchUrl(watch.url), runtime.signal);
          } catch (error) {
            if (runtime.signal.aborted) throw error;
            failure = (error instanceof Error ? error.message : String(error)).slice(0, 300);
          }
          try {
            await runtime.commit(async (tx) => {
              const current = (await tx.doc(Watches)).watches[id];
              if (current?.status !== "active") return terminal;
              const at = runtime.now();
              if (current.expiresAt <= at) {
                current.status = "expired";
                return terminal;
              }
              current.checkedAt = at;
              current.nextAt = at + current.minutes * minute;
              const notify = (event: Pick<InitiativeEvent, "title" | "detail">) =>
                initiative.enqueue(
                  {
                    ...event,
                    id: `watch:${id}:${++current.version}`,
                    source: current.url,
                    requested: current.requested,
                    observedAt: at,
                    expiresAt: at + day,
                  },
                  tx,
                );
              if (failure !== undefined) {
                current.failures++;
                current.lastError = failure;
                if (current.failures === 3)
                  await notify({
                    title: `Watch degraded: ${current.title}`,
                    detail: `Three checks failed. Last read error: ${failure} The page's current state is unknown.`,
                  });
              } else {
                current.failures = 0;
                delete current.lastError;
                const match =
                  current.contains === undefined
                    ? undefined
                    : text!.toLowerCase().includes(current.contains.toLowerCase());
                const fingerprint =
                  match === undefined ? createHash("sha256").update(text!).digest("hex") : String(match);
                const changed = current.fingerprint !== fingerprint;
                const shouldNotify = changed && (match ?? current.fingerprint !== undefined);
                current.fingerprint = fingerprint;
                if (shouldNotify) {
                  await notify({
                    title: current.title,
                    detail: match
                      ? `The page now contains “${current.contains}”.`
                      : "The page's readable content changed.",
                  });
                  if (current.once) {
                    current.status = "complete";
                    return terminal;
                  }
                }
              }
              return sleep(Math.min(current.nextAt, current.expiresAt));
            }, ctx);
          } catch (error) {
            if (runtime.signal.aborted) throw error;
            runtime.report(error);
            await runtime.sleepUntil(
              Math.min(runtime.now() + minute, watch.expiresAt),
              { phase: "check" },
              ctx,
            );
          }
        },
      },
      abort: (_task, runtime, ctx) =>
        runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
    });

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
          if (taskId !== undefined) (await tx.doc(Receipt, taskId)).created = { ...match };
          return { ...match };
        }
        if (existing.length >= 30) throw new Error("The active watch limit is 30.");
        for (const entry of Object.values(watches)
          .filter((watch) => watch.status !== "active")
          .sort((a, b) => (b.checkedAt ?? b.nextAt) - (a.checkedAt ?? a.nextAt))
          .slice(100))
          delete watches[entry.id];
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
          taskId: await tx.createTask(
            check,
            { id },
            {
              conversationId: zorro.main.id,
              ownership: { kind: "conversation" },
              background: true,
            },
          ),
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
        watch.status = "cancelled";
        await zorro.services.initiative?.withdraw(`watch:${id}:`, tx);
        return watch.taskId;
      }, zorro.ctx);
      if (taskId !== undefined) await zorro.harness.abortTask(taskId, zorro.ctx);
      return { cancelled: taskId !== undefined };
    };
    const respond = async (work: () => Promise<unknown>) => {
      try {
        return Response.json(await work());
      } catch (error) {
        return Response.json({ error: String(error) }, { status: 400 });
      }
    };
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
      },
      start: () =>
        zorro.harness.commit(async (tx) => {
          const { watches } = await tx.doc(Watches);
          const active = Object.values(watches).filter((watch) => watch.status === "active");
          const tasks = await Promise.all(active.map((watch) => tx.task(watch.taskId)));
          for (const [index, watch] of active.entries()) {
            const task = tasks[index];
            if (task && task.state.status !== "terminal") continue;
            watch.taskId = await tx.createTask(
              check,
              { id: watch.id },
              {
                conversationId: zorro.main.id,
                ownership: { kind: "conversation" },
                background: true,
              },
            );
          }
        }, zorro.ctx),
    };
  };
}
export default createWatches();
