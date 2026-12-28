/** What stays hidden, shown or deleted: the real chat and proactive plugins in a temporary home, with a fake model. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { Conversation, ConversationId } from "@earendil-works/pi-durable";
import chat from "../plugins/chat/index.ts";
import { Marks, type MarksView } from "../plugins/chat/threads.ts";
import proactive from "../plugins/proactive/index.ts";
import type { Config } from "../src/config.ts";
import { type ChatMessage, CONTEXT_CHANGE, type ContextChange, history } from "../src/history.ts";
import { openZorro } from "../src/kernel.ts";

type App = Awaited<ReturnType<typeof openZorro>>;
type Reply = ReturnType<typeof fauxAssistantMessage>;
type Args = Parameters<typeof fauxToolCall>[1];
type Page = { messages: ChatMessage[]; marks: MarksView };
type Told = { text: string; isError: boolean };

const texts = (messages: readonly ChatMessage[]) => messages.map(({ text }) => text);
const sorted = (ids: readonly string[]) => ids.toSorted((a, b) => Number(a) - Number(b));

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "zorro-visibility-"));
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
    plugins: {
      proactive: {
        pollMilliseconds: 25,
        // Only the events of a test start a review.
        settings: { afterChat: false, reviewTimes: [], quietStart: "00:00", quietEnd: "00:00" },
      },
    },
  };
  const apps: App[] = [];
  t.after(async () => {
    for (const app of apps) await app.close();
    rmSync(home, { recursive: true, force: true });
  });
  /** What the model was sent, request by request. */
  const requests: string[] = [];
  const answer = (...replies: (string | Reply)[]) =>
    faux.setResponses(
      replies.map((reply) => (...args: unknown[]) => {
        requests.push(JSON.stringify(args[0]));
        return typeof reply === "string" ? fauxAssistantMessage(reply) : reply;
      }),
    );
  const open = async () => {
    const app = await openZorro({ config, home, models, persona: "test", plugins: { chat, proactive } });
    apps.push(app);
    return app;
  };
  const ok = async (app: App, path: string, body?: object) => {
    const init = body && { method: "POST", body: JSON.stringify(body) };
    const response = await app.fetch(new Request(`http://localhost${path}`, init));
    const text = await response.text();
    assert.equal(response.status, 200, `${path}: ${text}`);
    return JSON.parse(text);
  };
  const conversation = async ({ zorro }: App, id: string): Promise<Conversation> =>
    id === "main" ? zorro.main : (await zorro.harness.conversation(Number(id) as ConversationId, zorro.ctx))!;
  /** What the owner sees. */
  const page = (app: App, thread = "main"): Promise<Page> => ok(app, `/history?thread=${thread}&limit=200`);
  /** What Zorro takes from the history without asking the chat plugin. */
  const seen = async (app: App, thread = "main") =>
    texts(await history(await conversation(app, thread), app.zorro.ctx, 50));
  const send = async (app: App, thread: string, text: string) => {
    await ok(app, "/send", { text, thread });
    await (await conversation(app, thread)).waitForIdle(app.zorro.ctx);
  };
  const entries = async (app: App, thread: string) => {
    const { items } = await (await conversation(app, thread)).entries({}, 500, undefined, app.zorro.ctx);
    return items.toSorted((a, b) => a.id - b.id);
  };
  const told = async (app: App, thread: string): Promise<Told[]> =>
    (await entries(app, thread)).flatMap((entry) => {
      const message = entry.model?.[0];
      if (message?.role !== "toolResult") return [];
      const text = message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
      return [{ text, isError: message.isError }];
    });
  return {
    requests,
    answer,
    open,
    ok,
    page,
    seen,
    send,
    conversation,
    /** The owner says one thing and Zorro another. Returns the ids of both. */
    async turn(app: App, thread: string, said: string, reply: string) {
      answer(reply);
      await send(app, thread, said);
      const [mine, yours] = (await page(app, thread)).messages.slice(-2);
      assert.deepEqual(texts([mine!, yours!]), [said, reply]);
      return { mine: mine!.id, yours: yours!.id };
    },
    change: (app: App, thread: string, id: string, action: ContextChange["action"], turn = false) =>
      ok(app, "/messages/context", { thread, id, action, turn }),
    changes: async (app: App, thread = "main") =>
      (await entries(app, thread))
        .filter(({ kind }) => kind === CONTEXT_CHANGE)
        .map(({ data }) => data as ContextChange),
    /** What a private review was sent, with the recent chat in it. */
    async review(app: App, id: string): Promise<string> {
      const asked = Promise.withResolvers<string>();
      faux.setResponses([
        (...args: unknown[]) => {
          asked.resolve(JSON.stringify(args[0]));
          return fauxAssistantMessage("nothing");
        },
      ]);
      const event = {
        id: `test:${id}`,
        title: `Look ${id}`,
        detail: "Something changed.",
        source: "calendar",
      };
      assert.deepEqual(await ok(app, "/api/initiative/events", event), { queued: true });
      const request = await asked.promise;
      // A review cut off by a restart would run again, and take the answer meant for the next request.
      await (await app.zorro.conversation("proactive")).waitForIdle(app.zorro.ctx);
      assert.match(request, /Private review for Robin/);
      return request;
    },
    /** The owner asks in one chat, and the model calls the tool there. */
    async use(app: App, thread: string, name: string, args: Args): Promise<Told> {
      const before = (await told(app, thread)).length;
      answer(fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" }), "Looked.");
      await send(app, thread, "Please look");
      const results = (await told(app, thread)).slice(before);
      assert.equal(results.length, 1);
      return results[0]!;
    },
    /** An entry stored as it is, such as one from an earlier version. */
    async store(app: App, thread: string, kind: string, data: ContextChange | { text: string; at: number }) {
      const { ctx } = app.zorro;
      const target = await conversation(app, thread);
      await (await target.submit({ type: "write", entry: { kind, data } }, ctx)).wait(ctx);
    },
  };
}

test("a reply deleted from a hidden turn stays out of reviews and requests once the turn is shown", {
  timeout: 30_000,
}, async (t) => {
  const f = fixture(t);
  let app = await f.open();
  const { mine, yours } = await f.turn(app, "main", "The colour is teal", "A walnut reply.");
  assert.match(await f.review(app, "before"), /teal[\s\S]*walnut/);

  await f.change(app, "main", mine, "hide", true);
  assert.deepEqual(await f.seen(app), []);
  assert.deepEqual(texts((await f.page(app)).messages), ["The colour is teal", "A walnut reply."]);
  assert.doesNotMatch(await f.review(app, "hidden"), /teal|walnut/);

  await f.change(app, "main", yours, "delete");
  await f.change(app, "main", mine, "show");
  assert.deepEqual((await f.changes(app)).at(-1), { action: "show", targets: [Number(mine)] });

  const check = async (id: string) => {
    const { messages, marks } = await f.page(app);
    assert.deepEqual(texts(messages), ["The colour is teal"]);
    assert.deepEqual([marks.deleted, marks.hidden], [[yours], []]);
    assert.deepEqual(await f.seen(app), ["The colour is teal"]);
    const review = await f.review(app, id);
    assert.match(review, /teal/);
    assert.doesNotMatch(review, /walnut/);
  };
  await check("shown");
  await app.close();
  app = await f.open();
  await check("reopened");

  f.answer("Noted.");
  await f.send(app, "main", "Go on");
  assert.match(f.requests.at(-1)!, /teal/);
  assert.doesNotMatch(f.requests.at(-1)!, /walnut/);
});

test("lookups follow the same marks, also in an archived chat", { timeout: 30_000 }, async (t) => {
  const f = fixture(t);
  const app = await f.open();
  const side = (await f.ok(app, "/threads", { title: "Cellar" })).id as string;
  const { mine, yours } = await f.turn(app, side, "The colour is teal", "A walnut reply.");
  const read = (around: string) => f.use(app, "main", "chat_read", { chat: side, around });
  const search = async (query: string) => {
    const { text, isError } = await f.use(app, "main", "chat_search", { chat: side, query });
    assert.equal(isError, false, text);
    return (JSON.parse(text.slice(text.indexOf("{"))).results as { id: string }[]).map(({ id }) => id);
  };
  const refused = async (id: string) => {
    const { text, isError } = await read(id);
    assert.equal(isError, true, text);
    assert.match(text, /No such message/);
  };
  const ownerFinds = async (query: string) =>
    ((await f.ok(app, `/search?q=${query}&thread=${side}`)).results as { id: string }[]).map(({ id }) => id);

  await f.change(app, side, mine, "hide", true);
  await f.ok(app, "/threads/update", { id: side, archived: true });
  for (const id of [mine, yours]) await refused(id);
  assert.deepEqual(await search("teal"), []);
  // Hiding is about Zorro only: the owner still has both.
  assert.deepEqual([await ownerFinds("teal"), await ownerFinds("walnut")], [[mine], [yours]]);

  await f.change(app, side, yours, "delete");
  await f.change(app, side, mine, "show");
  await refused(yours);
  assert.deepEqual([await search("teal"), await search("walnut")], [[mine], []]);
  assert.deepEqual([await ownerFinds("teal"), await ownerFinds("walnut")], [[mine], []]);
  const { text, isError } = await read(mine);
  assert.equal(isError, false, text);
  assert.match(text, /The colour is teal/);
  assert.doesNotMatch(text, /walnut/);
  assert.deepEqual(await f.seen(app, side), ["The colour is teal"]);
  const { threads } = (await f.ok(app, "/threads")) as { threads: { id: string; archived: boolean }[] };
  assert.equal(threads.find(({ id }) => id === side)?.archived, true);
});

test("hiding again keeps the whole turn together, however often", { timeout: 30_000 }, async (t) => {
  const f = fixture(t);
  let app = await f.open();
  const { mine, yours } = await f.turn(app, "main", "The colour is teal", "A walnut reply.");
  const both = ["The colour is teal", "A walnut reply."];
  const hidden = async () => sorted((await f.page(app)).marks.hidden);

  for (const shownBy of [mine, yours]) {
    await f.change(app, "main", mine, "hide", true);
    await f.change(app, "main", mine, "hide");
    assert.deepEqual(await hidden(), [mine, yours]);
    assert.deepEqual(await f.seen(app), []);
    assert.deepEqual(texts((await f.page(app)).messages), both);
    await app.close();
    app = await f.open();
    assert.deepEqual(await hidden(), [mine, yours]);
    await f.change(app, "main", shownBy, "show");
    assert.deepEqual(await hidden(), []);
    assert.deepEqual(await f.seen(app), both);
  }

  // Showing what is not hidden changes nothing.
  const { length } = await f.changes(app);
  await f.change(app, "main", mine, "show");
  assert.equal((await f.changes(app)).length, length);

  // A reply that was also hidden by itself needs to be shown by itself, in the marks and in the history alike.
  await f.change(app, "main", mine, "hide", true);
  await f.change(app, "main", yours, "hide");
  await f.change(app, "main", mine, "show");
  assert.deepEqual(await hidden(), [yours]);
  assert.deepEqual(await f.seen(app), ["The colour is teal"]);
  await f.change(app, "main", yours, "show");
  assert.deepEqual(await hidden(), []);
  assert.deepEqual(await f.seen(app), both);

  f.answer("Noted.");
  await f.send(app, "main", "Go on");
  assert.match(f.requests.at(-1)!, /teal[\s\S]*walnut/);
});

test("a reply stays hidden when the message it was hidden with is deleted", {
  timeout: 30_000,
}, async (t) => {
  const f = fixture(t);
  let app = await f.open();
  const { mine, yours } = await f.turn(app, "main", "The colour is teal", "A walnut reply.");
  await f.change(app, "main", mine, "hide", true);
  await f.change(app, "main", mine, "delete");
  await app.close();
  app = await f.open();

  const { messages, marks } = await f.page(app);
  assert.deepEqual(texts(messages), ["A walnut reply."]);
  assert.deepEqual([marks.deleted, marks.hidden], [[mine], [yours]]);
  assert.deepEqual(await f.seen(app), []);

  await f.change(app, "main", yours, "show");
  assert.deepEqual((await f.changes(app)).at(-1), { action: "show", targets: [Number(yours)] });
  assert.deepEqual((await f.page(app)).marks.hidden, []);
  assert.deepEqual(await f.seen(app), ["A walnut reply."]);

  await f.change(app, "main", yours, "delete");
  assert.deepEqual(await f.seen(app), []);
  assert.deepEqual((await f.page(app)).messages, []);
});

test("records and marks from before keep a deleted message deleted", { timeout: 30_000 }, async (t) => {
  const f = fixture(t);
  let app = await f.open();
  for (const text of ["Teal", "Walnut", "Plum"]) await f.store(app, "main", "zorro.nudge", { text, at: 1 });
  const ids = (await f.page(app)).messages.map(({ id }) => Number(id));
  const [teal, walnut, plum] = ids as [number, number, number];
  // As an earlier version left them: the deleted message is still in its group, and in the record of showing it.
  for (const change of [
    { action: "hide", targets: ids },
    { action: "delete", targets: [walnut] },
    { action: "show", targets: ids },
  ] satisfies ContextChange[])
    await f.store(app, "main", CONTEXT_CHANGE, change);
  assert.deepEqual(await f.seen(app), ["Teal", "Plum"]);

  await f.store(app, "main", CONTEXT_CHANGE, { action: "hide", targets: ids });
  const { zorro } = app;
  await zorro.harness.commit(async (tx) => {
    const marks = await tx.doc(Marks, zorro.main.id);
    marks.deleted[walnut] = true;
    marks.hidden[teal] = [teal, walnut, plum];
  }, zorro.ctx);
  await app.close();
  app = await f.open();
  assert.deepEqual(await f.seen(app), []);
  assert.deepEqual(texts((await f.page(app)).messages), ["Teal", "Plum"]);

  await f.change(app, "main", String(plum), "show");
  assert.deepEqual((await f.changes(app)).at(-1), { action: "show", targets: [teal, plum] });
  assert.deepEqual(await f.seen(app), ["Teal", "Plum"]);
  const { marks } = await f.page(app);
  assert.deepEqual([marks.deleted, marks.hidden], [[String(walnut)], []]);
});
