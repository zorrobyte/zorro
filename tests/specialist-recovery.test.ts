import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  createModels,
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { createRegistry, Harness, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import specialists, { DelegateReceipt } from "../plugins/specialists/index.ts";
import { LegacyJobs } from "../plugins/specialists/legacy.ts";
import { type Config, loadConfig } from "../src/config.ts";
import { history } from "../src/history.ts";
import { openZorro } from "../src/kernel.ts";
import { buildModels } from "../src/models.ts";
import type { Plugin } from "../src/plugin.ts";

type App = Awaited<ReturnType<typeof openZorro>>;
type Item = { id: string; task: string; status: string; result?: string; starts: number };

const WORKER = "You work alone on one assignment";
const MINUTES = 7;
const LIMIT = MINUTES * 60_000;

/** A home that can be opened again and again. The main agent hands out `tasks`, then says "All in.". */
function fixture(t: TestContext, tasks: string[], worker: FauxResponseFactory) {
  const home = mkdtempSync(join(tmpdir(), "zorro-specialist-recovery-"));
  const faux = fauxProvider();
  const respond: FauxResponseFactory = (...args) => {
    const request = JSON.stringify(args[0]);
    if (request.includes(WORKER)) return worker(...args);
    if (request.includes('"toolResult"')) return fauxAssistantMessage("All in.");
    return fauxAssistantMessage(
      tasks.map((task) => fauxToolCall("delegate", { role: "writing", task })),
      { stopReason: "toolUse" },
    );
  };
  faux.setResponses(Array.from({ length: 50 }, () => respond));
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  const config: Config = {
    owner: "Owner",
    timezone: "UTC",
    port: 7800,
    model: `${model.provider}/${model.id}`,
    thinking: "off",
    providers: {},
    plugins: { specialists: { maxParallel: 1, maxMinutes: MINUTES } },
  };
  const apps: App[] = [];
  t.after(async () => {
    for (const app of apps) await app.close();
    rmSync(home, { recursive: true, force: true });
  });
  const open = async (plugin: Plugin = specialists) => {
    const app = await openZorro({ config, home, models, persona: "test", plugins: { specialists: plugin } });
    apps.push(app);
    return app;
  };
  return { home, models, open };
}

const items = async (app: App) => {
  const response = await app.fetch(new Request("http://localhost/specialists"));
  return ((await response.json()) as { items: Item[] }).items;
};

/** Asked again after a restart, this finds the same request. */
const ask = (app: App) => {
  const { main, ctx, message } = app.zorro;
  return main.submit({ ...message("Get help", "owner"), requestId: "help" }, ctx);
};

const until = async (check: () => Promise<boolean>) => {
  while (!(await check())) await setTimeout(10);
};

/** The plugin, with something done before each `delegate` call. */
const preceded =
  (act: (task: string | undefined, api: ToolExecutionApi, ctx: Context) => Promise<unknown>): Plugin =>
  async (zorro, options) => {
    const original = await specialists(zorro, options);
    const tools = original.extension?.tools?.map((tool) => ({
      ...tool,
      execute: (async (...args) => {
        await act((args[0] as { task?: string }).task, args[1], args[2]);
        return tool.execute(...args);
      }) as typeof tool.execute,
    }));
    return { ...original, extension: { ...original.extension, tools } };
  };

/** The plugin, with the call for one task arriving late. */
const late = (delayed: string, ms: number) =>
  preceded(async (task) => {
    if (task === delayed) await setTimeout(ms);
  });

test("after a restart, a waiting job does not take the place of one that was at work", {
  timeout: 15_000,
}, async (t) => {
  const interrupted = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const order: string[] = [];
  let reopened = false;
  let working = 0;
  let most = 0;
  const { open } = fixture(t, ["First job", "Second job"], async (context) => {
    if (!reopened) {
      started.resolve();
      await interrupted.promise;
      return fauxAssistantMessage("Interrupted.");
    }
    order.push(JSON.stringify(context).includes("First job") ? "first" : "second");
    most = Math.max(most, ++working);
    await setTimeout(100);
    working--;
    return fauxAssistantMessage("Written.");
  });

  const app = await open(late("Second job", 100));
  await ask(app);
  await started.promise;
  await until(async () => (await items(app)).length === 2);
  const before = await items(app);
  assert.equal(before.find(({ starts }) => starts === 1)?.task, "First job");
  const closing = app.close();
  interrupted.resolve();
  await closing;

  // The call that only waited is replayed first.
  reopened = true;
  const next = await open(late("First job", 400));
  assert.equal((await (await ask(next)).wait(next.zorro.ctx)).status, "done");
  assert.deepEqual(order, ["first", "second"]);
  assert.equal(most, 1);
  const after = await items(next);
  assert.deepEqual(
    after.map(({ status, result }) => [status, result]),
    [
      ["done", "Written."],
      ["done", "Written."],
    ],
  );
  assert.deepEqual(after.map(({ id }) => id).sort(), before.map(({ id }) => id).sort());
});

test("work goes on over many restarts, with the time it already used counted", {
  timeout: 30_000,
}, async (t) => {
  // The time worked is saved every 5 seconds; here much more often.
  const every = setInterval;
  t.mock.method(
    globalThis,
    "setInterval",
    (act: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
      every(act, ms === 5_000 ? 20 : ms, ...args),
  );
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const left: number[] = [];
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    if (ms > LIMIT - 60_000 && ms <= LIMIT) left.push(ms);
    return timeout(ms);
  });
  let release = Promise.withResolvers<void>();
  let last = false;
  const { open } = fixture(t, ["Long job"], async (_context, options) => {
    if (last) return fauxAssistantMessage("Written at last.");
    const signal = options?.signal;
    const stopped = new Promise<void>((resolve) => {
      if (signal?.aborted) resolve();
      else signal?.addEventListener("abort", () => resolve(), { once: true });
    });
    await Promise.race([release.promise, stopped]);
    return fauxAssistantMessage("Interrupted.");
  });

  let id: string | undefined;
  let active = 0;
  for (const start of [1, 2, 3, 4, 5]) {
    const opened = performance.now();
    const app = await open();
    if (start === 1) await ask(app);
    await until(async () => (await items(app))[0]?.starts === start);
    await setTimeout(300);
    const [job] = await items(app);
    assert.equal(job?.status, "running");
    id ??= job?.id;
    const closing = app.close();
    release.resolve();
    await closing;
    release = Promise.withResolvers<void>();
    active += performance.now() - opened;
  }
  // Time spent off is not time worked.
  await setTimeout(3_000);

  last = true;
  const app = await open();
  assert.equal((await (await ask(app)).wait(app.zorro.ctx)).status, "done");
  const [job, ...others] = await items(app);
  assert.deepEqual(others, []);
  assert.equal(job?.id, id);
  assert.equal(job?.status, "done");
  assert.equal(job?.result, "Written at last.");
  assert.equal(left.length, 6);
  assert.equal(left[0], LIMIT);
  for (const [index, ms] of left.entries())
    if (index > 0) assert.ok(ms < left[index - 1]!, `start ${index + 1} has less time: ${left}`);
  assert.ok(LIMIT - left[5]! <= active, `only time at work counts: ${left}, ${active}`);
});

test("work that used up its time before a restart is stopped", { timeout: 15_000 }, async (t) => {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    // The short time any start gets, made shorter.
    if (ms !== 5_000) return timeout(ms);
    const soon = new AbortController();
    void setTimeout(100).then(() => soon.abort());
    return soon.signal;
  });
  const { open } = fixture(t, ["Endless job"], async (_context, options) => {
    const signal = options?.signal;
    if (signal && !signal.aborted) await once(signal, "abort");
    return fauxAssistantMessage("Too late.");
  });
  const app = await open(
    preceded((_task, api, ctx) =>
      api.commit(async (tx) => {
        (await tx.doc(DelegateReceipt, api.taskId)).worked = LIMIT;
      }, ctx),
    ),
  );
  assert.equal((await (await ask(app)).wait(app.zorro.ctx)).status, "done");
  const [job] = await items(app);
  assert.equal(job?.status, "failed");
  assert.equal(job?.result, `Stopped at the limit of ${MINUTES} minutes.`);
});

test("after SIGKILL every job ends once and none keeps its place", { timeout: 25_000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "zorro-specialist-crash-"));
  const requests = { main: [] as string[], worker: [] as string[] };
  let kill: (() => void) | undefined;
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const worker = body.includes(WORKER);
    requests[worker ? "worker" : "main"].push(body);
    if (worker && kill) {
      kill();
      kill = undefined;
      return;
    }
    const answer = (content: string) => ({ delta: { role: "assistant", content }, finish_reason: "stop" });
    const choice = worker
      ? answer(body.includes("First job") ? "First result." : "Second result.")
      : requests.main.length > 1
        ? answer("All in.")
        : {
            delta: {
              role: "assistant",
              tool_calls: ["First job", "Second job"].map((task, index) => ({
                index,
                id: `call_${index}`,
                type: "function",
                function: { name: "delegate", arguments: JSON.stringify({ role: "writing", task }) },
              })),
            },
            finish_reason: "tool_calls",
          };
    const chunk = {
      id: "mock",
      object: "chat.completion.chunk",
      created: 1,
      model: "mock",
      choices: [{ index: 0, ...choice }],
    };
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const previousKey = process.env.ZORRO_TEST_KEY;
  process.env.ZORRO_TEST_KEY = "mock";
  let app: App | undefined;
  t.after(async () => {
    await app?.close();
    server.close();
    server.closeAllConnections();
    if (previousKey === undefined) delete process.env.ZORRO_TEST_KEY;
    else process.env.ZORRO_TEST_KEY = previousKey;
    rmSync(home, { recursive: true, force: true });
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const config: Config = {
    ...loadConfig(home).config,
    model: "mock/mock",
    providers: {
      mock: {
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        key: "ZORRO_TEST_KEY",
        models: [{ id: "mock", context: 65536 }],
      },
    },
    plugins: { specialists: { maxParallel: 1 } },
  };
  writeFileSync(join(home, "config.yaml"), JSON.stringify(config));

  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import specialists from "./plugins/specialists/index.ts";
    import {openZorro} from "./src/kernel.ts";
    import {loadConfig} from "./src/config.ts";
    import {buildModels} from "./src/models.ts";
    const {home,config}=loadConfig(process.argv[1]);
    const {zorro}=await openZorro({home,config,models:buildModels(config),persona:"test",plugins:{specialists}});
    await (await zorro.main.submit({...zorro.message("Get help","owner"),requestId:"help"},zorro.ctx)).wait(zorro.ctx);
  `,
      home,
    ],
    { stdio: "inherit", timeout: 10_000 },
  );
  kill = () => child.kill("SIGKILL");
  const [, signal] = await once(child, "exit");
  assert.equal(signal, "SIGKILL");
  assert.equal(requests.worker.length, 1, "the child was killed while a specialist was at work");

  app = await openZorro({
    home,
    config,
    models: buildModels(config),
    persona: "test",
    plugins: { specialists },
  });
  assert.equal((await (await ask(app)).wait(app.zorro.ctx)).status, "done");
  assert.deepEqual((await items(app)).map(({ task, status, result }) => [task, status, result]).sort(), [
    ["First job", "done", "First result."],
    ["Second job", "done", "Second result."],
  ]);
  // The interrupted request is made again; nothing else is.
  assert.equal(requests.worker.length, 3);
  assert.equal(requests.main.length, 2);
  assert.match(requests.main[1]!, /First result\./);
  assert.match(requests.main[1]!, /Second result\./);
  assert.deepEqual(
    (await history(app.zorro.main, app.zorro.ctx, 10)).map(({ text }) => text),
    ["Get help", "All in."],
  );
});

test("the import of the old database removes only the copy it made", async (t) => {
  const { home, models, open } = fixture(t, [], () => fauxAssistantMessage("Unused."));
  const legacy = await Harness.open(
    await openNodeSqliteStorage(join(home, "specialists.sqlite")),
    { models, registry: createRegistry() },
    BACKGROUND_CONTEXT,
  );
  await legacy.commit(async (tx) => {
    (await tx.doc(LegacyJobs)).jobs.old = {
      id: "old",
      role: "writing",
      task: "Old job",
      brief: "Old job",
      access: "none",
      status: "done",
      result: "Kept.",
      at: 1_000,
      webCalls: 0,
      sources: [],
    };
  }, BACKGROUND_CONTEXT);
  await legacy.close(BACKGROUND_CONTEXT);
  const database = readFileSync(join(home, "specialists.sqlite"));
  // The owner's own, whatever the names look like.
  writeFileSync(join(home, "specialists-import-notes.txt"), "My notes");
  mkdirSync(join(home, "specialists-import-empty"));
  mkdirSync(join(home, "specialists-import-mine", "deeper"), { recursive: true });
  writeFileSync(join(home, "specialists-import-mine", "copy.sqlite"), "My database");
  writeFileSync(join(home, "specialists-import-mine", "deeper", "page.md"), "My page");

  const app = await open();
  assert.deepEqual(
    (await items(app)).map(({ id, result }) => [id, result]),
    [["old", "Kept."]],
  );
  assert.deepEqual(
    readdirSync(home)
      .filter((name) => name.startsWith("specialists-import-"))
      .sort(),
    ["specialists-import-empty", "specialists-import-mine", "specialists-import-notes.txt"],
  );
  const text = (...path: string[]) => readFileSync(join(home, ...path), "utf8");
  assert.equal(text("specialists-import-notes.txt"), "My notes");
  assert.equal(text("specialists-import-mine", "copy.sqlite"), "My database");
  assert.equal(text("specialists-import-mine", "deeper", "page.md"), "My page");
  assert.deepEqual(readFileSync(join(home, "specialists.sqlite")), database);
});
