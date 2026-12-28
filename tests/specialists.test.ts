import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { awaitWithContext, BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import {
  createRegistry,
  defineTool,
  GenerationTask,
  Harness,
  hook,
  section,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj, str } from "@earendil-works/pi-schema";
import goals from "../plugins/goals/index.ts";
import specialists, { DelegateReceipt } from "../plugins/specialists/index.ts";
import { type LegacyJob, LegacyJobs } from "../plugins/specialists/legacy.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";

type App = Awaited<ReturnType<typeof openZorro>>;
type Item = {
  id: string;
  role: string;
  task: string;
  status: string;
  result?: string;
  at: number;
  starts: number;
  webCalls: number;
};
type Step = Parameters<ReturnType<typeof fauxProvider>["setResponses"]>[0][number];
type Factory = Extract<Step, (...args: never[]) => unknown>;

/** The replies one agent gives, in order. */
function script() {
  let steps: Step[] = [];
  return {
    calls: 0,
    setResponses(next: Step[]) {
      steps = [...next];
    },
    next() {
      this.calls++;
      const step = steps.shift();
      if (!step) throw new Error("No more replies scripted");
      return step;
    },
  };
}

/** Zorro with one model, which follows one script for the main agent and another for its specialists. */
function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "zorro-specialists-"));
  const main = script();
  const worker = script();
  const faux = fauxProvider();
  const route: Factory = (...args) => {
    const specialist = JSON.stringify(args[0]).includes("You work alone on one assignment");
    const step = (specialist ? worker : main).next();
    return typeof step === "function" ? step(...args) : step;
  };
  faux.setResponses(Array.from({ length: 50 }, () => route));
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
    plugins: {},
  };
  const apps: App[] = [];
  t.after(async () => {
    for (const app of apps) await app.close();
    rmSync(home, { recursive: true, force: true });
  });
  const open = async (plugins: Record<string, Plugin> = {}) => {
    const app = await openZorro({
      config,
      home,
      models,
      persona: "test",
      plugins: { goals, specialists, ...plugins },
    });
    apps.push(app);
    return app;
  };
  return { home, main, worker, models, config, open };
}

const calls = (...inputs: Parameters<typeof fauxToolCall>[1][]) =>
  fauxAssistantMessage(
    inputs.map((input) => fauxToolCall("delegate", input)),
    { stopReason: "toolUse" },
  );

/** A reply that also records the request it answers. */
const recorded =
  (requests: string[], reply: (request: string) => ReturnType<typeof fauxAssistantMessage>) =>
  (...args: unknown[]) => {
    const request = JSON.stringify(args[0]);
    requests.push(request);
    return reply(request);
  };

const items = async (app: App) => {
  const response = await app.fetch(new Request("http://localhost/specialists"));
  return ((await response.json()) as { items: Item[] }).items;
};

const ask = async (app: App, text: string) => {
  const { main, ctx, message } = app.zorro;
  const submission = await main.submit({ ...message(text, "owner"), requestId: text }, ctx);
  return (await submission.wait(ctx)).status;
};

test("specialists work in parallel and isolation, and a replayed call reuses its job", {
  timeout: 10_000,
}, async (t) => {
  let replayed = 0;
  const replaying: Plugin = async (zorro, options) => {
    const original = await specialists(zorro, options);
    const tools = original.extension?.tools?.map((tool) => ({
      ...tool,
      execute: (async (...args) => {
        const first = await tool.execute(...args);
        assert.deepEqual(await tool.execute(...args), first);
        replayed++;
        return first;
      }) as typeof tool.execute,
    }));
    return { ...original, extension: { ...original.extension, tools } };
  };
  // Another plugin's hooks and prompt sections must never meet a specialist.
  const hooked = new Set<number>();
  const secret: Plugin = () => ({
    extension: {
      sections: [section("secret", () => "The safe code is quince.")],
      hooks: [
        hook(GenerationTask, {
          beforeRequest: async (_request, api) => {
            hooked.add(api.conversationId);
            return undefined;
          },
        }),
      ],
    },
  });
  const { home, main, worker, open } = fixture(t);
  const app = await open({ specialists: replaying, secret });
  assert.deepEqual(await items(app), []);

  const mainRequests: string[] = [];
  const workerRequests: string[] = [];
  main.setResponses([
    recorded(mainRequests, () =>
      calls(
        { role: "analysis", task: "Compare tides", context: "Moon data" },
        { role: "writing", task: "Draft a poem" },
      ),
    ),
    recorded(mainRequests, () => fauxAssistantMessage("Both are in.")),
  ]);
  // Neither answers until both have been asked.
  const both = Promise.withResolvers<void>();
  const answer = async (...args: unknown[]) => {
    const request = JSON.stringify(args[0]);
    workerRequests.push(request);
    if (workerRequests.length === 2) both.resolve();
    await both.promise;
    return fauxAssistantMessage(request.includes("Compare tides") ? "Tides differ." : "Roses are red.");
  };
  worker.setResponses([answer, answer]);

  assert.equal(await ask(app, "The password is plum. Get help."), "done");
  assert.equal(replayed, 2);
  assert.equal(worker.calls, 2);
  assert.match(mainRequests[0]!, /goal_save/);
  assert.match(mainRequests[0]!, /quince/);
  assert.match(mainRequests[1]!, /Tides differ\./);
  assert.match(mainRequests[1]!, /Roses are red\./);
  assert.ok(workerRequests.some((request) => request.includes("Moon data")));
  for (const request of workerRequests)
    assert.doesNotMatch(request, /plum|quince|goal_save|delegate|web_read/);
  assert.deepEqual([...hooked], [app.zorro.main.id]);

  const listed = await items(app);
  assert.deepEqual(listed.map(({ role, task, status, result }) => [role, task, status, result]).sort(), [
    ["analysis", "Compare tides", "done", "Tides differ."],
    ["writing", "Draft a poem", "done", "Roses are red."],
  ]);
  assert.ok(listed.every(({ id, at }) => typeof id === "string" && typeof at === "number"));
  assert.equal(existsSync(join(home, "specialists.sqlite")), false);
});

test("only research that asks for it gets the web, and its real sources come back", {
  timeout: 10_000,
}, async (t) => {
  const { main, worker, open } = fixture(t);
  const app = await open();
  t.mock.method(
    globalThis,
    "fetch",
    async () => new Response("Tide tables", { headers: { "content-type": "text/plain" } }),
  );
  const mainRequests: string[] = [];
  const workerRequests: string[] = [];
  main.setResponses([
    calls({ role: "writing", task: "Write with the web", access: "web" }),
    recorded(mainRequests, () => calls({ role: "research", task: "Find tide tables", access: "web" })),
    recorded(mainRequests, () => fauxAssistantMessage("Found.")),
  ]);
  worker.setResponses([
    recorded(workerRequests, () =>
      fauxAssistantMessage(fauxToolCall("web_read", { url: "https://example.com/tides" }), {
        stopReason: "toolUse",
      }),
    ),
    recorded(workerRequests, () => fauxAssistantMessage("High at noon.")),
  ]);

  assert.equal(await ask(app, "Research the tides."), "done");
  assert.match(mainRequests[0]!, /Only research can use the web/);
  assert.match(workerRequests[0]!, /web_read/);
  assert.doesNotMatch(workerRequests[0]!, /goal_save|delegate/);
  assert.match(workerRequests[1]!, /Tide tables/);
  assert.match(mainRequests[1]!, /High at noon\./);
  assert.match(mainRequests[1]!, /https:\/\/example\.com\/tides/);
  assert.deepEqual(
    (await items(app)).map(({ role, status }) => [role, status]),
    [["research", "done"]],
  );
});

test("other conversations cannot use specialists, and the hourly limit holds", {
  timeout: 10_000,
}, async (t) => {
  const { main, worker, config, open } = fixture(t);
  config.plugins.specialists = { maxPerHour: 1 };
  const app = await open();
  const { zorro } = app;
  const { model, thinkingLevel, instructions } = await zorro.main.agent(zorro.ctx);
  const other = await zorro.conversation("other", { model, thinkingLevel, instructions });
  const requests: string[] = [];
  main.setResponses([
    calls({ role: "review", task: "Sneak in" }),
    recorded(requests, () => fauxAssistantMessage("Refused.")),
  ]);
  const submission = await other.submit(zorro.message("Try it", "test"), zorro.ctx);
  assert.equal((await submission.wait(zorro.ctx)).status, "done");
  assert.match(requests[0]!, /Only the main chat/);
  assert.equal(worker.calls, 0);
  assert.deepEqual(await items(app), []);

  worker.setResponses([fauxAssistantMessage("Sound.")]);
  main.setResponses([
    calls({ role: "review", task: "Check one" }),
    calls({ role: "review", task: "Check two" }),
    recorded(requests, () => fauxAssistantMessage("One done.")),
  ]);
  assert.equal(await ask(app, "Check both."), "done");
  assert.match(requests[1]!, /limit of 1 specialists an hour/);
  assert.deepEqual(
    (await items(app)).map(({ task, status }) => [task, status]),
    [["Check one", "done"]],
  );
});

test("no more specialists work at once than allowed", { timeout: 10_000 }, async (t) => {
  const { main, worker, config, open } = fixture(t);
  config.plugins.specialists = { maxParallel: 1 };
  const app = await open();
  let working = 0;
  let most = 0;
  const answer = async () => {
    most = Math.max(most, ++working);
    await setTimeout(30);
    working--;
    return fauxAssistantMessage("Done.");
  };
  main.setResponses([
    calls(
      { role: "writing", task: "One" },
      { role: "writing", task: "Two" },
      { role: "writing", task: "Three" },
    ),
    fauxAssistantMessage("All in."),
  ]);
  worker.setResponses([answer, answer, answer]);
  assert.equal(await ask(app, "Three things"), "done");
  assert.equal(most, 1);
  assert.deepEqual(
    (await items(app)).map(({ status }) => status),
    ["done", "done", "done"],
  );
});

/** An answer that never comes, until the request is stopped. */
const hanging =
  (asked?: () => void): Factory =>
  async (_context, options) => {
    const signal = options?.signal;
    assert.ok(signal, "the model request can be stopped");
    asked?.();
    if (!signal.aborted)
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
    return fauxAssistantMessage("Too late.");
  };

test("a specialist that ignores its web budget is refused, then stopped", { timeout: 10_000 }, async (t) => {
  const { main, worker, config, open } = fixture(t);
  config.plugins.specialists = { maxWebCalls: 1 };
  const app = await open();
  const fetched = t.mock.method(
    globalThis,
    "fetch",
    async () => new Response("Tide tables", { headers: { "content-type": "text/plain" } }),
  );
  const requests: string[] = [];
  main.setResponses([
    calls({ role: "research", task: "Read everything", access: "web" }),
    recorded(requests, () => fauxAssistantMessage("It failed.")),
  ]);
  const workerRequests: string[] = [];
  // One call within the budget, three refused, and the one that ends it. A sixth request would have no reply.
  worker.setResponses(
    Array.from({ length: 5 }, () =>
      recorded(workerRequests, () =>
        fauxAssistantMessage(fauxToolCall("web_read", { url: "https://example.com/tides" }), {
          stopReason: "toolUse",
        }),
      ),
    ),
  );
  assert.equal(await ask(app, "Research"), "done");
  assert.equal(fetched.mock.callCount(), 1);
  assert.equal(worker.calls, 5);
  assert.match(workerRequests[2]!, /web budget is used up/);
  assert.match(requests[0]!, /did not finish \(failed\)/);
  assert.deepEqual(
    (await items(app)).map(({ status, webCalls }) => [status, webCalls]),
    [["failed", 5]],
  );
});

test("a specialist that runs out of time fails and makes room for the next", {
  timeout: 10_000,
}, async (t) => {
  const { main, worker, config, open } = fixture(t);
  config.plugins.specialists = { maxParallel: 1 };
  const app = await open();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  let limits = 0;
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    if (++limits > 1) return timeout(ms);
    // Unlike the timer of a real one, this keeps the test process alive.
    const soon = new AbortController();
    void setTimeout(300).then(() => soon.abort());
    return soon.signal;
  });
  main.setResponses([
    calls({ role: "writing", task: "One" }, { role: "writing", task: "Two" }),
    fauxAssistantMessage("One of them is in."),
  ]);
  worker.setResponses([hanging(), fauxAssistantMessage("Written.")]);
  assert.equal(await ask(app, "Two things"), "done");
  const listed = await items(app);
  assert.deepEqual(listed.map(({ status }) => status).sort(), ["done", "failed"]);
  assert.match(listed.find(({ status }) => status === "failed")!.result!, /limit of 10 minutes/);
});

test("stopping the main agent also ends waiting specialists and frees their places", {
  timeout: 10_000,
}, async (t) => {
  const { main, worker, config, open } = fixture(t);
  config.plugins.specialists = { maxParallel: 1 };
  const app = await open();
  const { ctx, message } = app.zorro;
  const started = Promise.withResolvers<void>();
  main.setResponses([
    calls({ role: "writing", task: "One" }, { role: "writing", task: "Two" }),
    calls({ role: "writing", task: "Three" }),
    fauxAssistantMessage("Third time lucky."),
  ]);
  worker.setResponses([hanging(started.resolve), fauxAssistantMessage("Written.")]);
  await app.zorro.main.submit(message("Two things", "owner"), ctx);
  await started.promise;
  while ((await items(app)).length < 2) await setTimeout(10);
  // One is at work and the other waits, which the list tells apart.
  assert.deepEqual((await items(app)).map(({ status, starts }) => [status, starts]).sort(), [
    ["running", 0],
    ["running", 1],
  ]);
  await app.zorro.main.abort(ctx);

  assert.equal(await ask(app, "Something else"), "done");
  assert.deepEqual((await items(app)).map(({ task, status }) => [task, status]).sort(), [
    ["One", "cancelled"],
    ["Three", "done"],
    ["Two", "cancelled"],
  ]);
  assert.equal(worker.calls, 2);
});

test("work interrupted by a shutdown finishes after reopening, as the same job", {
  timeout: 15_000,
}, async (t) => {
  const { main, worker, open } = fixture(t);
  const started = Promise.withResolvers<void>();
  const interrupted = Promise.withResolvers<ReturnType<typeof fauxAssistantMessage>>();
  const requests: string[] = [];
  main.setResponses([
    calls({ role: "analysis", task: "Take your time" }),
    recorded(requests, () => fauxAssistantMessage("All done.")),
  ]);
  worker.setResponses([
    () => {
      started.resolve();
      return interrupted.promise;
    },
    fauxAssistantMessage("Recovered."),
  ]);

  const app = await open();
  const { ctx, message } = app.zorro;
  await app.zorro.main.submit({ ...message("Analyse", "owner"), requestId: "Analyse" }, ctx);
  await started.promise;
  const before = await items(app);
  assert.deepEqual(
    before.map(({ status }) => status),
    ["running"],
  );
  const closing = app.close();
  interrupted.resolve(fauxAssistantMessage("interrupted"));
  await closing;

  const next = await open();
  assert.equal(await ask(next, "Analyse"), "done");
  assert.match(requests[0]!, /Recovered\./);
  const after = await items(next);
  assert.deepEqual(
    after.map(({ id, status, result }) => [id, status, result]),
    [[before[0]!.id, "done", "Recovered."]],
  );
  assert.equal(worker.calls, 2);
});

test("stopping the main agent cancels its specialist, for good", { timeout: 10_000 }, async (t) => {
  const { main, worker, open } = fixture(t);
  const started = Promise.withResolvers<void>();
  const blocked = Promise.withResolvers<ReturnType<typeof fauxAssistantMessage>>();
  main.setResponses([calls({ role: "writing", task: "Write a saga" })]);
  worker.setResponses([
    () => {
      started.resolve();
      return blocked.promise;
    },
  ]);
  const app = await open();
  const { ctx, message } = app.zorro;
  await app.zorro.main.submit(message("Write", "owner"), ctx);
  await started.promise;
  const stopping = app.zorro.main.abort(ctx);
  await setTimeout(50);
  blocked.resolve(fauxAssistantMessage("Too late."));
  await stopping;
  assert.equal((await items(app))[0]?.status, "cancelled");
  await app.close();

  const next = await open();
  await setTimeout(50);
  assert.equal((await items(next))[0]?.status, "cancelled");
  assert.equal(worker.calls, 1);
});

test("the old database is taken over unchanged, and an open call from it starts over", {
  timeout: 15_000,
}, async (t) => {
  const { home, main, worker, models, open } = fixture(t);
  // The main database as the old version left it: a call waiting for a job in the other database.
  const waiting = Promise.withResolvers<void>();
  const old: Plugin = () => ({
    extension: {
      tools: [
        defineTool({
          name: "delegate",
          description: "The old one",
          parameters: obj({ role: str(), task: str() }),
          replay: "safe",
          execute: async (_input, api, ctx) => {
            await api.commit(async (tx) => {
              (await tx.doc(DelegateReceipt, api.taskId)).id = "open";
            }, ctx);
            waiting.resolve();
            return awaitWithContext(new Promise<never>(() => {}), ctx);
          },
        }),
      ],
    },
  });
  const requests: string[] = [];
  main.setResponses([
    calls({ role: "writing", task: "Carry on" }),
    recorded(requests, () => fauxAssistantMessage("Thanks.")),
  ]);
  const before = await open({ specialists: old });
  const { ctx, message } = before.zorro;
  await before.zorro.main.submit({ ...message("Go", "owner"), requestId: "Go" }, ctx);
  await waiting.promise;
  await before.close();

  const job = (id: string, change: Partial<LegacyJob>): LegacyJob => ({
    id,
    role: "writing",
    task: id,
    brief: id,
    access: "none",
    status: "running",
    at: 1_000,
    webCalls: 0,
    sources: [],
    ...change,
  });
  const legacy = await Harness.open(
    await openNodeSqliteStorage(join(home, "specialists.sqlite")),
    { models, registry: createRegistry() },
    BACKGROUND_CONTEXT,
  );
  await legacy.commit(async (tx) => {
    const { jobs } = await tx.doc(LegacyJobs);
    jobs.finished = job("finished", { status: "done", result: "Kept.", at: 3_000 });
    jobs.orphan = job("orphan", { at: 2_000 });
    jobs.open = job("open", { task: "Carry on" });
  }, BACKGROUND_CONTEXT);
  await legacy.close(BACKGROUND_CONTEXT);
  const files = () =>
    readdirSync(home)
      .filter((name) => name.startsWith("specialists"))
      .sort()
      .map((name) => [name, readFileSync(join(home, name)).toString("base64")]);
  const untouched = files();

  worker.setResponses([fauxAssistantMessage("Started over.")]);
  const app = await open();
  assert.equal(await ask(app, "Go"), "done");
  assert.match(requests[0]!, /Started over\./);
  const listed = await items(app);
  assert.deepEqual(
    listed.map(({ id, status, result }) => [id, status, result]),
    [
      ["open", "done", "Started over."],
      ["finished", "done", "Kept."],
      ["orphan", "cancelled", "Interrupted by an update of Zorro."],
    ],
  );
  await app.close();

  assert.deepEqual(await items(await open()), listed);
  assert.equal(worker.calls, 1);
  assert.deepEqual(files(), untouched);
});
