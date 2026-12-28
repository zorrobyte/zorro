import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import {
  createRegistry,
  defineTask,
  type EntryRecord,
  type GenerationHooks,
  GenerationTask,
  Harness,
  type HookApi,
  MemoryStorage,
  ROOT_CONVERSATION_ID,
  type ToolExecutionApi,
} from "@earendil-works/pi-durable";
import goals from "../plugins/goals/index.ts";
import { toLearn } from "../plugins/memory/index.ts";
import web, { readable } from "../plugins/web/index.ts";
import type { Zorro } from "../src/plugin.ts";

const ctx = BACKGROUND_CONTEXT;

test("goal save applies a replay only once and preserves later updates", async (t) => {
  const harness = await Harness.open(
    new MemoryStorage(),
    { models: createModels(), registry: createRegistry() },
    ctx,
  );
  t.after(() => harness.close(ctx));
  const main = await harness.root(ctx);
  const zorro = { harness, config: { owner: "Owner" }, now: () => "today" } as Zorro;
  const { extension } = await goals(zorro, {});
  const save = extension!.tools![0]!;
  assert.equal(save.replay, "safe");

  const task = defineTask({
    name: "test.goal-save",
    version: 1,
    initial: () => ({ phase: "start" as const }),
    phases: { start: async () => {} },
    abort: async () => {},
  });
  const newInvocation = async () =>
    ({
      taskId: await main.commit(
        (tx) => tx.createTask(task, null, { ownership: { kind: "conversation" } }),
        ctx,
      ),
      commit: main.commit.bind(main),
    }) as ToolExecutionApi;
  const first = await newInvocation();
  const second = await newInvocation();
  await save.execute({ title: "toString", note: "first", next: "old next step" }, first, ctx);
  await save.execute({ title: "toString", note: "second", next: "new next step" }, second, ctx);
  await save.execute({ title: "toString", note: "first", next: "old next step" }, first, ctx);

  // The goals go into each request from this hook, as Pi would call it.
  const live = extension!.hooks!.find(({ task }) => task === GenerationTask.definition.name)!;
  const { beforeRequest } = live.handlers as GenerationHooks;
  const request = await beforeRequest({ messages: [] }, { conversationId: main.id } as HookApi, ctx);
  assert.equal(request!.messages.length, 1);
  const message = request!.messages[0]!;
  assert.ok(message.role === "system");
  const rendered = message.sections?.goals;
  assert.ok(rendered);
  assert.match(rendered, /next step: new next step/);
  assert.equal(rendered.match(/today: first/g)?.length, 1);
  assert.equal(rendered.match(/today: second/g)?.length, 1);
});

test("multiple forget calls omit their own turn without losing earlier owner messages", () => {
  const owner = (id: number, text: string) =>
    ({
      id: id as EntryRecord["id"],
      conversationId: ROOT_CONVERSATION_ID,
      kind: "zorro.message",
      data: { text, source: "owner", at: id },
    }) as EntryRecord;
  const forget = (id: number) =>
    ({
      id: id as EntryRecord["id"],
      conversationId: ROOT_CONVERSATION_ID,
      kind: "pi.assistant",
      model: [
        {
          role: "assistant",
          api: "openai-completions",
          provider: "test",
          model: "test",
          stopReason: "toolUse",
          timestamp: id,
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          content: [
            { type: "text", text: "Sensitive details" },
            { type: "toolCall", id: String(id), name: "memory_forget", arguments: {} },
          ],
        },
      ],
    }) as EntryRecord;
  const entries = [owner(1, "Keep this"), owner(2, "Forget this"), forget(3), forget(4), owner(5, "Thanks")];

  assert.deepEqual(
    toLearn(entries).map(({ text }) => text),
    ["Keep this", "Thanks"],
  );
});

test("web reader leaves unknown entities intact and strips link tags", () => {
  assert.equal(
    readable('<link rel="stylesheet">Hello &constructor; &amp; world'),
    "Hello &constructor; & world",
  );
});

test("web reader cancels oversized responses before consuming more chunks", async (t) => {
  let canceled = false;
  const chunk = new Uint8Array(1024 * 1024);
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(chunk);
    },
    cancel() {
      canceled = true;
    },
  });
  t.mock.method(globalThis, "fetch", async () => new Response(body));
  const { extension } = await web({} as Zorro, {});
  const read = extension!.tools!.find(({ name }) => name === "web_read")!;
  await assert.rejects(
    read.execute({ url: "https://example.com" }, {} as ToolExecutionApi, ctx),
    /2 MiB limit/,
  );
  assert.equal(canceled, true);
});

test("model web reads cannot access the private Zorro APIs directly or through redirects", async (t) => {
  const { extension } = await web({} as Zorro, {});
  const read = extension!.tools!.find((tool) => tool.name === "web_read")!;
  const get = (url: string) => read.execute({ url }, {} as ToolExecutionApi, ctx);
  const stub = t.mock.method(
    globalThis,
    "fetch",
    async () => new Response(null, { status: 302, headers: { location: "http://127.0.0.1:7800/actions" } }),
  );
  for (const url of [
    "http://localhost:7800/goals",
    "http://127.0.0.1:7800/",
    "http://[::1]/",
    "https://example.org/",
  ])
    await assert.rejects(get(url), /public website/);
  assert.equal(stub.mock.calls.length, 1);
});
