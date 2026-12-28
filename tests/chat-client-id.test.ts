/**
 * How a page tells its own message from an equal one of another page: the real chat plugin in a temporary home, with a
 * scripted model.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { ConversationId, JsonObject } from "@earendil-works/pi-durable";
import chat from "../plugins/chat/index.ts";
import type { MarksView } from "../plugins/chat/threads.ts";
import type { Config } from "../src/config.ts";
import { APP, type ChatItem, type ClientMessage, clientIdFrom, history } from "../src/history.ts";
import { openZorro } from "../src/kernel.ts";

type App = Awaited<ReturnType<typeof openZorro>>;
type Reply = ReturnType<typeof fauxAssistantMessage>;
type Page = { messages: ChatItem[]; marks: MarksView };
type Event = { type: string; message?: ChatItem; messages?: ChatItem[] };

const uuid = () => crypto.randomUUID() as string;

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "zorro-client-id-"));
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  const config: Config = {
    owner: "Robin",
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
  /** What the model was sent, request by request. */
  const requests: string[] = [];
  const answer = (...replies: (string | Reply | (() => Promise<Reply>))[]) =>
    faux.setResponses(
      replies.map((reply) => (...args: unknown[]) => {
        requests.push(JSON.stringify(args[0]));
        if (typeof reply === "function") return reply();
        return typeof reply === "string" ? fauxAssistantMessage(reply) : reply;
      }),
    );
  const open = async () => {
    const app = await openZorro({ config, home, models, persona: "test", plugins: { chat } });
    apps.push(app);
    return app;
  };
  return { answer, requests, open };
}

const call = (app: App, path: string, body?: object) =>
  app.fetch(new Request(`http://localhost${path}`, body && { method: "POST", body: JSON.stringify(body) }));
const ok = async (app: App, path: string, body?: object) => {
  const response = await call(app, path, body);
  const text = await response.text();
  assert.equal(response.status, 200, `${path}: ${text}`);
  return JSON.parse(text);
};
const read = async (app: App, thread = "main") => (await ok(app, `/history?thread=${thread}`)) as Page;
const isOwner = (item: ChatItem): item is ClientMessage => item.role === "owner";
const mine = async (app: App, thread?: string) => (await read(app, thread)).messages.filter(isOwner);
const idsOf = (messages: readonly ClientMessage[]) => messages.map(({ clientId }) => clientId);
const idle = async ({ zorro }: App, thread = "main") => {
  const conversation =
    thread === "main"
      ? zorro.main
      : await zorro.harness.conversation(Number(thread) as ConversationId, zorro.ctx);
  await conversation!.waitForIdle(zorro.ctx);
};

/** Reads an event stream as a page does. */
async function listen(app: App, thread = "main") {
  const response = await app.fetch(new Request(`http://localhost/events?thread=${thread}`));
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const events: Event[] = [];
  let rest = "";
  const until = async (wanted: (event: Event) => boolean) => {
    for (;;) {
      const found = events.find(wanted);
      if (found) return found;
      const { value, done } = await reader.read();
      assert.ok(!done, "the stream ended");
      const parts = (rest + decoder.decode(value, { stream: true })).split("\n\n");
      rest = parts.pop()!;
      events.push(...parts.map((part) => JSON.parse(part.slice("data: ".length)) as Event));
    }
  };
  return { events, until, cancel: () => reader.cancel() };
}

test("only an id written as crypto.randomUUID does may be shown", () => {
  for (let i = 0; i < 50; i++) {
    const id = uuid();
    assert.equal(clientIdFrom(id), id);
  }
  const id = "3b241101-e2bb-4255-8caf-4136c566a962";
  assert.equal(clientIdFrom(id), id);
  for (const other of [
    undefined,
    null,
    7,
    [id],
    "",
    "once",
    id.toUpperCase(),
    id.replaceAll("-", ""),
    `{${id}}`,
    `urn:uuid:${id}`,
    ` ${id}`,
    `${id}\n`,
    `action:${id}`,
    "3b241101-e2bb-1255-8caf-4136c566a962", // version 1: made from a time and a device
    "3b241101-e2bb-7255-8caf-4136c566a962", // version 7: made from a time
    "3b241101-e2bb-4255-ccaf-4136c566a962", // another variant
    "00000000-0000-0000-0000-000000000000",
  ])
    assert.equal(clientIdFrom(other), undefined, JSON.stringify(other));
});

test("equal messages of two pages keep their own ids, live and in the history, also after a restart", {
  timeout: 20_000,
}, async (t) => {
  const f = fixture(t);
  const app = await f.open();
  const side = (await ok(app, "/threads", { title: "Side" })).id as string;
  for (const thread of ["main", side]) {
    const pages = [await listen(app, thread), await listen(app, thread)];
    const ids = [uuid(), uuid()];
    for (const id of ids) {
      f.answer("Noted.");
      await ok(app, "/send", { text: "Buy milk", id, thread });
      await idle(app, thread);
    }
    const messages = await mine(app, thread);
    assert.deepEqual(
      messages.map(({ text, clientId }) => [text, clientId]),
      ids.map((id) => ["Buy milk", id]),
    );
    for (const page of pages) {
      await page.until(({ message }) => message?.id === messages[1]!.id);
      const live = page.events.flatMap(({ message }) => (message && isOwner(message) ? [message] : []));
      assert.deepEqual(live, messages);
      await page.cancel();
    }
  }
  const before = [await read(app), await read(app, side)];
  await app.close();

  const next = await f.open();
  assert.deepEqual([await read(next), await read(next, side)], before);
  const page = await listen(next, side);
  const { messages } = await page.until(({ type }) => type === "history");
  assert.deepEqual(messages, before[1]!.messages);
  await page.cancel();
});

test("equal messages that wait for their turn together come with their own ids", {
  timeout: 20_000,
}, async (t) => {
  const f = fixture(t);
  const app = await f.open();
  const started = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<Reply>();
  f.answer(
    () => {
      started.resolve();
      return reply.promise;
    },
    "Both noted.",
    "Done.",
  );
  await ok(app, "/send", { text: "Start" });
  await started.promise;
  const ids = [uuid(), uuid()];
  for (const id of ids) await ok(app, "/send", { text: "Buy milk", id });
  reply.resolve(fauxAssistantMessage("Started."));
  await idle(app);
  assert.deepEqual(idsOf(await mine(app)), [undefined, ...ids]);
});

test("a repeated request keeps the one message and its id, also after a restart", {
  timeout: 20_000,
}, async (t) => {
  const f = fixture(t);
  const app = await f.open();
  f.answer("Noted.");
  const request = { text: "Buy milk", id: uuid() };
  const results = await Promise.all(Array.from({ length: 6 }, () => ok(app, "/send", request)));
  for (const result of results) assert.deepEqual(result, results[0]);
  assert.deepEqual(Object.keys(results[0]).sort(), ["ok", "status", "submission", "thread"]);
  await idle(app);
  const before = await read(app);
  assert.deepEqual(idsOf(before.messages.filter(isOwner)), [request.id]);
  await app.close();

  const next = await f.open();
  assert.deepEqual(await ok(next, "/send", request), results[0]);
  const refused = await call(next, "/send", { ...request, text: "Buy oat milk" });
  assert.equal(refused.status, 409);
  assert.ok(!(await refused.text()).includes(request.id));
  await idle(next);
  assert.deepEqual(await read(next), before);
  assert.equal(f.requests.length, 1);
});

test("other request ids work as before and are neither shown nor put in the message", {
  timeout: 20_000,
}, async (t) => {
  const f = fixture(t);
  const app = await f.open();
  const page = await listen(app);
  const ids = ["once", "robin@example.com", uuid().toUpperCase(), `action:${uuid()}`];
  for (const id of ids) {
    f.answer("Noted.");
    const request = { text: `Message ${ids.indexOf(id)}`, id };
    const result = await ok(app, "/send", request);
    await idle(app);
    // Read as it comes: the stream of a page that does not read is ended.
    await page.until(({ message }) => message?.text === request.text);
    assert.deepEqual(await ok(app, "/send", request), result);
    assert.equal((await ok(app, `/send/status?id=${encodeURIComponent(id)}`)).state, "done");
  }
  f.answer("Noted.");
  await ok(app, "/send", { text: "Without an id" });
  await idle(app);

  const messages = await mine(app);
  assert.equal(messages.length, ids.length + 1);
  for (const message of messages) assert.ok(!("clientId" in message), message.text);
  await page.until(({ message }) => message?.id === messages.at(-1)!.id);
  await page.cancel();
  const { items } = await app.zorro.main.entries({}, 100, undefined, app.zorro.ctx);
  const everything = JSON.stringify([await read(app), page.events, items.map(({ data }) => data ?? null)]);
  for (const id of ids) assert.ok(!everything.includes(id), id);
});

test("only the owner's messages from the app show an id, and only a valid one", {
  timeout: 20_000,
}, async (t) => {
  const f = fixture(t);
  const app = await f.open();
  const { main, ctx, message } = app.zorro;
  const shown = uuid();
  for (const [text, extra, requestId] of [
    ["From the app", { via: APP, clientId: shown }, shown],
    // Accepted before the id was kept with the message.
    ["From an earlier version", { via: APP }, uuid()],
    ["From a channel", { via: "telegram", clientId: uuid() }, uuid()],
    ["From nowhere", { clientId: uuid() }, uuid()],
    ["Not a valid id", { via: APP, clientId: "robin@example.com" }, uuid()],
  ] as const) {
    f.answer("Noted.");
    const base = message(text, "owner");
    const data: JsonObject = { ...(base.entry!.data as JsonObject), ...extra };
    const entry = { kind: base.entry!.kind, data };
    await (await main.submit({ ...base, entry, requestId }, ctx)).wait(ctx);
  }
  const nudge = { text: "From Zorro", at: Date.now(), via: APP, clientId: uuid() };
  await (await main.submit({ type: "write", entry: { kind: "zorro.nudge", data: nudge } }, ctx)).wait(ctx);

  const { messages } = await read(app);
  assert.equal(messages.at(-1)!.text, "From Zorro");
  assert.deepEqual(
    messages.flatMap((item) => ("clientId" in item ? [[item.text, item.clientId]] : [])),
    [["From the app", shown]],
  );
});

test("hiding keeps the id for the owner, and a deleted message takes its id along", {
  timeout: 20_000,
}, async (t) => {
  const f = fixture(t);
  let app = await f.open();
  const [quoted, kept, gone] = [uuid(), uuid(), uuid()];
  f.answer("Noted.");
  await ok(app, "/send", { text: "Buy milk", id: quoted });
  await idle(app);
  const replyTo = (await mine(app))[0]!.id;
  f.answer("Noted.");
  await ok(app, "/send", { text: "Buy milk", id: kept, replyTo });
  await idle(app);
  f.answer("Noted.");
  const request = { text: "Buy milk", id: gone };
  const accepted = await ok(app, "/send", request);
  await idle(app);

  const [first, second, third] = await mine(app);
  assert.deepEqual(second!.replyTo, { id: first!.id, role: "owner", text: "Buy milk" });
  await ok(app, "/messages/context", { id: second!.id, action: "hide" });
  assert.deepEqual(idsOf(await mine(app)), [quoted, kept, gone]);
  await ok(app, "/messages/context", { id: third!.id, action: "delete" });
  // The quote goes with the quoted message. The message that quoted it keeps its id.
  await ok(app, "/messages/context", { id: first!.id, action: "delete" });

  const check = async () => {
    const page = await listen(app);
    const event = await page.until(({ type }) => type === "history");
    await page.cancel();
    for (const { messages } of [await read(app), { messages: event.messages! }]) {
      const [only, ...others] = messages.filter(isOwner);
      assert.deepEqual([only!.id, only!.clientId, only!.replyTo], [second!.id, kept, undefined]);
      assert.deepEqual(others, []);
      for (const id of [quoted, gone]) assert.ok(!JSON.stringify(messages).includes(id));
    }
  };
  await check();
  await app.close();
  app = await f.open();
  await check();
  // A repeat brings no deleted message back.
  assert.deepEqual(await ok(app, "/send", request), accepted);
  await idle(app);
  await check();
  assert.equal(f.requests.length, 3);
});

test("the id stays out of requests to the model, tools, searches, the chat list and logs", {
  timeout: 20_000,
}, async (t) => {
  const f = fixture(t);
  const logged: string[] = [];
  for (const method of ["log", "warn", "error"] as const)
    t.mock.method(console, method, (...args: unknown[]) => logged.push(args.map(String).join(" ")));
  const app = await f.open();
  const { zorro } = app;
  const side = (await ok(app, "/threads", {})).id as string;
  const ids = [uuid(), uuid(), uuid()];
  f.answer("Noted.");
  await ok(app, "/send", { text: "The walnut boat", id: ids[0], thread: side });
  await idle(app, side);
  const [boat] = await mine(app, side);
  assert.equal(boat!.clientId, ids[0]);
  f.answer("Noted.");
  await ok(app, "/send", { text: "And the oars?", id: ids[1], thread: side, replyTo: boat!.id });
  await idle(app, side);

  const branch = await ok(app, "/threads", {
    source: { thread: side, message: boat!.id },
    requestId: "branch-1",
  });
  f.answer("Noted.");
  await ok(app, "/send", { text: "What about that?", thread: branch.id });
  await idle(app, branch.id);
  assert.match(f.requests.at(-1)!, /branched this chat[\s\S]*The walnut boat/);

  const uses = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
    fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
  f.answer(
    uses("chat_list", {}),
    uses("chat_search", { query: "walnut" }),
    uses("chat_read", { chat: side }),
    "Looked.",
  );
  await ok(app, "/send", { text: "Please look", id: ids[2] });
  await idle(app);
  const { items } = await zorro.main.entries({}, 100, undefined, zorro.ctx);
  const results = items.flatMap(({ model }) => (model ?? []).filter(({ role }) => role === "toolResult"));
  assert.equal(results.length, 3);
  assert.match(JSON.stringify(results), /The walnut boat/);

  const conversation = (await zorro.harness.conversation(Number(side) as ConversationId, zorro.ctx))!;
  const seen = await history(conversation, zorro.ctx, 50);
  assert.ok(seen.some(({ text }) => text === "The walnut boat"));
  const found = await ok(app, "/search?q=walnut");
  assert.equal(found.results[0].id, boat!.id);
  const list = await ok(app, "/threads");
  assert.equal(list.threads.length, 3);
  const elsewhere = { requests: f.requests, results, seen, found, list, logged };
  for (const [place, content] of Object.entries(elsewhere))
    for (const id of ids) assert.ok(!JSON.stringify(content).includes(id), place);
});
