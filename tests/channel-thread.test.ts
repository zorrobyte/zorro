/** The side chat of a connected channel: whose it is, that the app can read it, and that only the channel writes to it. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { AgentDoc, type Conversation, type ConversationId } from "@earendil-works/pi-durable";
import { channelMatches } from "../plugins/chat/channel.ts";
import chat from "../plugins/chat/index.ts";
import { Threads, type ThreadView } from "../plugins/chat/threads.ts";
import type { Config } from "../src/config.ts";
import type { ChatItem } from "../src/history.ts";
import { openZorro } from "../src/kernel.ts";

type App = Awaited<ReturnType<typeof openZorro>>;
type Reply = ReturnType<typeof fauxAssistantMessage>;

const options = { timeout: 20_000 };
const ACCOUNT = "account-walrus";
const OWNER = "owner-heron";
const BINDING = JSON.stringify([ACCOUNT, OWNER]);
const OTHER_OWNER = JSON.stringify([ACCOUNT, "owner-crane"]);
const OTHER_ACCOUNT = JSON.stringify(["account-seal", OWNER]);

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "zorro-channel-thread-"));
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
const channelChat = (app: App, binding = BINDING) => app.zorro.services.channelChat!("telegram", binding);
const matches = ({ zorro }: App, id: number, binding = BINDING) =>
  zorro.harness.commit((tx) => channelMatches(tx, id, "telegram", binding), zorro.ctx);
const list = async (app: App) => (await ok(app, "/threads")).threads as ThreadView[];
const view = async (app: App, id: number | string) =>
  (await list(app)).find((item) => item.id === String(id));
const read = async (app: App, id: number | string) =>
  (await ok(app, `/history?thread=${id}`)).messages as ChatItem[];
const texts = async (app: App, id: number | string) => (await read(app, id)).map(({ text }) => text);
const entries = async ({ zorro }: App, conversation: Conversation) =>
  (await conversation.entries({ order: "ascending" }, 200, undefined, zorro.ctx)).items.map(({ id }) => id);
/** The owner writes in the connected app: what a channel does with a message it has checked. */
const receive = async ({ zorro }: App, conversation: Conversation, text: string, requestId: string) => {
  const { ctx } = zorro;
  const draft = { ...zorro.message(text, "owner"), whenBusy: "steer" as const, requestId };
  assert.equal((await (await conversation.submit(draft, ctx)).wait(ctx)).status, "done");
  await conversation.waitForIdle(ctx);
};

test("one account and owner have one chat, also at once and after a restart", options, async (t) => {
  const { open, restart } = fixture(t);
  const app = await open();
  const made = await Promise.all([channelChat(app), channelChat(app), channelChat(app)]);
  const { id } = made[0]!;
  assert.deepEqual(
    made.map((conversation) => conversation.id),
    [id, id, id],
  );
  assert.notEqual(id, app.zorro.main.id);
  assert.equal((await channelChat(app)).id, id);
  assert.equal((await list(app)).length, 2, "the main chat and this one");

  const others = [(await channelChat(app, OTHER_OWNER)).id, (await channelChat(app, OTHER_ACCOUNT)).id];
  assert.equal(new Set([id, ...others]).size, 3);

  // An archived chat is still the one to use, and stays where the owner put it.
  await ok(app, "/threads/update", { id: String(id), title: "Phone", archived: true });
  const next = await restart(app);
  assert.equal((await channelChat(next)).id, id);
  assert.equal(await matches(next, id), true);
  const { title, archived, channel } = (await view(next, id))!;
  assert.deepEqual({ title, archived, channel }, { title: "Phone", archived: true, channel: "telegram" });
  assert.equal((await list(next)).length, 4);
});

test("the app learns which channel it is, and nothing about the account or the owner", options, async (t) => {
  const { open } = fixture(t);
  const app = await open();
  const { id } = await channelChat(app);
  const { title, ...rest } = (await view(app, id))!;
  assert.equal(title, "Telegram");
  assert.deepEqual(rest, {
    id: String(id),
    pinned: false,
    archived: false,
    busy: false,
    unread: 0,
    channel: "telegram",
  });
  const plain = (await ok(app, "/threads", {})).id as string;
  for (const other of ["main", plain]) assert.ok(!("channel" in (await view(app, other))!));

  const state = (await app.zorro.harness.snapshot(Threads, app.zorro.ctx))!;
  const { digest } = state.threads[id]!.channel!;
  assert.match(digest, /^[0-9a-f]{64}$/);
  const stored = JSON.stringify(state);
  const shown = JSON.stringify(await list(app));
  for (const secret of [ACCOUNT, OWNER]) {
    assert.ok(!stored.includes(secret));
    assert.ok(!shown.includes(secret));
  }
  assert.ok(!shown.includes(digest));
});

test("only the chat of the same account and owner matches", options, async (t) => {
  const { open } = fixture(t);
  const app = await open();
  const { id } = await channelChat(app);
  const other = await channelChat(app, OTHER_OWNER);
  const plain = Number((await ok(app, "/threads", {})).id);
  const work = await app.zorro.conversation("work");

  assert.equal(await matches(app, id), true);
  assert.equal(await matches(app, other.id, OTHER_OWNER), true);
  for (const binding of [OTHER_OWNER, OTHER_ACCOUNT, "", OWNER])
    assert.equal(await matches(app, id, binding), false, binding);
  for (const wrong of [other.id, plain, work.id, app.zorro.main.id, 999_999, Number.NaN])
    assert.equal(await matches(app, wrong), false, String(wrong));
});

test("a deleted chat stays gone, and the next message gets a new one", options, async (t) => {
  const { answer, open, restart } = fixture(t);
  const app = await open();
  const first = await channelChat(app);
  answer("Teal.");
  await receive(app, first, "Which colour for the boat?", "telegram:1");
  await ok(app, "/threads/update", { id: String(first.id), deleted: true });
  assert.equal(await matches(app, first.id), false);
  assert.equal((await call(app, `/history?thread=${first.id}`)).status, 404);

  const made = await Promise.all([channelChat(app), channelChat(app)]);
  const { id } = made[0]!;
  assert.equal(made[1]!.id, id);
  assert.notEqual(id, first.id);
  assert.deepEqual(await read(app, id), [], "nothing of the old one");

  const next = await restart(app);
  assert.equal((await channelChat(next)).id, id);
  assert.deepEqual([await matches(next, first.id), await matches(next, id)], [false, true]);
  assert.deepEqual(
    (await list(next)).map((item) => item.id),
    ["main", String(id)],
  );

  // A deletion earlier in the same commit counts too.
  const { harness, ctx } = next.zorro;
  const after = await harness.commit(async (tx) => {
    (await tx.doc(Threads)).threads[id]!.deleted = true;
    return channelMatches(tx, id, "telegram", BINDING);
  }, ctx);
  assert.equal(after, false);
});

test("nothing the owner does in the app reaches its model", options, async (t) => {
  const { answer, requests, open } = fixture(t);
  const app = await open();
  const conversation = await channelChat(app);
  const thread = String(conversation.id);
  answer("Do these:\n- [ ] Sand the hull", "Teal.");
  await receive(app, conversation, "What is left?", "telegram:1");
  const [question, reply] = await read(app, thread);
  const before = await entries(app, conversation);

  const attempts: [path: string, body: object][] = [
    ["/send", { text: "Hello from the web" }],
    ["/send", { text: "Hello again", id: "click", replyTo: reply!.id }],
    ["/messages/react", { id: reply!.id, emoji: "👍" }],
    ["/messages/react", { id: reply!.id }],
    ["/messages/check", { id: reply!.id, index: 0, checked: true }],
    ["/context", { action: "reset", note: "Be brief" }],
    ["/context", { action: "reset" }],
    ["/context", { action: "compact", note: "Keep the colours" }],
  ];
  for (const [path, body] of attempts) {
    const response = await call(app, path, { thread, ...body });
    assert.equal(response.status, 409, `${path} ${JSON.stringify(body)}`);
    assert.match(await response.text(), /only be read here/);
  }
  assert.deepEqual(await entries(app, conversation), before, "nothing was stored");
  assert.equal(requests.length, 1, "the model was not asked");
  assert.equal((await call(app, `/send/status?thread=${thread}&id=click`)).status, 404);

  // Taking a message away is not writing one. What the owner deletes, the model no longer gets.
  await ok(app, "/messages/context", { thread, id: question!.id, action: "delete" });
  await ok(app, "/stop", { thread });
  await receive(app, conversation, "Which colour?", "telegram:2");
  assert.equal(requests.length, 2);
  assert.match(requests[1]!, /Which colour\?/);
  assert.doesNotMatch(requests[1]!, /What is left|Hello|Be brief|Keep the colours|reacted|ticked/);
  assert.deepEqual((await texts(app, thread)).slice(-2), ["Which colour?", "Teal."]);
});

test("the same requests still work in the owner's other chats", options, async (t) => {
  const { answer, open } = fixture(t);
  const app = await open();
  await channelChat(app);
  const thread = (await ok(app, "/threads", {})).id as string;
  for (const id of ["main", thread]) {
    answer("- [ ] Sand the hull");
    await ok(app, "/send", { thread: id, text: "What is left?" });
    const conversation =
      id === "main"
        ? app.zorro.main
        : (await app.zorro.harness.conversation(Number(id) as ConversationId, app.zorro.ctx))!;
    await conversation.waitForIdle(app.zorro.ctx);
    const reply = (await read(app, id)).at(-1)!;
    await ok(app, "/messages/react", { thread: id, id: reply.id, emoji: "👍" });
    await ok(app, "/messages/check", { thread: id, id: reply.id, index: 0, checked: true });
    await ok(app, "/context", { thread: id, action: "reset" });
  }
});

test(
  "the owner reads and searches it in the app, and Zorro finds it when asked there",
  options,
  async (t) => {
    const { answer, requests, open } = fixture(t);
    const app = await open();
    const conversation = await channelChat(app);
    const { id } = conversation;
    answer("Teal suits it.");
    await receive(app, conversation, "Which colour for the walnut boat?", "telegram:1");
    assert.deepEqual(await texts(app, id), ["Which colour for the walnut boat?", "Teal suits it."]);
    assert.equal((await view(app, id))!.unread, 1);
    await ok(app, "/threads/read", { id: String(id), through: (await read(app, id)).at(-1)!.id });
    assert.equal((await view(app, id))!.unread, 0);

    const { results } = await ok(app, "/search?q=walnut");
    assert.deepEqual(
      results.map((item: { thread: string; title: string }) => [item.thread, item.title]),
      [[String(id), "Telegram"]],
    );

    answer(
      fauxAssistantMessage(fauxToolCall("chat_search", { query: "walnut" }), { stopReason: "toolUse" }),
      "Found it.",
    );
    await ok(app, "/send", { text: "What did I ask on my phone?" });
    await app.zorro.main.waitForIdle(app.zorro.ctx);
    assert.match(requests.at(-1)!, /Which colour for the walnut boat\?/);
    assert.equal((await texts(app, id)).length, 2, "looking left nothing there");
  },
);

test("a side chat branched from it is the owner's own", options, async (t) => {
  const { answer, requests, open } = fixture(t);
  const app = await open();
  const conversation = await channelChat(app);
  answer("Teal suits it.", "Two coats.");
  await receive(app, conversation, "Which colour for the boat?", "telegram:1");
  const source = { thread: String(conversation.id), message: (await read(app, conversation.id)).at(-1)!.id };
  const branch = (await ok(app, "/threads", { source, requestId: "click" })).id as string;
  const made = (await view(app, branch))!;
  assert.deepEqual(made.source, { ...source, title: "Telegram" });
  assert.ok(!("channel" in made));
  assert.equal(await matches(app, Number(branch)), false);

  const before = await entries(app, conversation);
  await ok(app, "/send", { thread: branch, text: "How many coats?" });
  const { harness, ctx } = app.zorro;
  await (await harness.conversation(Number(branch) as ConversationId, ctx))!.waitForIdle(ctx);
  assert.deepEqual(await texts(app, branch), ["How many coats?", "Two coats."]);
  assert.match(requests.at(-1)!, /Teal suits it/);
  assert.deepEqual(await entries(app, conversation), before);
  assert.equal((await channelChat(app)).id, conversation.id);
});

test("a request cannot make a chat of a channel, or change which one it is", options, async (t) => {
  const { answer, open } = fixture(t);
  const app = await open();
  const real = await channelChat(app, OTHER_OWNER);
  const { harness, ctx } = app.zorro;
  const linkOf = async (id: number | string) => (await harness.snapshot(Threads, ctx))!.threads[id]!.channel;
  const link = await linkOf(real.id);
  const forged = { channel: link, provider: "telegram", binding: BINDING, digest: link!.digest };

  const made = (await ok(app, "/threads", { title: "Telegram", ...forged })).id as string;
  await ok(app, "/threads/update", { id: made, pinned: true, ...forged });
  assert.equal(await linkOf(made), undefined);
  assert.ok(!("channel" in (await view(app, made))!));
  for (const binding of [BINDING, OTHER_OWNER])
    assert.equal(await matches(app, Number(made), binding), false);
  assert.notEqual(String((await channelChat(app)).id), made);
  assert.equal((await channelChat(app, OTHER_OWNER)).id, real.id);

  // Nor does a request free one for writing.
  await ok(app, "/threads/update", { id: String(real.id), pinned: true, channel: null });
  assert.deepEqual(await linkOf(real.id), link);
  assert.equal((await call(app, "/send", { thread: String(real.id), text: "Hello" })).status, 409);

  answer("Hi.");
  await ok(app, "/send", { thread: made, text: "Hello" });
  await (await harness.conversation(Number(made) as ConversationId, ctx))!.waitForIdle(ctx);
  assert.deepEqual(await texts(app, made), ["Hello", "Hi."]);
});

test("it runs with the main chat's settings, also after those change", options, async (t) => {
  const { open } = fixture(t);
  const app = await open();
  const { harness, main, ctx } = app.zorro;
  const { id } = await channelChat(app);
  const settings = async (of: ConversationId) => structuredClone(await harness.snapshot(AgentDoc, of, ctx));
  assert.deepEqual(await settings(id), await settings(main.id));
  await main.configure({ compaction: { keepRecentTokens: 1 } }, ctx);
  assert.notDeepEqual(await settings(id), await settings(main.id));
  await channelChat(app);
  assert.deepEqual(await settings(id), await settings(main.id));
});

test("other plugins get the name Zorro may know a chat by", options, async (t) => {
  const { open } = fixture(t);
  const app = await open();
  const titleOf = app.zorro.services.chatTitleForAgent!;
  assert.equal(await titleOf(app.zorro.main), "Main chat");
  assert.equal(await titleOf(await channelChat(app)), "Telegram");
});
