/** The side chat of the Telegram channel: what it belongs to, and that nothing else is ever sent from it. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import channels from "../plugins/channels/index.ts";
import { Channels } from "../plugins/channels/state.ts";
import chat from "../plugins/chat/index.ts";
import { loadConfig } from "../src/config.ts";
import { history } from "../src/history.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";

type App = Awaited<ReturnType<typeof openZorro>>;

const OWNER = "4242";
const TIMEOUT = { timeout: 20_000 };

/** Composio with one Telegram bot, on an account that a test can change. A call pinned to another one is refused. */
function fakeTelegram() {
  const sent: { chat_id: unknown; text: unknown; account: string | undefined }[] = [];
  const world = {
    account: "ca_one" as string | undefined,
    updates: [] as object[],
    polls: 0,
    /** Telegram answers that it does not take the message. */
    refuseSends: false,
    attempts: 0,
    /** Runs once the updates were read, before the channel gets them. */
    fetched: () => {},
  };
  const service = {
    connected: async (_toolkit: string) => world.account !== undefined,
    accountOf: async (_toolkit: string) => world.account,
    execute: async (slug: string, args: Record<string, unknown>, account?: string): Promise<unknown> => {
      assert.ok(account, "every Telegram call names its account");
      if (account !== world.account) throw new Error("Signed in to another account");
      if (slug === "TELEGRAM_GET_UPDATES") {
        const result = world.updates;
        world.polls++;
        world.fetched();
        return { successful: true, data: { ok: true, result } };
      }
      assert.equal(slug, "TELEGRAM_SEND_MESSAGE");
      world.attempts++;
      if (world.refuseSends)
        return { successful: false, data: { ok: false, error_code: 429, description: "Too Many Requests" } };
      sent.push({ chat_id: args.chat_id, text: args.text, account });
      return { successful: true, data: { ok: true, result: { message_id: 1 } } };
    },
  };
  const plugin: Plugin = (zorro) => {
    zorro.services.composio = service;
    return {};
  };
  return { plugin, sent, service, texts: () => sent.map(({ text }) => text), world };
}

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "zorro-telegram-side-"));
  const apps: App[] = [];
  const telegram = fakeTelegram();
  t.after(async () => {
    for (const app of apps) await app.close();
    rmSync(home, { recursive: true, force: true });
  });
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  return {
    faux,
    telegram,
    async open(
      plugins: Record<string, Plugin> = { chat, channels, composio: telegram.plugin },
      telegramSeconds = 0.02,
    ) {
      const app = await openZorro({
        home,
        models,
        persona: "test",
        plugins,
        config: {
          ...loadConfig(home).config,
          model: `${model.provider}/${model.id}`,
          plugins: { channels: { telegramSeconds } },
        },
      });
      apps.push(app);
      return app;
    },
  };
}

const post = (app: App, path: string, body: unknown) =>
  app.fetch(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );

async function turn(app: App, enabled: boolean, owner?: string) {
  const response = await post(app, "/api/channels", {
    channel: "telegram",
    enabled,
    ...(owner ? { owner } : {}),
  });
  assert.equal(response.status, 200, await response.clone().text());
}

const state = async (app: App) => (await app.zorro.harness.snapshot(Channels, app.zorro.ctx))!;
const lastError = async (app: App) => (await state(app)).channels.telegram.lastError ?? "";

const sideChats = async (app: App) =>
  (await app.zorro.services.threads!()).filter(({ id }) => id !== app.zorro.main.id);
const texts = async (app: App, conversation = app.zorro.main) =>
  (await history(conversation, app.zorro.ctx, 20)).map(({ text }) => text);

async function until(condition: () => boolean | Promise<boolean>) {
  for (let attempt = 0; attempt < 600; attempt++) {
    if (await condition()) return;
    await sleep(10);
  }
  assert.fail("Timed out waiting");
}
/** Long enough for several more checks. */
const several = () => sleep(200);

const update = (id: number, text: string, from = OWNER) => ({
  update_id: id,
  message: {
    message_id: id,
    date: Math.floor(Date.now() / 1000),
    from: { id: Number(from) },
    chat: { id: Number(from), type: "private" },
    text,
  },
});

/** An answer that a test holds back, and whether the model was asked for it. */
function held(text: string) {
  const asked = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  return {
    asked: asked.promise,
    release: () => gate.resolve(),
    step: async () => {
      asked.resolve();
      await gate.promise;
      return fauxAssistantMessage(text);
    },
  };
}

test("Telegram needs the chat plugin and an account that can be told apart", TIMEOUT, async (t) => {
  const { open, telegram } = fixture(t);
  const refused = async (app: App, reason: RegExp) => {
    const response = await post(app, "/api/channels", { channel: "telegram", enabled: true, owner: OWNER });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, reason);
  };
  let app = await open({ channels, composio: telegram.plugin });
  await refused(app, /chat plugin/);
  await app.close();

  const { accountOf: _, ...anonymous } = telegram.service;
  const unable: Plugin = (zorro) => {
    zorro.services.composio = anonymous as typeof telegram.service;
    return {};
  };
  app = await open({ chat, channels, composio: unable });
  await refused(app, /cannot tell which Telegram account/);
  await app.close();

  app = await open();
  for (const account of [undefined, ""]) {
    telegram.world.account = account;
    await refused(app, /Connect Telegram in Composio/);
  }
  assert.equal(telegram.world.polls, 0);
  assert.equal((await sideChats(app)).length, 0);
});

test("each pair of account and owner has a side chat of its own", TIMEOUT, async (t) => {
  const { faux, open, telegram } = fixture(t);
  const { world } = telegram;
  faux.setResponses(["One", "Two", "Three", "Four"].map((text) => fauxAssistantMessage(text)));
  const app = await open();
  await turn(app, true, OWNER);
  world.updates = [update(50, "To the first bot")];
  await until(() => telegram.sent.length === 1);
  const [first] = await sideChats(app);

  world.account = "ca_two";
  world.updates = [update(1, "Not switched on for this bot")];
  await until(async () => /account in Composio changed/.test(await lastError(app)));
  await several();
  assert.equal(telegram.sent.length, 1);
  assert.equal(faux.state.callCount, 1, "nothing of the other bot is taken in");

  // The other bot numbers its updates from the start.
  world.updates = [];
  await turn(app, true);
  world.updates = [update(2, "To the second bot")];
  await until(() => telegram.sent.length === 2);
  assert.equal((await sideChats(app)).length, 2);
  assert.deepEqual(await texts(app, first), ["To the first bot", "One"], "still readable, and unchanged");

  world.updates = [];
  world.account = "ca_one";
  await turn(app, true);
  world.updates = [update(51, "Back again")];
  await until(() => telegram.sent.length === 3);
  assert.deepEqual(await texts(app, first), ["To the first bot", "One", "Back again", "Three"]);
  assert.equal((await sideChats(app)).length, 2);

  world.updates = [];
  await turn(app, true, "777");
  world.updates = [update(52, "Someone else now", "777")];
  await until(() => telegram.sent.length === 4);
  await several();
  assert.equal((await sideChats(app)).length, 3);
  assert.deepEqual(telegram.sent, [
    { chat_id: OWNER, text: "One", account: "ca_one" },
    { chat_id: OWNER, text: "Two", account: "ca_two" },
    { chat_id: OWNER, text: "Three", account: "ca_one" },
    { chat_id: "777", text: "Four", account: "ca_one" },
  ]);
  assert.deepEqual(await texts(app), []);

  const threads = await (await app.fetch(new Request("http://localhost/threads"))).text();
  assert.doesNotMatch(threads, /ca_one|ca_two|"4242/, "the list names no account and no owner");
});

test("an account that changes or goes away drops what waited to be sent", TIMEOUT, async (t) => {
  const { faux, open, telegram } = fixture(t);
  const { world } = telegram;
  const app = await open();
  await turn(app, true, OWNER);
  let id = 0;
  for (const account of ["ca_two", undefined]) {
    const answer = held(`Too late ${id}`);
    faux.setResponses([answer.step]);
    world.updates = [update(++id, `Question ${id}`)];
    await answer.asked;
    world.account = account;
    await until(async () => (await state(app)).telegram.replies.length === 0);
    answer.release();
    await app.zorro.harness.waitForIdle(app.zorro.ctx);
    world.account = "ca_one";
    await until(async () => (await lastError(app)) === "");
    await several();
  }
  assert.deepEqual(telegram.sent, []);
  const [side, ...others] = await sideChats(app);
  assert.equal(others.length, 0);
  assert.deepEqual(await texts(app, side), ["Question 1", "Too late 0", "Question 2", "Too late 1"]);

  faux.setResponses([fauxAssistantMessage("In time")]);
  world.updates = [update(++id, "And now?")];
  await until(() => telegram.sent.length > 0);
  await several();
  assert.deepEqual(telegram.texts(), ["In time"]);
});

test("messages fetched while the account changed are not taken in", TIMEOUT, async (t) => {
  const { faux, open, telegram } = fixture(t);
  const { world } = telegram;
  const app = await open();
  await turn(app, true, OWNER);
  world.fetched = () => {
    if (world.updates.length) world.account = "ca_two";
  };
  world.updates = [update(1, "Whose bot is this?")];
  await until(async () => /account in Composio changed/.test(await lastError(app)));
  await several();
  assert.equal(faux.state.callCount, 0);
  assert.equal((await sideChats(app)).length, 0);
  assert.equal((await state(app)).telegram.offset, undefined);
});

test("a deleted side chat sends nothing, and the next message starts a new one", TIMEOUT, async (t) => {
  const { faux, open, telegram } = fixture(t);
  const { world } = telegram;
  const answer = held("Too late");
  faux.setResponses([answer.step]);
  const app = await open();
  await turn(app, true, OWNER);
  world.updates = [update(1, "First")];
  await answer.asked;
  const [first] = await sideChats(app);
  const deleted = await post(app, "/threads/update", { id: String(first!.id), deleted: true });
  assert.equal(deleted.status, 200);
  answer.release();
  await until(async () => (await state(app)).telegram.replies.length === 0);
  await several();
  assert.deepEqual(telegram.sent, []);
  assert.equal((await sideChats(app)).length, 0, "not replaced before there is a message");

  faux.setResponses([fauxAssistantMessage("A fresh start")]);
  world.updates = [update(1, "First"), update(2, "Second")];
  await until(() => telegram.sent.length > 0);
  await several();
  assert.deepEqual(telegram.texts(), ["A fresh start"]);
  const [second, ...others] = await sideChats(app);
  assert.equal(others.length, 0);
  assert.notEqual(second!.id, first!.id);
  assert.deepEqual(await texts(app, second), ["Second", "A fresh start"]);
});

test("nothing written in the app reaches Telegram", TIMEOUT, async (t) => {
  const { faux, open, telegram } = fixture(t);
  faux.setResponses(["To Telegram", "To the app"].map((text) => fauxAssistantMessage(text)));
  const app = await open();
  await turn(app, true, OWNER);
  telegram.world.updates = [update(1, "From Telegram")];
  await until(() => telegram.sent.length === 1);
  const [side] = await sideChats(app);

  assert.equal((await post(app, "/send", { thread: String(side!.id), text: "From the app" })).status, 409);
  assert.equal((await post(app, "/send", { text: "In the main chat" })).status, 200);
  await until(async () => (await texts(app)).length === 2);
  await several();
  assert.deepEqual(await texts(app), ["In the main chat", "To the app"]);
  assert.deepEqual(await texts(app, side), ["From Telegram", "To Telegram"]);
  assert.deepEqual(telegram.texts(), ["To Telegram"]);
});

test("a refused answer goes out once after a restart, from the same side chat", TIMEOUT, async (t) => {
  const { faux, open, telegram } = fixture(t);
  const { world } = telegram;
  faux.setResponses([fauxAssistantMessage("Better late")]);
  // Slow enough that the tries are not used up before the restart.
  let app = await open(undefined, 0.5);
  await turn(app, true, OWNER);
  world.refuseSends = true;
  world.updates = [update(1, "Are you there?")];
  await until(async () => (await lastError(app)) !== "");
  assert.ok(world.attempts > 0);
  assert.deepEqual((await state(app)).telegram.uncertain ?? [], [], "a refusal leaves no doubt");
  const [side] = await sideChats(app);
  await app.close();

  world.refuseSends = false;
  app = await open();
  await until(() => telegram.sent.length > 0);
  await several();
  assert.deepEqual(telegram.sent, [{ chat_id: OWNER, text: "Better late", account: "ca_one" }]);
  assert.equal(faux.state.callCount, 1);
  // The first handle closed with its app, so the chat is read through the reopened one.
  const reopened = await sideChats(app);
  assert.deepEqual(
    reopened.map(({ id }) => id),
    [side!.id],
  );
  assert.deepEqual(await texts(app, reopened[0]), ["Are you there?", "Better late"]);
});

test("a channel from before side chats is bound once and sends no old answer", TIMEOUT, async (t) => {
  const { faux, open, telegram } = fixture(t);
  const { world } = telegram;
  faux.setResponses(["For the main chat", "For Telegram"].map((text) => fauxAssistantMessage(text)));
  let app = await open();
  await turn(app, true, OWNER);
  const { ctx, main, message } = app.zorro;
  const old = await main.submit(message("Written before the upgrade", "owner"), ctx);
  await old.wait(ctx);
  await turn(app, false);
  await app.zorro.harness.commit(async (tx) => {
    // As the earlier version left it: on, without an account, and with an answer to send from the main chat.
    const { channels: stored, telegram: kept } = await tx.doc(Channels);
    delete kept.account;
    kept.offset = 8;
    kept.receivedAt = Date.now();
    kept.replies = [{ id: old.id, part: 0, attempts: 0 }];
    stored.telegram.enabled = true;
    delete stored.telegram.taskId;
  }, ctx);
  await app.close();

  world.updates = [update(7, "Written before the upgrade"), update(8, "Written after it")];
  app = await open();
  await until(() => telegram.sent.length > 0);
  await several();
  assert.deepEqual(telegram.texts(), ["For Telegram"]);
  const { account, replies } = (await state(app)).telegram;
  assert.deepEqual({ account, replies }, { account: "ca_one", replies: [] });
  const [side, ...others] = await sideChats(app);
  assert.equal(others.length, 0);
  assert.deepEqual(await texts(app, side), ["Written after it", "For Telegram"]);
  assert.deepEqual(await texts(app), ["Written before the upgrade", "For the main chat"]);
});
