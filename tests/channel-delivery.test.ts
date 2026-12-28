/** Work done elsewhere never lands in the chat of a channel, where the answer to it would be sent out. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { Conversation, ConversationId } from "@earendil-works/pi-durable";
import { createActionsPlugin } from "../plugins/actions/index.ts";
import type { ActionRecord } from "../plugins/actions/state.ts";
import type { Action } from "../plugins/actions/types.ts";
import { channelLink } from "../plugins/chat/channel.ts";
import chat from "../plugins/chat/index.ts";
import { deliveryChat, hasChat, ownerChat } from "../plugins/chat/owner.ts";
import { Threads } from "../plugins/chat/threads.ts";
import specialists from "../plugins/specialists/index.ts";
import type { Config } from "../src/config.ts";
import type { ChatItem } from "../src/history.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";

type App = Awaited<ReturnType<typeof openZorro>>;
type Reply = ReturnType<typeof fauxAssistantMessage>;

const options = { timeout: 20_000 };
const BINDING = JSON.stringify(["account-walrus", "owner-heron"]);
const OTHER = JSON.stringify(["account-seal", "owner-heron"]);

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "zorro-channel-delivery-"));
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
  /** What the model was sent, request by request, whichever chat it was for. */
  const requests: string[] = [];
  const answer = (...replies: (string | Reply | (() => Promise<Reply>))[]) =>
    faux.setResponses(
      replies.map((reply) => (...args: unknown[]) => {
        requests.push(JSON.stringify(args[0]));
        if (typeof reply === "function") return reply();
        return typeof reply === "string" ? fauxAssistantMessage(reply) : reply;
      }),
    );
  const open = async (plugins: Record<string, Plugin> = { chat }) => {
    const app = await openZorro({ config, home, models, persona: "test", plugins });
    apps.push(app);
    return app;
  };
  const restart = async (app: App, plugins?: Record<string, Plugin>) => {
    await app.close();
    return open(plugins);
  };
  return { answer, requests, open, restart };
}

const request = async (app: App, path: string, body?: object) => {
  const init = body && {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
  const response = await app.fetch(new Request(`http://localhost${path}`, init));
  const text = await response.text();
  assert.equal(response.status, 200, `${path}: ${text}`);
  return JSON.parse(text);
};
const create = async (app: App, body: object = {}) =>
  Number(((await request(app, "/threads", body)) as { id: string }).id);
const update = (app: App, id: number, change: object) =>
  request(app, "/threads/update", { id: String(id), ...change });
const channelChat = (app: App, binding = BINDING) => app.zorro.services.channelChat!("telegram", binding);
const history = async (app: App, id: number) =>
  (await request(app, `/history?thread=${id}`)).messages as ChatItem[];
const texts = async (app: App, id: number) => (await history(app, id)).map(({ text }) => text);

const stored = async ({ zorro }: App, id: number): Promise<Conversation> => {
  const conversation = await zorro.harness.conversation(id as ConversationId, zorro.ctx);
  assert.ok(conversation);
  return conversation;
};
/** Everything stored in a conversation, shown to the owner or not. */
const entries = async ({ zorro }: App, conversation: Conversation) =>
  (await conversation.entries({ order: "ascending" }, 200, undefined, zorro.ctx)).items.map(({ id }) => id);
/** How a request that was admitted to this conversation is doing; undefined when it never was. */
const statusOf = async ({ zorro }: App, id: ConversationId, requestId: string) =>
  (await zorro.harness.commit((tx) => tx.submissionByRequest(id, requestId), zorro.ctx))?.status;

const chosen = async ({ zorro }: App, target: Conversation | undefined) =>
  (await zorro.harness.commit((tx) => deliveryChat(zorro, tx, target), zorro.ctx)).id;
/** Brings a finished report the way plugins do. It steers, so it would join an answer that is being written. */
const report = ({ zorro }: App, target: Conversation | undefined, name: string) =>
  zorro.harness.commit(async (tx) => {
    const to = await deliveryChat(zorro, tx, target);
    const submission = await to.admit(tx, {
      ...zorro.message(`Report ${name} is ready`, "test"),
      requestId: `report:${name}`,
      whenBusy: "steer",
      onAbort: "keep",
    });
    return { chat: to.id, submission };
  }, zorro.ctx);

/** What a channel does with a message it has checked. */
const incoming = ({ zorro }: App, conversation: Conversation, text: string, id: number) =>
  conversation.submit(
    { ...zorro.message(text, "owner"), whenBusy: "steer", requestId: `telegram:${id}` },
    zorro.ctx,
  );
const receive = async (app: App, conversation: Conversation, text: string, id: number) => {
  const { ctx } = app.zorro;
  assert.equal((await (await incoming(app, conversation, text, id)).wait(ctx)).status, "done");
  await conversation.waitForIdle(ctx);
};

test("the chat of a channel is found as the owner's, and never chosen for a delivery", options, async (t) => {
  const { open, restart } = fixture(t);
  let app = await open();
  const plain = await create(app, { title: "Plain" });
  const channels = [(await channelChat(app)).id, (await channelChat(app, OTHER)).id];
  await update(app, channels[1]!, { archived: true });

  for (const again of [false, true]) {
    if (again) app = await restart(app);
    const { zorro } = app;
    const { main, harness, ctx } = zorro;
    for (const id of channels) {
      const found = await ownerChat(zorro, id);
      assert.equal(found?.id, id);
      assert.equal(await harness.commit((tx) => hasChat(tx, main.id, id), ctx), true);
      assert.equal(await chosen(app, found), main.id);
    }
    assert.equal(await chosen(app, await ownerChat(zorro, plain)), plain);
    assert.equal(await chosen(app, main), main.id);
    assert.equal(await chosen(app, undefined), main.id);
  }

  // A chat that belongs to a channel as of this same commit counts too.
  const { harness, main, ctx } = app.zorro;
  const target = await ownerChat(app.zorro, plain);
  const after = await harness.commit(async (tx) => {
    (await tx.doc(Threads)).threads[plain]!.channel = channelLink("telegram", BINDING);
    return (await deliveryChat(app.zorro, tx, target)).id;
  }, ctx);
  assert.equal(after, main.id);

  // Without the chat plugin the owner has the main chat only.
  const bare = await restart(app, {});
  assert.equal(await chosen(bare, await stored(bare, channels[0]!)), bare.zorro.main.id);
});

test("a side chat branched from a channel's takes deliveries", options, async (t) => {
  const { answer, open } = fixture(t);
  const app = await open();
  const channel = await channelChat(app);
  answer("Teal suits it.");
  await receive(app, channel, "Which colour for the boat?", 1);
  const message = (await history(app, channel.id)).at(-1)!.id;
  const source = { thread: String(channel.id), message };
  const branch = await create(app, { source, requestId: "click" });
  assert.equal(await chosen(app, await ownerChat(app.zorro, branch)), branch);
});

test("a report stays out of the answer a channel is waiting for", options, async (t) => {
  const { answer, requests, open, restart } = fixture(t);
  const app = await open();
  const { main, ctx } = app.zorro;
  const channel = await channelChat(app);
  const started = Promise.withResolvers<void>();
  const blocked = Promise.withResolvers<Reply>();
  answer(() => {
    started.resolve();
    return blocked.promise;
  }, "I have read the report.");
  const question = await incoming(app, channel, "What is left?", 1);
  await started.promise;

  const delivered = await report(app, await ownerChat(app.zorro, channel.id), "hull");
  assert.equal(delivered.chat, main.id);
  await main.waitForIdle(ctx);
  blocked.resolve(fauxAssistantMessage("Sand the hull."));
  assert.equal((await question.wait(ctx)).status, "done");
  await channel.waitForIdle(ctx);

  assert.deepEqual(await texts(app, channel.id), ["What is left?", "Sand the hull."]);
  assert.equal(await statusOf(app, channel.id, "report:hull"), undefined);
  assert.equal(await statusOf(app, main.id, "report:hull"), "done");
  assert.equal(requests.length, 2);
  assert.doesNotMatch(requests[0]!, /Report hull/);
  assert.match(requests[1]!, /Report hull is ready/);

  // Nor does it reach the next answer, or come a second time when it is repeated after a restart.
  const before = await entries(app, channel);
  const next = await restart(app);
  const same = await ownerChat(next.zorro, channel.id);
  assert.ok(same);
  assert.deepEqual(await report(next, same, "hull"), delivered);
  await next.zorro.main.waitForIdle(next.zorro.ctx);
  assert.equal(requests.length, 2);
  assert.deepEqual(await entries(next, same), before);
  answer("Two coats.");
  await receive(next, same, "How many coats?", 2);
  assert.equal(requests.length, 3);
  assert.match(requests[2]!, /How many coats\?/);
  assert.doesNotMatch(requests[2]!, /Report hull/);
});

test("a report for a deleted channel chat does not go to the one after it", options, async (t) => {
  const { answer, requests, open, restart } = fixture(t);
  const app = await open();
  const { main, ctx } = app.zorro;
  const first = await channelChat(app);
  const found = await ownerChat(app.zorro, first.id);
  assert.equal(found?.id, first.id);
  await update(app, first.id, { deleted: true });
  const second = await channelChat(app);
  assert.notEqual(second.id, first.id);
  assert.equal(await ownerChat(app.zorro, first.id), undefined);

  answer("Seen.");
  assert.equal((await report(app, found, "sails")).chat, main.id);
  await main.waitForIdle(ctx);
  assert.equal(requests.length, 1);
  for (const { id } of [first, second]) assert.equal(await statusOf(app, id, "report:sails"), undefined);
  assert.deepEqual(await texts(app, second.id), []);

  const next = await restart(app);
  assert.equal(await chosen(next, await stored(next, first.id)), next.zorro.main.id);
  assert.equal(await chosen(next, await ownerChat(next.zorro, second.id)), next.zorro.main.id);
});

test("the outcome of an action asked for in a channel is told in the main chat", options, async (t) => {
  const { answer, requests, open, restart } = fixture(t);
  const effects: Action[] = [];
  const actions = createActionsPlugin({
    available: () => true,
    execute: async (action) => {
      effects.push(action);
      return { status: "succeeded", result: "Simulated action." };
    },
  });
  const plugins = { chat, actions };
  const before = await open(plugins);
  const rule = { kind: "browser_open", connector: "local", attended: "ask", unattended: "ask" };
  await request(before, "/actions/rule", rule);
  const { id: channelId } = await channelChat(before);
  const visit = fauxToolCall("browser_open", { url: "https://example.com/tides", why: "They asked." });
  answer(fauxAssistantMessage(visit, { stopReason: "toolUse" }), "It waits for you in the app.");
  await receive(before, await stored(before, channelId), "Open the tide table", 1);

  // The owner decides later, in the app, and Zorro was restarted in between.
  const app = await restart(before, plugins);
  const channel = await stored(app, channelId);
  const written = await entries(app, channel);
  const only = async () => {
    const found = (await request(app, "/actions")).actions as ActionRecord[];
    assert.equal(found.length, 1);
    return found[0]!;
  };
  const { id, status, origin } = await only();
  assert.deepEqual([status, origin?.conversation, effects.length], ["pending", channelId, 0]);
  answer("The tide table is open.");
  await request(app, "/actions/decide", { id, decision: "approve" });
  for (let tries = 0; (await only()).status !== "succeeded"; tries++) {
    assert.ok(tries < 300, `it did not run: ${JSON.stringify(await only())}`);
    await delay(10);
  }
  const { main, ctx } = app.zorro;
  await Promise.all([main.waitForIdle(ctx), channel.waitForIdle(ctx)]);
  assert.equal(effects.length, 1);
  assert.equal(await statusOf(app, main.id, `action:${id}`), "done");
  assert.equal(await statusOf(app, channelId, `action:${id}`), undefined);
  assert.deepEqual(await entries(app, channel), written);
  assert.equal(requests.length, 3);
  assert.match(requests[2]!, /The owner approved an action and it ran/);
});

test("a message from a channel starts no specialist", options, async (t) => {
  const { answer, requests, open } = fixture(t);
  const app = await open({ chat, specialists });
  const channel = await channelChat(app);
  const delegate = fauxToolCall("delegate", { role: "analysis", task: "Compare the tides" });
  answer(fauxAssistantMessage(delegate, { stopReason: "toolUse" }), "I will do it myself.");
  await receive(app, channel, "Compare the tides", 1);
  assert.equal(requests.length, 2);
  assert.match(requests[1]!, /Only the main chat, and a side chat/);
  assert.deepEqual((await request(app, "/specialists")).items, []);
});
