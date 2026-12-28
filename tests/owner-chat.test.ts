import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { Conversation, ConversationId } from "@earendil-works/pi-durable";
import chat from "../plugins/chat/index.ts";
import { deliveryChat, hasChat, ownerChat } from "../plugins/chat/owner.ts";
import { Threads } from "../plugins/chat/threads.ts";
import proactive from "../plugins/proactive/index.ts";
import specialists from "../plugins/specialists/index.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin, Zorro } from "../src/plugin.ts";

type App = Awaited<ReturnType<typeof openZorro>>;
type Reply = ReturnType<typeof fauxAssistantMessage>;

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "zorro-owner-chat-"));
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
    // Nothing starts by itself, so only the tests use up replies.
    plugins: { proactive: { settings: { afterChat: false, reviewTimes: [] } } },
  };
  const apps: App[] = [];
  t.after(async () => {
    for (const app of apps) await app.close();
    rmSync(home, { recursive: true, force: true });
  });
  /** What the model was sent, request by request. */
  const requests: string[] = [];
  return {
    requests,
    model: { provider: model.provider, modelId: model.id },
    answer: (...replies: (Reply | (() => Promise<Reply>))[]) =>
      faux.setResponses(
        replies.map((reply) => (...args: unknown[]) => {
          requests.push(JSON.stringify(args[0]));
          return typeof reply === "function" ? reply() : reply;
        }),
      ),
    open: async (plugins: Record<string, Plugin>) => {
      const app = await openZorro({ config, home, models, persona: "test", plugins });
      apps.push(app);
      return app;
    },
  };
}

const post = async (app: App, path: string, body: object) => {
  const response = await app.fetch(
    new Request(`http://localhost${path}`, { method: "POST", body: JSON.stringify(body) }),
  );
  assert.equal(response.status, 200, path);
  return response.json();
};
const create = async (app: App, title: string) =>
  Number(((await post(app, "/threads", { title })) as { id: string }).id);
const update = (app: App, id: number, change: object) =>
  post(app, "/threads/update", { id: String(id), ...change });

const stored = async ({ harness, ctx }: Zorro, id: number): Promise<Conversation> => {
  const conversation = await harness.conversation(id as ConversationId, ctx);
  assert.ok(conversation);
  return conversation;
};
const inCommit = ({ harness, main, ctx }: Zorro, id: number | undefined) =>
  harness.commit((tx) => hasChat(tx, main.id, id), ctx);
const deliverTo = async (zorro: Zorro, target: Conversation | undefined) =>
  (await zorro.harness.commit((tx) => deliveryChat(zorro, tx, target), zorro.ctx)).id;

test("the main chat and side chats are the owner's until deleted, also when archived", {
  timeout: 10_000,
}, async (t) => {
  const { open } = fixture(t);
  const app = await open({ chat });
  const { zorro } = app;
  const { main } = zorro;
  const [live, archived, gone] = [
    await create(app, "Live"),
    await create(app, "Archived"),
    await create(app, "Gone"),
  ];
  await update(app, archived, { archived: true });
  await update(app, gone, { deleted: true });

  for (const id of [main.id, live, archived]) {
    assert.equal((await ownerChat(zorro, id))?.id, id);
    assert.equal(await inCommit(zorro, id), true);
    assert.equal(await deliverTo(zorro, await stored(zorro, id)), id);
  }
  // Its conversation is still stored, but the owner no longer has it.
  assert.equal(await ownerChat(zorro, gone), undefined);
  assert.equal(await inCommit(zorro, gone), false);
  assert.equal(await deliverTo(zorro, await stored(zorro, gone)), main.id);

  for (const id of [undefined, 999_999, Number.NaN]) {
    assert.equal(await ownerChat(zorro, id), undefined);
    assert.equal(await inCommit(zorro, id), false);
  }
  assert.equal(await deliverTo(zorro, undefined), main.id);
});

test("a side chat is found with one lookup, without listing them all", { timeout: 10_000 }, async (t) => {
  const { open } = fixture(t);
  const app = await open({ chat });
  const { zorro } = app;
  await create(app, "First");
  const wanted = await create(app, "Second");
  await create(app, "Third");
  zorro.services.threads = () => assert.fail("listed every chat");
  const lookup = t.mock.method(zorro.harness, "conversation");
  assert.equal((await ownerChat(zorro, wanted))?.id, wanted);
  assert.deepEqual(
    lookup.mock.calls.map((call) => call.arguments[0]),
    [wanted],
  );
  assert.equal(await ownerChat(zorro, zorro.main.id), zorro.main);
  assert.equal(lookup.mock.callCount(), 1);
});

test("a specialist's conversation and other lasting ones are not the owner's chats", {
  timeout: 10_000,
}, async (t) => {
  const { answer, open } = fixture(t);
  const { zorro } = await open({ chat, specialists });
  const { harness, main, message, ctx } = zorro;
  answer(
    fauxAssistantMessage(fauxToolCall("delegate", { role: "analysis", task: "Compare tides" }), {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("Tides differ."),
    fauxAssistantMessage("It is in."),
  );
  const asked = await main.submit(message("Get help", "owner"), ctx);
  assert.equal((await asked.wait(ctx)).status, "done");
  const { items } = await harness.commit(
    (tx) => tx.scanConversations({ ownerConversationId: main.id }, 10),
    ctx,
  );
  assert.equal(items.length, 1);

  for (const { id } of [items[0]!, await zorro.conversation("work")]) {
    assert.equal(await ownerChat(zorro, id), undefined);
    assert.equal(await inCommit(zorro, id), false);
    assert.equal(await deliverTo(zorro, await stored(zorro, id)), main.id);
  }
});

test("without the chat plugin only the main chat is the owner's", { timeout: 10_000 }, async (t) => {
  const { open } = fixture(t);
  const before = await open({});
  const work = await before.zorro.conversation("work");
  assert.equal(await ownerChat(before.zorro, before.zorro.main.id), before.zorro.main);
  assert.equal(await ownerChat(before.zorro, work.id), undefined);
  assert.equal(await inCommit(before.zorro, before.zorro.main.id), true);
  assert.equal(await inCommit(before.zorro, undefined), false);
  assert.equal(await deliverTo(before.zorro, work), before.zorro.main.id);
  // Asking has not made up a list of side chats.
  assert.equal(await before.zorro.harness.snapshot(Threads, before.zorro.ctx), undefined);
  await before.close();

  const on = await open({ chat });
  const side = await create(on, "Side");
  await on.close();

  // The side chat is still stored, but the owner cannot open it now.
  const { zorro } = await open({});
  assert.equal(await ownerChat(zorro, side), undefined);
  assert.equal(await deliverTo(zorro, await stored(zorro, side)), zorro.main.id);
});

test("a chat deleted before the commit gets nothing, and a repeat delivers nothing more", {
  timeout: 10_000,
}, async (t) => {
  const { answer, requests, open } = fixture(t);
  const app = await open({ chat });
  const { zorro } = app;
  const { harness, main, message, ctx } = zorro;
  const [kept, gone] = [await create(app, "Kept"), await create(app, "Gone")];
  const deliver = (target: Conversation | undefined, requestId: string) =>
    harness.commit(async (tx) => {
      const chosen = await deliveryChat(zorro, tx, target);
      const submission = await chosen.admit(tx, {
        ...message(`Report for ${requestId}`, "test"),
        requestId,
        whenBusy: "followUp",
        onAbort: "keep",
      });
      return { chat: chosen.id, submission };
    }, ctx);

  const [first, second] = [await ownerChat(zorro, kept), await ownerChat(zorro, gone)];
  assert.deepEqual([first?.id, second?.id], [kept, gone]);
  await update(app, gone, { deleted: true });

  answer(fauxAssistantMessage("Seen."), fauxAssistantMessage("Seen."));
  const toKept = await deliver(first, "kept");
  await first!.waitForIdle(ctx);
  const toMain = await deliver(second, "gone");
  await main.waitForIdle(ctx);
  assert.deepEqual([toKept.chat, toMain.chat], [kept, main.id]);
  assert.deepEqual(await deliver(first, "kept"), toKept);
  assert.deepEqual(await deliver(second, "gone"), toMain);
  await Promise.all([first!.waitForIdle(ctx), main.waitForIdle(ctx)]);
  assert.equal(requests.length, 2);
  assert.match(requests[0]!, /Report for kept/);
  assert.match(requests[1]!, /Report for gone/);

  // A deletion earlier in the same commit counts too.
  const chosen = await harness.commit(async (tx) => {
    (await tx.doc(Threads)).threads[kept]!.deleted = true;
    return deliveryChat(zorro, tx, first);
  }, ctx);
  assert.equal(chosen.id, main.id);
});

test("Stop keeps a finished report that waits, and the next message brings it once", {
  timeout: 10_000,
}, async (t) => {
  const { answer, requests, open } = fixture(t);
  const app = await open({ chat });
  const { zorro } = app;
  const { harness, message, ctx } = zorro;
  const side = await ownerChat(zorro, await create(app, "Side"));
  assert.ok(side);
  const started = Promise.withResolvers<void>();
  const blocked = Promise.withResolvers<Reply>();
  answer(
    () => {
      started.resolve();
      return blocked.promise;
    },
    fauxAssistantMessage("Noted."),
    fauxAssistantMessage("Going on."),
  );
  await side.submit(message("A long job", "owner"), ctx);
  await started.promise;

  const report = {
    ...message("The report is ready", "test"),
    requestId: "report:1",
    whenBusy: "followUp",
    onAbort: "keep",
  } as const;
  const deliver = () =>
    harness.commit(async (tx) => (await deliveryChat(zorro, tx, side)).admit(tx, report), ctx);
  const id = await deliver();
  const plain = await side.submit({ ...message("Not kept", "test"), whenBusy: "followUp" }, ctx);

  const stopping = side.abort(ctx);
  for (let tries = 0; (await plain.status(ctx)).status === "queued"; tries++) {
    assert.ok(tries < 200, "Stop took too long");
    await setTimeout(10);
  }
  blocked.resolve(fauxAssistantMessage("Too late."));
  const { withdrawn } = await stopping;
  assert.deepEqual(
    withdrawn.map((item) => item.id),
    [plain.id],
  );
  assert.equal((await plain.status(ctx)).reason, "aborted");
  const kept = await harness.submission(id, ctx);
  assert.equal((await kept!.status(ctx)).status, "queued");
  // The sender may try again after a restart.
  assert.equal(await deliver(), id);

  const next = await side.submit(message("Go on", "owner"), ctx);
  assert.equal((await kept!.wait(ctx)).status, "done");
  assert.equal((await next.wait(ctx)).status, "done");
  assert.equal(await deliver(), id);
  await side.waitForIdle(ctx);
  const last = requests.at(-1)!;
  assert.equal(last.split("The report is ready").length, 2);
  assert.doesNotMatch(last, /Not kept/);
});

test("feedback tools answer in the owner's chats only", { timeout: 10_000 }, async (t) => {
  const { answer, requests, model, open } = fixture(t);
  const app = await open({ chat, proactive });
  const { zorro } = app;
  const { main, message, ctx } = zorro;
  const archived = await create(app, "Archived");
  await update(app, archived, { archived: true });
  /** What the model reads after it asked for the list. */
  const listIn = async (conversation: Conversation) => {
    requests.length = 0;
    answer(
      fauxAssistantMessage(fauxToolCall("initiative_feedback", { action: "list" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("Done."),
    );
    const submission = await conversation.submit(message("What did you send?", "owner"), ctx);
    assert.equal((await submission.wait(ctx)).status, "done");
    assert.equal(requests.length, 2);
    return requests[1]!;
  };

  for (const conversation of [main, await stored(zorro, archived)]) {
    const read = await listIn(conversation);
    assert.match(read, /\{\\"messages\\":\[\]/);
    assert.doesNotMatch(read, /Only for chats with Owner/);
  }
  const refused = await listIn(await zorro.conversation("work", { model }));
  assert.match(refused, /Only for chats with Owner/);
  assert.doesNotMatch(refused, /\{\\"messages\\":\[\]/);
});
