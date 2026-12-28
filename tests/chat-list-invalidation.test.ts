import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import chat from "../plugins/chat/index.ts";
import { createListCache } from "../plugins/chat/list-cache.ts";
import { createThreads, Marks, type ThreadView } from "../plugins/chat/threads.ts";
import type { Config } from "../src/config.ts";
import type { ChatItem } from "../src/history.ts";
import { openZorro } from "../src/kernel.ts";

type App = Awaited<ReturnType<typeof openZorro>>;
type Reply = ReturnType<typeof fauxAssistantMessage>;

const options = { timeout: 30_000 };

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "zorro-list-"));
  const faux = fauxProvider();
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
  const answer = (...replies: (string | (() => Promise<Reply>))[]) =>
    faux.setResponses(
      replies.map((reply) => () => (typeof reply === "string" ? fauxAssistantMessage(reply) : reply())),
    );
  const open = async () => {
    const app = await openZorro({ config, home, models, persona: "test", plugins: { chat } });
    apps.push(app);
    return app;
  };
  return { answer, open };
}

const ok = async (app: App, path: string, body?: object) => {
  const response = await app.fetch(
    new Request(`http://localhost${path}`, body && { method: "POST", body: JSON.stringify(body) }),
  );
  const text = await response.text();
  assert.equal(response.status, 200, `${path}: ${text}`);
  return JSON.parse(text);
};
const conversation = async ({ zorro }: App, id: string) =>
  id === "main" ? zorro.main : (await zorro.harness.conversation(Number(id) as ConversationId, zorro.ctx))!;
const create = async (app: App, title?: string) => (await ok(app, "/threads", { title })).id as string;
const update = (app: App, id: string, change: object) => ok(app, "/threads/update", { id, ...change });
const list = async (app: App) => (await ok(app, "/threads")).threads as ThreadView[];
const idle = async (app: App, id: string) => (await conversation(app, id)).waitForIdle(app.zorro.ctx);
/** Sends a message, waits for the answer, and returns the messages of the chat. */
const say = async (app: App, thread: string, text: string) => {
  await ok(app, "/send", { thread, text });
  await idle(app, thread);
  return (await ok(app, `/history?thread=${thread}`)).messages as ChatItem[];
};
/** Puts a message from Zorro in a chat without asking the model. */
const nudge = async (app: App, id: string, text: string, at: number) => {
  const { ctx } = app.zorro;
  const entry = { kind: "zorro.nudge", data: { text, at } };
  await (await (await conversation(app, id)).submit({ type: "write", entry }, ctx)).wait(ctx);
  await idle(app, id);
};

/** The list, which has to be exactly what reading every chat again gives: a store of its own hears of no commit. */
const checked = async (app: App) => {
  const shown = await list(app);
  assert.deepEqual(shown, JSON.parse(JSON.stringify(await createThreads(app.zorro).list())));
  return shown;
};

/** Lists the threads. Every chat that is read has its marks read, and every source that is looked up takes a commit. */
async function counted(t: TestContext, app: App) {
  const { harness, main } = app.zorro;
  const snapshot = t.mock.method(harness, "snapshot");
  const commit = t.mock.method(harness, "commit");
  await list(app);
  const chats = snapshot.mock.calls
    .map((call) => call.arguments as unknown as unknown[])
    .filter(([token]) => token === Marks)
    .map(([, id]) => (id === main.id ? "main" : String(id)));
  const commits = commit.mock.callCount();
  snapshot.mock.restore();
  commit.mock.restore();
  return { chats, commits };
}
const NOTHING = { chats: [], commits: 0 };

test("only a chat that changed is read again, among many and after a restart", options, async (t) => {
  const { open } = fixture(t);
  const app = await open();
  const ids: string[] = [];
  for (let n = 0; n < 40; n++) {
    const id = await create(app, `Chat ${n}`);
    await nudge(app, id, `Message ${n}`, 1_000 + n);
    ids.push(id);
  }
  const everything = ["main", ...ids].sort();
  assert.deepEqual((await counted(t, app)).chats.sort(), everything);
  assert.deepEqual(await counted(t, app), NOTHING);
  assert.deepEqual(
    (await checked(app)).map(({ id }) => id),
    ["main", ...ids.toReversed()],
  );

  // No page is open here, so nothing but the commit itself can have told the list.
  const [oldest, second, third, fourth] = ids as [string, string, string, string];
  await nudge(app, oldest, "News", 5_000);
  assert.deepEqual(await counted(t, app), { chats: [oldest], commits: 0 });
  const [, first] = await checked(app);
  assert.deepEqual([first!.id, first!.unread, first!.last!.text], [oldest, 2, "News"]);

  // What the owner says about a chat needs none of its messages.
  await update(app, second, { title: "Renamed" });
  await update(app, third, { pinned: true });
  await update(app, fourth, { archived: true });
  assert.deepEqual(await counted(t, app), NOTHING);
  const shown = await checked(app);
  const view = (id: string) => shown.find((thread) => thread.id === id)!;
  assert.deepEqual([view(second).title, view(fourth).archived, shown[1]!.id], ["Renamed", true, third]);

  await ok(app, "/threads/read", { id: oldest, unread: true });
  assert.deepEqual(await counted(t, app), { chats: [oldest], commits: 0 });
  assert.equal((await checked(app)).find(({ id }) => id === oldest)!.unread, 1);

  await update(app, second, { deleted: true });
  assert.deepEqual(await counted(t, app), NOTHING);
  assert.ok(!(await checked(app)).some(({ id }) => id === second));
  const added = await create(app, "New");
  assert.deepEqual(await counted(t, app), { chats: [added], commits: 0 });

  const before = await checked(app);
  await app.close();
  const next = await open();
  const all = ["main", added, ...ids.filter((id) => id !== second)].sort();
  assert.deepEqual((await counted(t, next)).chats.sort(), all);
  assert.deepEqual(await counted(t, next), NOTHING);
  assert.deepEqual(await checked(next), before);
});

test(
  "branches are looked up again only when what can be seen of their source changed",
  options,
  async (t) => {
    const { answer, open } = fixture(t);
    const app = await open();
    const origin = await create(app, "Boat");
    answer("Teal.");
    const [question] = await say(app, origin, "Which colour?");
    const source = { thread: origin, message: question!.id };
    const branches: string[] = [];
    for (let n = 0; n < 10; n++)
      branches.push((await ok(app, "/threads", { source, requestId: `click-${n}` })).id);
    const sources = async () =>
      (await checked(app)).filter(({ id }) => branches.includes(id)).map((view) => view.source?.title);
    const all = (title: string | undefined) => branches.map(() => title);
    assert.deepEqual(await sources(), all("Boat"));
    assert.deepEqual(await counted(t, app), NOTHING);

    // More messages in the source chat say nothing about the one they continue from.
    await nudge(app, origin, "One more thing", 1);
    assert.deepEqual(await counted(t, app), { chats: [origin], commits: 0 });
    await update(app, origin, { title: "Dinghy" });
    assert.deepEqual(await counted(t, app), NOTHING);
    assert.deepEqual(await sources(), all("Dinghy"));

    for (const [action, title] of [
      ["hide", undefined],
      ["show", "Dinghy"],
      ["delete", undefined],
    ] as const) {
      await ok(app, "/messages/context", { ...source, id: source.message, action });
      const { chats, commits } = await counted(t, app);
      assert.deepEqual([new Set(chats), commits], [new Set([origin]), branches.length], action);
      assert.deepEqual(await sources(), all(title), action);
    }

    // Deleting the chat takes a source away too, without a look at the message.
    const other = await create(app, "Mast");
    await nudge(app, other, "Oak or pine", 2);
    const [{ id: message }] = (await ok(app, `/history?thread=${other}`)).messages as [ChatItem];
    const last = (await ok(app, "/threads", { source: { thread: other, message }, requestId: "last" })).id;
    const lastView = async () => (await checked(app)).find(({ id }) => id === last)!;
    assert.equal((await lastView()).source!.title, "Mast");
    await update(app, other, { deleted: true });
    assert.deepEqual(await counted(t, app), NOTHING);
    assert.deepEqual([(await lastView()).source, (await lastView()).sourceUnavailable], [undefined, true]);
  },
);

test("work, waiting messages, reads, a reset and a deleted message show at once", options, async (t) => {
  const { answer, open } = fixture(t);
  const app = await open();
  const id = await create(app);
  const view = async () => (await checked(app)).find((thread) => thread.id === id)!;
  await update(app, id, { archived: true });
  assert.deepEqual([(await view()).title, (await view()).archived], ["", true]);

  const started = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<Reply>();
  answer(() => {
    started.resolve();
    return reply.promise;
  }, "Both done.");
  await ok(app, "/send", { thread: id, text: "Paint the mast" });
  await started.promise;
  const working = await view();
  assert.deepEqual([working.busy, working.archived, working.title], [true, false, "Paint the mast"]);
  assert.equal(working.last!.text, "Paint the mast");
  // This one waits until Zorro has finished a step, and is no message of the chat before that.
  await ok(app, "/send", { thread: id, text: "And the hull" });
  assert.equal((await view()).last!.text, "Paint the mast");
  reply.resolve(fauxAssistantMessage("Mast done."));
  await idle(app, id);
  const done = await view();
  assert.deepEqual([done.busy, done.unread, done.last!.text], [false, 2, "Both done."]);

  const { messages } = (await ok(app, `/history?thread=${id}`)) as { messages: ChatItem[] };
  await ok(app, "/threads/read", { id, through: messages.at(-1)!.id });
  assert.equal((await view()).unread, 0);
  await ok(app, "/context", { thread: id, action: "reset" });
  await idle(app, id);
  assert.equal((await view()).last!.text, "Both done.", "a reset is no message");

  await ok(app, "/messages/context", { thread: id, id: messages.at(-1)!.id, action: "delete" });
  assert.notEqual((await view()).last!.text, "Both done.");
  await ok(app, "/messages/context", { thread: id, id: messages[0]!.id, action: "delete" });
  assert.equal((await view()).title, "", "the name went with its message");
});

test("a list that was being read when a message was deleted is not kept", options, async (t) => {
  const { answer, open } = fixture(t);
  const app = await open();
  const id = await create(app);
  answer("Noted.");
  const [secret] = await say(app, id, "Meet at the old mill");

  const { harness } = app.zorro;
  const snapshot = harness.snapshot.bind(harness) as unknown as (...args: unknown[]) => Promise<unknown>;
  const reading = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let held = false;
  // The first list stops with the marks from before the deletion in hand.
  const hold = async (...args: unknown[]) => {
    const value = await snapshot(...args);
    if (!held && args[0] === Marks && args[1] === Number(id)) {
      held = true;
      reading.resolve();
      await release.promise;
    }
    return value;
  };
  const mock = t.mock.method(harness, "snapshot", hold as never);
  const early = list(app);
  await reading.promise;
  await ok(app, "/messages/context", { thread: id, id: secret!.id, action: "delete", turn: true });

  // Neither the list that starts now nor a later one gets what the first is still reading.
  const clean = async () => {
    const shown = await checked(app);
    assert.doesNotMatch(JSON.stringify(shown), /mill|Noted/);
    const { title, unread, last } = shown.find((thread) => thread.id === id)!;
    assert.deepEqual([title, unread, last], ["", 0, undefined]);
  };
  await clean();
  release.resolve();
  await early;
  mock.mock.restore();
  await clean();
  assert.deepEqual(await counted(t, app), NOTHING);
});

test("the cache shares reads, and keeps none that failed, was overtaken or belongs to no thread", async () => {
  const cache = createListCache<string>();
  let reads = 0;
  const read = async () => `read ${++reads}`;
  const summary = (thread = 1, seen = 0) => cache.summary(thread, seen, read);

  // Nothing is kept before the commits are followed.
  assert.deepEqual([await summary(), await summary()], ["read 1", "read 2"]);
  cache.follow();
  assert.deepEqual(await Promise.all([summary(), summary()]), ["read 3", "read 3"]);
  assert.equal(await summary(1, 5), "read 4", "the owner has seen more");
  cache.changed(2);
  assert.equal(await summary(1, 5), "read 4", "another conversation");

  const slow = Promise.withResolvers<string>();
  cache.changed(1);
  const overtaken = cache.summary(1, 5, () => slow.promise);
  cache.changed(1);
  assert.equal(await summary(1, 5), "read 5");
  slow.resolve("old");
  assert.equal(await overtaken, "old");
  assert.equal(await summary(1, 5), "read 5");

  cache.changed(1);
  await assert.rejects(
    cache.summary(1, 5, async () => {
      throw new Error("Closed");
    }),
    /Closed/,
  );
  assert.equal(await summary(1, 5), "read 6");

  // A source belongs to another conversation than its thread, and only the marks there matter.
  let looks = 0;
  const source = () => cache.source(1, 7, async () => ++looks > 0);
  await source();
  cache.changed(7);
  cache.changed(1, true);
  await source();
  assert.equal(looks, 1);
  cache.changed(7, true);
  await source();
  assert.equal(looks, 2);

  assert.equal(await summary(3), "read 7");
  cache.retain(new Set([3]));
  assert.equal(await summary(3), "read 7");
  await source();
  assert.equal(looks, 3);

  cache.close();
  assert.deepEqual([await summary(3), await summary(3)], ["read 8", "read 9"]);
});
