/** A name Zorro made goes with the message it was made from: the real chat in a temporary home, with a fake model. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import chat from "../plugins/chat/index.ts";
import { createThreads, Marks, Threads, type ThreadView } from "../plugins/chat/threads.ts";
import type { Config } from "../src/config.ts";
import type { ChatItem } from "../src/history.ts";
import { openZorro } from "../src/kernel.ts";

type App = Awaited<ReturnType<typeof openZorro>>;
type Reply = ReturnType<typeof fauxAssistantMessage>;
type Hit = { thread: string; title: string; text: string };

const LONG =
  "Hi Zorro! Could you please plan a three day walking trip through the Lake District for my parents, because they have never been there?";
const START = `${LONG.slice(0, 47)}…`;
const SHORT = "Plan a three day walking trip";
const options = { timeout: 20_000 };

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "zorro-title-cleanup-"));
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
  /** One for each time the model was asked. */
  const requests: string[] = [];
  const answer = (...replies: (string | (() => Promise<Reply>))[]) =>
    faux.setResponses(
      replies.map((reply) => (...args: unknown[]) => {
        requests.push(JSON.stringify(args[0]));
        return typeof reply === "string" ? fauxAssistantMessage(reply) : reply();
      }),
    );
  const open = async () => {
    const app = await openZorro({ config, home, models, persona: "test", plugins: { chat } });
    apps.push(app);
    return app;
  };
  /** Closing waits for names that are being made, so what the next start shows is final. */
  const restart = async (app: App) => {
    await app.close();
    return open();
  };
  return { answer, requests, open, restart };
}

const call = async (app: App, path: string, body?: object) =>
  app.fetch(new Request(`http://localhost${path}`, body && { method: "POST", body: JSON.stringify(body) }));
const ok = async (app: App, path: string, body?: object) => {
  const response = await call(app, path, body);
  const text = await response.text();
  assert.equal(response.status, 200, `${path}: ${text}`);
  return JSON.parse(text);
};
const conversation = async ({ zorro }: App, id: string) =>
  (await zorro.harness.conversation(Number(id) as ConversationId, zorro.ctx))!;
const create = async (app: App, title?: string) => (await ok(app, "/threads", { title })).id as string;
const branch = async (app: App, thread: string, message: string, requestId: string) =>
  (await ok(app, "/threads", { source: { thread, message }, requestId })).id as string;
/** Sends a message and waits for the answer. Returns the ids of both. */
const say = async (app: App, thread: string, text: string) => {
  await ok(app, "/send", { thread, text });
  await (await conversation(app, thread)).waitForIdle(app.zorro.ctx);
  const { messages } = (await ok(app, `/history?thread=${thread}`)) as { messages: ChatItem[] };
  const [mine, reply] = messages.slice(-2);
  return { mine: mine!.id, reply: reply!.id };
};
const change = (app: App, thread: string, id: string, action: string, extra: object = {}) =>
  ok(app, "/messages/context", { thread, id, action, ...extra });
const list = async (app: App) => (await ok(app, "/threads")).threads as ThreadView[];
const view = async (app: App, id: string) => (await list(app)).find((thread) => thread.id === id);
const titleOf = async (app: App, id: string) => (await view(app, id))?.title;
const search = async (app: App, words: string) =>
  (await ok(app, `/search?q=${encodeURIComponent(words)}`)).results as Hit[];
const store = async ({ zorro }: App) => (await zorro.harness.snapshot(Threads, zorro.ctx))!.threads;

async function until(what: string, holds: () => unknown) {
  for (let attempt = 0; attempt < 300; attempt++) {
    if (await holds()) return;
    await setTimeout(10);
  }
  assert.fail(`${what} took too long`);
}
const named = (app: App, id: string, title: string) =>
  until(`The name "${title}"`, async () => (await titleOf(app, id)) === title);

test("a made name goes everywhere with its message, and the next message gives one", options, async (t) => {
  const { answer, open, restart } = fixture(t);
  let app = await open();
  const thread = await create(app);
  answer("A plan.", "Bring a raincoat.", "Noted.");
  const first = await say(app, thread, LONG);
  await named(app, thread, SHORT);
  const later = await say(app, thread, "What about rain?");
  const side = await branch(app, thread, later.reply, "side");
  assert.equal((await view(app, side))!.source!.title, SHORT);
  assert.deepEqual(
    (await search(app, "raincoat")).map(({ title }) => title),
    [SHORT],
  );

  // Neither a later message nor the reply gave the name.
  await change(app, thread, later.mine, "delete");
  await change(app, thread, first.reply, "delete");
  assert.equal(await titleOf(app, thread), SHORT);

  await change(app, thread, first.mine, "delete");
  const gone = async () => {
    assert.equal(await titleOf(app, thread), "");
    assert.equal((await view(app, side))!.source!.title, "");
    assert.equal((await app.zorro.services.branchPoint!(Number(side)))!.title, "");
    assert.deepEqual(
      (await search(app, "raincoat")).map(({ title }) => title),
      [""],
    );
    assert.doesNotMatch(JSON.stringify([await list(app), await store(app)]), /walking trip|Lake District/);
  };
  await gone();
  app = await restart(app);
  await gone();

  await say(app, thread, "Pack the tent");
  assert.equal(await titleOf(app, thread), "Pack the tent");
  app = await restart(app);
  assert.equal(await titleOf(app, thread), "Pack the tent");
  assert.equal((await view(app, side))!.source!.title, "Pack the tent");
});

test("hiding keeps the name for the owner only, and deleting a hidden turn takes it", options, async (t) => {
  const { answer, open, restart } = fixture(t);
  let app = await open();
  const thread = await create(app);
  answer("Teal.");
  const { mine } = await say(app, thread, "Boat colours");
  const forZorro = async () =>
    createThreads(app.zorro).titleForZorro({ id: Number(thread) as ConversationId });

  await change(app, thread, mine, "hide", { turn: true });
  for (const _ of ["at once", "after a restart"]) {
    assert.equal(await titleOf(app, thread), "Boat colours");
    assert.equal(await forZorro(), "");
    app = await restart(app);
  }
  await change(app, thread, mine, "show");
  assert.equal(await forZorro(), "Boat colours");
  await change(app, thread, mine, "hide", { turn: true });
  await change(app, thread, mine, "delete", { turn: true });
  assert.equal(await titleOf(app, thread), "");
  assert.equal(await titleOf(await restart(app), thread), "");
});

test("names the owner gave stay, also with the words of the deleted message", options, async (t) => {
  const { answer, open, restart } = fixture(t);
  const app = await open();
  const created = await create(app, "Boat colours");
  const [renamed, same] = [await create(app), await create(app)];
  answer("One.", "Two.", "Three.");
  const all = [created, renamed, same];
  const messages: string[] = [];
  for (const thread of all) messages.push((await say(app, thread, "Boat colours")).mine);
  await ok(app, "/threads/update", { id: renamed, title: "Paint" });
  // The same words, but chosen by the owner now.
  await ok(app, "/threads/update", { id: same, title: "Boat colours" });

  for (const [index, thread] of all.entries()) await change(app, thread, messages[index]!, "delete");
  const titles = async (from: App) => Promise.all(all.map((thread) => titleOf(from, thread)));
  const kept = ["Boat colours", "Paint", "Boat colours"];
  assert.deepEqual(await titles(app), kept);
  assert.deepEqual(await titles(await restart(app)), kept);
});

test("a branch is called Side chat again once the message that named it is deleted", options, async (t) => {
  const { answer, open, restart } = fixture(t);
  const app = await open();
  const origin = await create(app, "Boat");
  answer("Teal.", "Sure.");
  const { reply } = await say(app, origin, "Which colour?");
  const side = await branch(app, origin, reply, "side");
  const { mine } = await say(app, side, "Compare paints");
  assert.equal(await titleOf(app, side), "Compare paints");
  await change(app, side, mine, "delete");
  assert.equal(await titleOf(app, side), "Side chat");
  const after = await view(await restart(app), side);
  assert.deepEqual([after!.title, after!.source!.title], ["Side chat", "Boat"]);
});

test("a message deleted before its reply leaves no name behind", options, async (t) => {
  const { answer, requests, open, restart } = fixture(t);
  const app = await open();
  const thread = await create(app);
  const blocked = Promise.withResolvers<Reply>();
  answer(() => blocked.promise);
  await ok(app, "/send", { thread, text: LONG });
  await until("The request", () => requests.length === 1);
  assert.equal(await titleOf(app, thread), START);
  const [message] = (await ok(app, `/history?thread=${thread}`)).messages as ChatItem[];
  const deleting = change(app, thread, message!.id, "delete", { stop: true });
  await setTimeout(50);
  blocked.resolve(fauxAssistantMessage("Too late."));
  await deleting;
  assert.equal(await titleOf(app, thread), "");
  // The restart waits for names under way, and looks again for those still due.
  const next = await restart(app);
  assert.equal(await titleOf(await restart(next), thread), "");
});

test("the start cleans up names left by an earlier version, and only those", options, async (t) => {
  const { answer, open, restart } = fixture(t);
  const app = await open();
  const [tracked, untracked, other, renamed] = [
    await create(app),
    await create(app),
    await create(app),
    await create(app),
  ];
  const all = [tracked, untracked, other, renamed];
  answer("One.", "Two.", "Three.", "Four.");
  const sources: number[] = [];
  for (const thread of all) sources.push(Number((await say(app, thread, "Boat colours")).mine));
  // As it was stored when deleting a message left the name, and before it was kept who gave one.
  await app.zorro.harness.commit(async (tx) => {
    const { threads } = await tx.doc(Threads);
    delete threads[untracked]!.auto;
    delete threads[other]!.auto;
    delete threads[renamed]!.auto;
    threads[renamed]!.title = "Paint";
    for (const [index, thread] of all.entries())
      if (thread !== other)
        (await tx.doc(Marks, Number(thread) as ConversationId)).deleted[sources[index]!] = true;
  }, app.zorro.ctx);

  const next = await restart(app);
  const titles = await Promise.all(all.map((thread) => titleOf(next, thread)));
  assert.deepEqual(titles, ["", "", "Boat colours", "Paint"]);

  // One from before `auto` goes when its message is deleted now, too.
  await change(next, other, String(sources[2]), "delete");
  assert.equal(await titleOf(next, other), "");
});

test("repeating a request for a deleted side chat neither gives it nor makes another", options, async (t) => {
  const { answer, open, restart } = fixture(t);
  let app = await open();
  const origin = await create(app, "Boat");
  answer("Teal.");
  const { mine } = await say(app, origin, "Which colour?");
  const side = await branch(app, origin, mine, "click");
  assert.equal(await branch(app, origin, mine, "click"), side);
  await ok(app, "/threads/update", { id: side, deleted: true });

  const body = { source: { thread: origin, message: mine }, requestId: "click" };
  for (const _ of ["at once", "after a restart"]) {
    const before = Object.keys(await store(app));
    assert.equal((await call(app, "/threads", body)).status, 410);
    assert.equal((await call(app, "/threads", { ...body, title: "Paint" })).status, 409);
    assert.deepEqual(Object.keys(await store(app)), before);
    assert.equal(await view(app, side), undefined);
    app = await restart(app);
  }
  // Another click is another request.
  assert.notEqual(await branch(app, origin, mine, "another click"), side);
});

test("a chat deleted right as it is made does not stay among the open ones", options, async (t) => {
  const { open } = fixture(t);
  const app = await open();
  const { harness, ctx } = app.zorro;
  const threads = createThreads(app.zorro);
  const commit = harness.commit.bind(harness);
  let deleted: string | undefined;
  // The owner deletes it on another device between the commit that makes it and the answer.
  t.mock.method(harness, "commit", async (...args: Parameters<typeof commit>) => {
    const result = await commit(...args);
    if (deleted === undefined && typeof result === "string") {
      deleted = result;
      await threads.update(result, { deleted: true });
    }
    return result;
  });
  const id = await threads.create("Boat");
  t.mock.restoreAll();
  assert.equal(deleted, id);
  assert.equal(threads.isThread(Number(id)), false);
  assert.deepEqual(
    (await threads.all()).map((one) => one.id),
    [app.zorro.main.id],
  );
  await threads.stop();
  assert.equal((await harness.snapshot(Threads, ctx))!.threads[id]!.deleted, true);
});
