import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import { KEEP_BRANCH_RECEIPTS, keepReceipt } from "../plugins/chat/branch.ts";
import chat from "../plugins/chat/index.ts";
import { Threads, type ThreadView } from "../plugins/chat/threads.ts";
import type { Config } from "../src/config.ts";
import type { ChatItem } from "../src/history.ts";
import { openZorro } from "../src/kernel.ts";

type App = Awaited<ReturnType<typeof openZorro>>;
type Source = { thread: string; message: string };

const options = { timeout: 20_000 };

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "zorro-branch-"));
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
  const answer = (...replies: string[]) =>
    faux.setResponses(
      replies.map((reply) => (...args: unknown[]) => {
        requests.push(JSON.stringify(args[0]));
        return fauxAssistantMessage(reply);
      }),
    );
  const open = async () => {
    const app = await openZorro({ config, home, models, persona: "test", plugins: { chat } });
    apps.push(app);
    return app;
  };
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
  id === "main" ? zorro.main : (await zorro.harness.conversation(Number(id) as ConversationId, zorro.ctx))!;
const read = async (app: App, thread: string) =>
  (await ok(app, `/history?thread=${thread}`)).messages as ChatItem[];
/** Sends a message and waits for the answer. Returns the messages of the chat. */
const say = async (app: App, thread: string, text: string) => {
  await ok(app, "/send", { thread, text });
  await (await conversation(app, thread)).waitForIdle(app.zorro.ctx);
  return read(app, thread);
};
const list = async (app: App) => (await ok(app, "/threads")).threads as ThreadView[];
const view = async (app: App, id: string) => (await list(app)).find((thread) => thread.id === id)!;
const branch = async (app: App, source: Source, requestId: string, title?: string) =>
  (await ok(app, "/threads", { source, requestId, title })).id as string;
const branchPoint = (app: App, id: string) => app.zorro.services.branchPoint!(Number(id));

test("a side chat continues from a message, copies nothing and sends nothing", options, async (t) => {
  const { answer, requests, open } = fixture(t);
  const app = await open();
  answer("Teal suits it.", "The mast is next.");
  const [, reply] = await say(app, "main", "Which colour for the boat?");
  await say(app, "main", "And then?");
  const source = { thread: "main", message: reply!.id };
  const id = await branch(app, source, "click");

  const made = await view(app, id);
  assert.deepEqual(made.source, { ...source, title: "Main chat" });
  assert.equal(made.sourceUnavailable, undefined);
  assert.deepEqual([made.title, made.busy, made.unread, made.last], ["Side chat", false, 0, undefined]);
  assert.deepEqual(await branchPoint(app, id), { ...source, title: "Main chat" });
  assert.deepEqual(await read(app, id), []);
  assert.equal(requests.length, 2, "the model was not asked");
  assert.equal((await read(app, "main")).length, 4);
  // Only the two ids are kept: neither the words nor the name of the chat.
  const stored = (await app.zorro.harness.snapshot(Threads, app.zorro.ctx))!.threads[id]!;
  assert.deepEqual([stored.source, stored.title], [source, ""]);

  // An ordinary new chat stays blank, whatever request id comes along.
  const blank = (await ok(app, "/threads", { requestId: "click" })).id as string;
  assert.notEqual(blank, id);
  const { title, ...rest } = await view(app, blank);
  assert.equal(title, "");
  assert.ok(!("source" in rest) && !("sourceUnavailable" in rest));
  assert.equal(await branchPoint(app, blank), undefined);
  assert.equal(await branchPoint(app, String(app.zorro.main.id)), undefined);
});

test("the first message names a branch, and a given name stays", options, async (t) => {
  const { answer, open, restart } = fixture(t);
  const app = await open();
  answer("Teal.", "Sure.", "Sure again.");
  const [question] = await say(app, "main", "Which colour for the boat?");
  const source = { thread: "main", message: question!.id };
  const plain = await branch(app, source, "one");
  const given = await branch(app, source, "two", "  Paint  ");
  assert.deepEqual([(await view(app, plain)).title, (await view(app, given)).title], ["Side chat", "Paint"]);

  assert.deepEqual(
    (await say(app, plain, "Compare paints")).map(({ text }) => text),
    ["Compare paints", "Sure."],
  );
  await say(app, given, "Compare brushes");
  const next = await restart(app);
  assert.equal((await view(next, plain)).title, "Compare paints");
  assert.equal((await view(next, given)).title, "Paint");
  assert.deepEqual((await view(next, plain)).source, { ...source, title: "Main chat" });
});

test("a repeated click makes one chat, also at once and after a restart", options, async (t) => {
  const { answer, open, restart } = fixture(t);
  const app = await open();
  answer("Teal.");
  const [question, reply] = await say(app, "main", "Which colour for the boat?");
  const source = { thread: "main", message: question!.id };
  const [first, second] = await Promise.all([branch(app, source, "click"), branch(app, source, "click")]);
  assert.equal(first, second);
  assert.equal((await list(app)).length, 2);

  // The id stands for the source and the title it came with.
  const other = { thread: "main", message: reply!.id };
  assert.equal((await call(app, "/threads", { source: other, requestId: "click" })).status, 409);
  assert.equal((await call(app, "/threads", { source, requestId: "click", title: "Paint" })).status, 409);
  assert.notEqual(await branch(app, source, "another click"), first);

  const next = await restart(app);
  await ok(next, "/messages/context", { id: source.message, action: "delete" });
  assert.equal(await branch(next, source, "click"), first, "the same answer although the message is gone");
  assert.equal((await call(next, "/threads", { source, requestId: "new" })).status, 404);
  // A repeat neither gives the deleted chat back nor makes another in its place, also after a restart.
  await ok(next, "/threads/update", { id: first, deleted: true });
  const stored = async ({ zorro }: App) =>
    structuredClone((await zorro.harness.snapshot(Threads, zorro.ctx))!.threads);
  const before = await stored(next);
  assert.equal(before[first]!.deleted, true);
  const refused = async (app: App) => {
    const repeat = await call(app, "/threads", { source, requestId: "click" });
    assert.deepEqual([repeat.status, await repeat.text()], [410, "That side chat was deleted"]);
    // The id still stands for what it came with.
    assert.equal((await call(app, "/threads", { source: other, requestId: "click" })).status, 409);
    assert.deepEqual(await stored(app), before, "nothing was made or brought back");
    const shown = await list(app);
    assert.equal(shown.length, 2);
    assert.ok(!shown.some(({ id }) => id === first));
  };
  await refused(next);
  await refused(await restart(next));
});

test("only the newest request ids are kept", options, async (t) => {
  const { answer, open } = fixture(t);
  const app = await open();
  const { harness, ctx } = app.zorro;
  answer("Teal.");
  const [question] = await say(app, "main", "Which colour for the boat?");
  const source = { thread: "main", message: question!.id };
  const first = await branch(app, source, "first");
  const fill = (from: number, to: number) =>
    harness.commit(async (tx) => {
      for (let n = from; n < to; n++)
        await keepReceipt(tx, { source, title: "", requestId: `fill-${n}` }, first);
    }, ctx);
  await fill(1, KEEP_BRANCH_RECEIPTS);
  assert.equal(await branch(app, source, "first"), first);
  await fill(KEEP_BRANCH_RECEIPTS, KEEP_BRANCH_RECEIPTS + 1);
  assert.notEqual(await branch(app, source, "first"), first);
});

test(
  "pin, archive and restart keep the source, of the branch and of the chat it came from",
  options,
  async (t) => {
    const { answer, open, restart } = fixture(t);
    const app = await open();
    const origin = (await ok(app, "/threads", { title: "Boat" })).id as string;
    answer("Teal.");
    const [question] = await say(app, origin, "Which colour?");
    const source = { thread: origin, message: question!.id };
    await ok(app, "/threads/update", { id: origin, archived: true });
    const pinned = await branch(app, source, "one");
    const archived = await branch(app, source, "two");
    await ok(app, "/threads/update", { id: pinned, pinned: true });
    await ok(app, "/threads/update", { id: archived, archived: true });

    const next = await restart(app);
    const flags = async (id: string) => {
      const { pinned, archived, source } = await view(next, id);
      return { pinned, archived, source };
    };
    const shown = { ...source, title: "Boat" };
    assert.deepEqual(await flags(pinned), { pinned: true, archived: false, source: shown });
    assert.deepEqual(await flags(archived), { pinned: false, archived: true, source: shown });
    assert.equal((await view(next, origin)).archived, true, "branching does not restore the chat");
    assert.deepEqual(await branchPoint(next, archived), shown);

    await ok(next, "/threads/update", { id: origin, title: "Dinghy" });
    assert.equal((await view(next, pinned)).source!.title, "Dinghy");
  },
);

test("a source that was hidden or deleted is not given, and the branch stays", options, async (t) => {
  const { answer, open, restart } = fixture(t);
  const app = await open();
  const origin = (await ok(app, "/threads", {})).id as string;
  answer("Teal.");
  const [question, reply] = await say(app, origin, "Boat colours");
  const fromReply = await branch(app, { thread: origin, message: reply!.id }, "reply");
  const fromQuestion = await branch(app, { thread: origin, message: question!.id }, "question");
  const change = (app: App, id: string, action: string) =>
    ok(app, "/messages/context", { thread: origin, id, action });
  const lost = async (app: App, id: string) => {
    const { source, sourceUnavailable, title } = await view(app, id);
    assert.deepEqual([source, sourceUnavailable, title], [undefined, true, "Side chat"]);
    assert.equal(await branchPoint(app, id), undefined);
  };

  await change(app, question!.id, "hide");
  await lost(app, fromQuestion);
  // The name of the chat was made from the hidden message: the owner still sees it, Zorro does not.
  assert.equal((await view(app, fromReply)).source!.title, "Boat colours");
  assert.equal((await branchPoint(app, fromReply))!.title, "");
  await change(app, question!.id, "show");
  assert.equal((await view(app, fromQuestion)).source!.message, question!.id);
  assert.equal((await branchPoint(app, fromQuestion))!.title, "Boat colours");

  await change(app, question!.id, "delete");
  await lost(app, fromQuestion);
  assert.equal((await view(app, fromReply)).source!.message, reply!.id);
  await ok(app, "/threads/update", { id: origin, deleted: true });
  const next = await restart(app);
  await lost(next, fromQuestion);
  await lost(next, fromReply);
  answer("Still here.");
  assert.equal((await say(next, fromReply, "Hello")).at(-1)!.text, "Still here.");
});

test("open pages hear that a source is gone", options, async (t) => {
  const { answer, open } = fixture(t);
  const app = await open();
  answer("Teal.");
  const [question] = await say(app, "main", "Which colour for the boat?");
  const id = await branch(app, { thread: "main", message: question!.id }, "click");
  const reader = (await call(app, "/events?thread=main")).body!.getReader();
  const decoder = new TextDecoder();
  let rest = "";
  const until = async (holds: (thread: ThreadView) => unknown) => {
    for (;;) {
      const { value, done } = await reader.read();
      assert.ok(!done, "the stream ended");
      const parts = (rest + decoder.decode(value, { stream: true })).split("\n\n");
      rest = parts.pop()!;
      const events = parts.map(
        (part) => JSON.parse(part.slice("data: ".length)) as { type: string; threads?: ThreadView[] },
      );
      if (events.some(({ threads }) => threads?.some((thread) => thread.id === id && holds(thread)))) return;
    }
  };
  await until(({ source }) => source?.message === question!.id);
  await ok(app, "/messages/context", { id: question!.id, action: "delete" });
  await until(({ source, sourceUnavailable }) => !source && sourceUnavailable);
  await reader.cancel();
});

test("anything but a message the owner and Zorro can see is refused", options, async (t) => {
  const { answer, open } = fixture(t);
  const app = await open();
  const { harness, main, message, ctx, config } = app.zorro;
  const other = (await ok(app, "/threads", { title: "Other" })).id as string;
  const deleted = (await ok(app, "/threads", { title: "Deleted" })).id as string;
  answer("One.", "Two.", "Three.", "Four.");
  const [question, reply] = await say(app, "main", "First question");
  const [elsewhere] = await say(app, other, "Second question");
  const [gone] = await say(app, deleted, "Third question");
  await ok(app, "/threads/update", { id: deleted, deleted: true });
  await ok(app, "/context", { action: "reset" });
  const note = (await read(app, "main")).find(({ role }) => role === "note")!;
  // A conversation of the background, which is no chat of the owner's.
  const [provider, modelId] = config.model.split("/") as [string, string];
  const work = await app.zorro.conversation("work", { model: { provider, modelId } });
  await (await work.submit(message("Sort the files.", "owner"), ctx)).wait(ctx);
  const [entry] = (await work.entries({ order: "ascending" }, 1, undefined, ctx)).items;
  // What the page never shows, in a chat of the owner's.
  await (
    await main.submit({ type: "write", entry: { kind: "test.record", data: { text: "Inner" } } }, ctx)
  ).wait(ctx);
  const [record] = (await main.entries({ order: "descending" }, 1, undefined, ctx)).items;
  assert.equal(record!.kind, "test.record");
  await ok(app, "/messages/context", { id: question!.id, action: "delete" });
  await ok(app, "/messages/context", { id: reply!.id, action: "hide" });

  const before = await harness.snapshot(Threads, ctx);
  const refused = async (status: number, source: unknown, requestId: unknown = "click") =>
    assert.equal(
      (await call(app, "/threads", { source, requestId })).status,
      status,
      JSON.stringify([source, requestId]),
    );
  await refused(404, { thread: "main", message: question!.id });
  await refused(409, { thread: "main", message: reply!.id });
  await refused(404, { thread: "main", message: note.id });
  await refused(404, { thread: "main", message: String(record!.id) });
  await refused(404, { thread: "main", message: elsewhere!.id });
  await refused(404, { thread: "main", message: "999999" });
  await refused(404, { thread: deleted, message: gone!.id });
  await refused(404, { thread: "999999", message: elsewhere!.id });
  await refused(404, { thread: String(work.id), message: String(entry!.id) });
  await refused(404, { thread: String(main.id), message: elsewhere!.id });
  const good = { thread: other, message: elsewhere!.id };
  for (const source of [
    null,
    "main",
    [],
    {},
    { thread: "main" },
    { message: good.message },
    { ...good, message: Number(good.message) },
    { ...good, message: `0${good.message}` },
    { ...good, message: "0" },
    { ...good, message: "1".repeat(16) },
    { ...good, thread: "MAIN" },
    { ...good, thread: "__proto__" },
    { ...good, thread: `0${other}` },
  ])
    await refused(400, source);
  for (const requestId of [null, "", " ", 5, "x".repeat(257)]) await refused(400, good, requestId);
  assert.equal((await call(app, "/threads", { source: good })).status, 400);
  assert.deepEqual(await harness.snapshot(Threads, ctx), before, "nothing was made");
  // A refused request does not use up its id.
  assert.deepEqual((await view(app, await branch(app, good, "click"))).source, { ...good, title: "Other" });
});
