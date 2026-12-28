/** Specialists asked for from side chats: who may ask, which limits are shared, and where the results go. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { awaitWithContext } from "@earendil-works/chord/context";
import {
  createModels,
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import type { Conversation, ConversationId, JsonObject } from "@earendil-works/pi-durable";
import chat from "../plugins/chat/index.ts";
import specialists from "../plugins/specialists/index.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";

type App = Awaited<ReturnType<typeof openZorro>>;
type Item = { id: string; task: string; status: string; result?: string; starts: number };
type Worker = (request: string, signal: AbortSignal | undefined) => string | Promise<string>;

const WORKER = "You work alone on one assignment";
const LIMIT = { timeout: 15_000 };

/**
 * Zorro with the chat and one model. In a chat it hands out what the last message asks for as "Delegate: Some task.",
 * and otherwise answers. `worker` gives the answers of the specialists.
 */
function fixture(t: TestContext, worker: Worker, options: Record<string, unknown> = {}) {
  const home = mkdtempSync(join(tmpdir(), "zorro-side-specialists-"));
  const requests = { chat: [] as string[], worker: [] as string[] };
  const respond: FauxResponseFactory = async (context, streaming) => {
    const request = JSON.stringify(context);
    if (request.includes(WORKER)) {
      requests.worker.push(request);
      return fauxAssistantMessage(await worker(request, streaming?.signal));
    }
    requests.chat.push(request);
    const last = context.messages.findLast(({ role }) => role !== "system");
    const tasks =
      last?.role === "user"
        ? Array.from(JSON.stringify(last.content).matchAll(/Delegate: ([\w ]+)\./g), ([, task]) => task!)
        : [];
    if (!tasks.length) return fauxAssistantMessage("Understood.");
    return fauxAssistantMessage(
      tasks.map((task) => fauxToolCall("delegate", { role: "writing", task })),
      { stopReason: "toolUse" },
    );
  };
  const faux = fauxProvider();
  faux.setResponses(Array.from({ length: 100 }, () => respond));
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
    plugins: { specialists: options },
  };
  const apps: App[] = [];
  t.after(async () => {
    for (const app of apps) await app.close();
    rmSync(home, { recursive: true, force: true });
  });
  const open = async (plugin: Plugin = specialists) => {
    const app = await openZorro({
      config,
      home,
      models,
      persona: "test",
      plugins: { chat, specialists: plugin },
    });
    apps.push(app);
    return app;
  };
  return { requests, open };
}

const ok = async (app: App, path: string, body?: object) => {
  const response = await app.fetch(
    new Request(`http://localhost${path}`, body && { method: "POST", body: JSON.stringify(body) }),
  );
  const text = await response.text();
  assert.equal(response.status, 200, `${path}: ${text}`);
  return JSON.parse(text);
};
const create = async (app: App, title: string) => (await ok(app, "/threads", { title })).id as string;
const items = async (app: App) => (await ok(app, "/specialists")).items as Item[];
const statuses = async (app: App) =>
  Object.fromEntries((await items(app)).map(({ task, status }) => [task, status]));
const conversation = async ({ zorro }: App, thread: string) =>
  thread === "main"
    ? zorro.main
    : (await zorro.harness.conversation(Number(thread) as ConversationId, zorro.ctx))!;
const send = (app: App, thread: string, text: string, id?: string) =>
  ok(app, "/send", { thread, text, ...(id ? { id } : {}) });
const idle = async (app: App, thread: string) => (await conversation(app, thread)).waitForIdle(app.zorro.ctx);
const say = async (app: App, thread: string, text: string) => {
  await send(app, thread, text);
  await idle(app, thread);
};
const until = async (check: () => Promise<boolean>) => {
  while (!(await check())) await setTimeout(10);
};
const count = (text: string, part: string) => text.split(part).length - 1;

/** Resolves once the request is stopped. */
const stopped = async (signal: AbortSignal | undefined) => {
  assert.ok(signal, "the model request can be stopped");
  if (!signal.aborted)
    await new Promise<void>((resolve) => {
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
};

test("main and side chats use specialists alike, and each result stays in its chat", LIMIT, async (t) => {
  const { requests, open } = fixture(t, (request) =>
    request.includes("Compare tides") ? "Tides differ." : "Roses are red.",
  );
  const app = await open();
  const [side, other] = [await create(app, "Side"), await create(app, "Other")];
  await say(app, "main", "The password is plum. Delegate: Compare tides.");
  await say(app, side, "The colour is teal. Delegate: Draft a poem.");
  for (const thread of ["main", side, other]) await say(app, thread, "Anything new?");

  const [inMain, inSide, inOther] = requests.chat.slice(-3) as [string, string, string];
  assert.equal(count(inMain, "Tides differ."), 1);
  assert.doesNotMatch(inMain, /Roses are red|teal/);
  assert.equal(count(inSide, "Roses are red."), 1);
  assert.doesNotMatch(inSide, /Tides differ|plum/);
  assert.doesNotMatch(inOther, /Tides differ|Roses are red|plum|teal/);

  // A specialist gets its brief, and nothing of the chat that asked.
  assert.equal(requests.worker.length, 2);
  assert.match(requests.worker[0]!, /Compare tides/);
  assert.match(requests.worker[1]!, /Draft a poem/);
  for (const request of requests.worker)
    assert.doesNotMatch(request, /plum|teal|password|colour|delegate|chat_search|chat_read/);
  assert.deepEqual(await statuses(app), { "Compare tides": "done", "Draft a poem": "done" });
});

test("in a side chat only the owner's own messages from the app start a specialist", LIMIT, async (t) => {
  const { requests, open } = fixture(t, () => "Written.");
  const app = await open();
  const { zorro } = app;
  const { ctx, main, message } = zorro;
  const submit = async (target: Conversation, text: string, source: string, via?: string) => {
    const base = message(text, source);
    const { kind, data } = base.entry!;
    const entry = { kind, data: { ...(data as JsonObject), ...(via ? { via } : {}) } };
    return (await (await target.submit({ ...base, entry }, ctx)).wait(ctx)).status;
  };
  const side = await conversation(app, await create(app, "Side"));
  const { model, thinkingLevel, instructions } = await main.agent(ctx);
  const background = await zorro.conversation("background", { model, thinkingLevel, instructions });

  for (const [target, source, via] of [
    [side, "schedule", undefined],
    [side, "schedule", "app"],
    [side, "owner", undefined],
    [side, "owner", "telegram"],
    // Not a chat, whatever its message claims.
    [background, "owner", "app"],
  ] as const) {
    assert.equal(await submit(target, "Delegate: Sneak in.", source, via), "done");
    assert.match(requests.chat.at(-1)!, /Only the main chat, and a side chat/);
  }
  assert.equal(requests.worker.length, 0);
  assert.deepEqual(await items(app), []);

  // The main chat keeps what it could do before.
  assert.equal(await submit(main, "Delegate: Nightly check.", "schedule"), "done");
  assert.equal(await submit(side, "Delegate: Real request.", "owner", "app"), "done");
  assert.deepEqual(await statuses(app), { "Nightly check": "done", "Real request": "done" });
});

test("the hourly limit counts every chat", LIMIT, async (t) => {
  const { requests, open } = fixture(t, () => "Written.", { maxPerHour: 2 });
  const app = await open();
  const [side, other] = [await create(app, "Side"), await create(app, "Other")];
  await say(app, "main", "Delegate: One.");
  await say(app, side, "Delegate: Two.");
  for (const thread of [other, "main"]) {
    await say(app, thread, "Delegate: Three.");
    assert.match(requests.chat.at(-1)!, /limit of 2 specialists an hour/);
  }
  assert.equal(requests.worker.length, 2);
  assert.deepEqual(await statuses(app), { One: "done", Two: "done" });
});

test("no more specialists work at once than allowed over all chats", LIMIT, async (t) => {
  let working = 0;
  let most = 0;
  const first = Promise.withResolvers<void>();
  const { open } = fixture(
    t,
    async () => {
      most = Math.max(most, ++working);
      await first.promise;
      await setTimeout(30);
      working--;
      return "Written.";
    },
    { maxParallel: 1 },
  );
  const app = await open();
  const threads = ["main", await create(app, "Side"), await create(app, "Other")];
  await Promise.all(threads.map((thread, index) => send(app, thread, `Delegate: Job ${index}.`)));
  // All three are waiting or at work before the first may finish.
  await until(async () => {
    const now = await items(app);
    return now.length === 3 && now.some(({ starts }) => starts > 0);
  });
  assert.deepEqual((await items(app)).map(({ starts }) => starts).sort(), [0, 0, 1]);
  first.resolve();
  for (const thread of threads) await idle(app, thread);
  assert.equal(most, 1);
  assert.deepEqual(await statuses(app), { "Job 0": "done", "Job 1": "done", "Job 2": "done" });
});

test("stopping one chat leaves the specialists of another at work", LIMIT, async (t) => {
  const release = Promise.withResolvers<void>();
  const { requests, open } = fixture(t, async (request, signal) => {
    if (request.includes("Side job")) await stopped(signal);
    else await release.promise;
    return "Written.";
  });
  const app = await open();
  const side = await create(app, "Side");
  await send(app, "main", "Delegate: Main job.");
  await send(app, side, "Delegate: Side job.");
  await until(async () => requests.worker.length === 2);
  await ok(app, "/stop", { thread: side });
  assert.deepEqual(await statuses(app), { "Main job": "running", "Side job": "cancelled" });
  release.resolve();
  await idle(app, "main");
  assert.deepEqual(await statuses(app), { "Main job": "done", "Side job": "cancelled" });
});

/** The plugin, with every `delegate` call held open after its job is done, until the call is stopped. */
const held =
  (finished: () => void): Plugin =>
  async (zorro, options) => {
    const original = await specialists(zorro, options);
    const tools = original.extension?.tools?.map((tool) => ({
      ...tool,
      execute: (async (...args) => {
        await tool.execute(...args);
        finished();
        return awaitWithContext(new Promise<never>(() => {}), args[2]);
      }) as typeof tool.execute,
    }));
    return { ...original, extension: { ...original.extension, tools } };
  };

for (const place of ["main", "side"])
  test(`a stop does not lose a result that was ready, in the ${place} chat`, LIMIT, async (t) => {
    const { requests, open } = fixture(t, () => "Tides differ.");
    const finished = Promise.withResolvers<void>();
    const app = await open(held(finished.resolve));
    const side = await create(app, "Side");
    const [thread, elsewhere] = place === "main" ? ["main", side] : [side, "main"];
    await send(app, thread!, "Delegate: Compare tides.");
    await finished.promise;
    const before = requests.chat.length;
    await ok(app, "/stop", { thread });
    // Stopped means stopped: the result waits in the chat and starts nothing.
    await setTimeout(50);
    assert.equal(requests.chat.length, before);
    assert.deepEqual(await statuses(app), { "Compare tides": "done" });
    await app.close();

    const next = await open();
    await say(next, thread!, "What came of it?");
    const request = requests.chat.at(-1)!;
    assert.equal(count(request, "Tides differ."), 1);
    assert.doesNotMatch(request, /was aborted/);
    await say(next, elsewhere!, "Anything new?");
    assert.doesNotMatch(requests.chat.at(-1)!, /Tides differ/);
    assert.equal(requests.worker.length, 1);
    assert.equal((await items(next)).length, 1);
  });

test("a stop keeps the result of a finished specialist next to one it cancels", LIMIT, async (t) => {
  const { requests, open } = fixture(t, async (request, signal) => {
    if (request.includes("Compare tides")) return "Tides differ.";
    await stopped(signal);
    return "Too late.";
  });
  const app = await open();
  const side = await create(app, "Side");
  await send(app, side, "Delegate: Compare tides. Delegate: Write a saga.");
  await until(async () => {
    const now = await statuses(app);
    return now["Compare tides"] === "done" && requests.worker.length === 2;
  });
  await ok(app, "/stop", { thread: side });
  assert.deepEqual(await statuses(app), { "Compare tides": "done", "Write a saga": "cancelled" });
  await say(app, side, "What came of it?");
  assert.equal(count(requests.chat.at(-1)!, "Tides differ."), 1);
  assert.doesNotMatch(requests.chat.at(-1)!, /Too late/);
});

test("work for a side chat goes on after a restart, once, as the same job", LIMIT, async (t) => {
  const started = Promise.withResolvers<void>();
  const interrupted = Promise.withResolvers<void>();
  let reopened = false;
  const { requests, open } = fixture(
    t,
    async () => {
      if (reopened) return "Recovered.";
      started.resolve();
      await interrupted.promise;
      return "Interrupted.";
    },
    { maxPerHour: 1 },
  );
  const app = await open();
  const side = await create(app, "Side");
  const sent = await send(app, side, "Delegate: Take your time.", "request-1");
  await started.promise;
  const [before] = await items(app);
  const closing = app.close();
  interrupted.resolve();
  await closing;

  reopened = true;
  const next = await open();
  // The repeated request is the same one, and the replayed call does not count against the limit again.
  assert.deepEqual(await send(next, side, "Delegate: Take your time.", "request-1"), sent);
  await idle(next, side);
  assert.deepEqual(
    (await items(next)).map(({ id, status, result }) => [id, status, result]),
    [[before!.id, "done", "Recovered."]],
  );
  assert.equal(count(requests.chat.at(-1)!, "Recovered."), 1);
  await say(next, "main", "Anything new?");
  assert.doesNotMatch(requests.chat.at(-1)!, /Recovered/);
});
