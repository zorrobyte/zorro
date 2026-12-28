/** Calls of other plugins that are tied to one account: the real Composio plugin and channel, with a fake provider. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import channels from "../plugins/channels/index.ts";
import { Channels } from "../plugins/channels/state.ts";
import chat from "../plugins/chat/index.ts";
import type { AppTool, ConnectionsAdapter, Outcome } from "../plugins/connections/composio.ts";
import { createConnectionsPlugin } from "../plugins/connections/index.ts";
import { loadConfig } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";

process.env.COMPOSIO_API_KEY = "fixture-composio-key";
const OWNER = "4242";
const HOUR = 3_600;
const TIMEOUT = { timeout: 20_000 };
const SEND = "TELEGRAM_SEND_MESSAGE";
const POLL = "TELEGRAM_GET_UPDATES";
const MAIL = "GMAIL_FETCH_EMAILS";
const MAIL_SEND = "GMAIL_SEND_EMAIL";
const message = { chat_id: OWNER, text: "Hello" };

const tool = (slug: string, toolkit: string, ...tags: string[]): AppTool => ({
  slug,
  toolkit,
  name: slug,
  description: `Does ${slug}.`,
  tags,
  version: "20261201_00",
  input: { type: "object", properties: {} },
});
const tools = [
  tool(SEND, "telegram", "openWorldHint"),
  tool(POLL, "telegram"),
  tool(MAIL, "gmail", "readOnlyHint"),
  tool(MAIL_SEND, "gmail", "openWorldHint"),
];

type Call = { slug: string; args: Record<string, unknown>; account: string | undefined };

/** Composio with one account per app at a time. Like the real one, it runs nothing on an account that has gone. */
function fakeProvider() {
  const calls: Call[] = [];
  const world = {
    /** Empty for apps without sign-in, undefined while nothing is connected. */
    account: "ca_one" as string | undefined,
    updates: [] as object[],
    outcome: undefined as Outcome | undefined,
    /** Each runs once: as the sending tool is looked up, and right after the account was read. */
    beforeAccount: undefined as (() => unknown) | undefined,
    afterAccount: undefined as (() => unknown) | undefined,
  };
  const once = async (hook: "beforeAccount" | "afterAccount") => {
    const run = world[hook];
    world[hook] = undefined;
    await run?.();
  };
  const adapter: ConnectionsAdapter = {
    connections: async (toolkits) => {
      const { account } = world;
      await once("afterAccount");
      return toolkits.map((toolkit) => ({
        toolkit,
        name: toolkit,
        connected: account !== undefined,
        ...(account ? { account, status: "ACTIVE" } : {}),
      }));
    },
    authorize: async () => "https://connect.example.test/start",
    disconnect: async () => {},
    search: async () => tools,
    tool: async (slug) => {
      const found = tools.find((entry) => entry.slug === slug);
      if (!found) throw new Error(`Tool ${slug} not found`);
      if (slug === SEND) await once("beforeAccount");
      return found;
    },
    execute: async (slug, args, account) => {
      calls.push({ slug, args, account });
      if ((account ?? "") !== world.account) return { status: "failed", error: "The account is not active" };
      if (slug === POLL) return { status: "succeeded", data: { ok: true, result: world.updates } };
      return world.outcome ?? { status: "succeeded", data: { ok: true } };
    },
  };
  return { adapter, calls, world, sends: () => calls.filter(({ slug }) => slug === SEND) };
}

async function until(condition: () => boolean | Promise<boolean>) {
  for (let attempt = 0; attempt < 600; attempt++) {
    if (await condition()) return;
    await sleep(10);
  }
  assert.fail("Timed out waiting");
}

/** By default the channel checks once when it is switched on, and then leaves the provider to the test. */
async function fixture(t: TestContext, telegramSeconds = HOUR) {
  const home = mkdtempSync(join(tmpdir(), "zorro-binding-"));
  const provider = fakeProvider();
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  let close = async () => {};
  t.after(async () => {
    await close();
    rmSync(home, { recursive: true, force: true });
  });
  const app = await openZorro({
    home,
    models,
    persona: "test",
    plugins: { chat, connections: createConnectionsPlugin(() => provider.adapter), channels },
    config: {
      ...loadConfig(home).config,
      model: `${model.provider}/${model.id}`,
      plugins: {
        connections: { userId: "owner-1", toolkits: ["gmail", "telegram"] },
        channels: { telegramSeconds },
      },
    },
  });
  close = () => app.close();

  const post = async (path: string, body: object) => {
    const response = await app.fetch(
      new Request(`http://localhost${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
    assert.equal(response.status, 200, await response.clone().text());
  };
  const channel = async () => {
    const state = await app.zorro.harness.snapshot(Channels, app.zorro.ctx);
    assert.ok(state);
    return state;
  };
  const turn = (enabled: boolean, owner = OWNER) =>
    post("/api/channels", { channel: "telegram", enabled, owner });
  /** Switches the channel on and waits for its first check. */
  const start = async () => {
    await turn(true);
    await until(async () => (await channel()).channels.telegram.checkedAt !== undefined);
  };
  const { composio } = app.zorro.services;
  assert.ok(composio);
  const accountOf = (toolkit: string) => {
    assert.ok(composio.accountOf);
    return composio.accountOf(toolkit);
  };
  return { ...provider, accountOf, app, channel, composio, faux, post, start, turn };
}

test("the service names the account an app is signed in to", TIMEOUT, async (t) => {
  const { accountOf, world } = await fixture(t);
  assert.equal(await accountOf("telegram"), "ca_one");
  assert.equal(await accountOf("Telegram"), "ca_one");
  assert.equal(await accountOf("slack"), undefined, "not an app the owner enabled");
  world.account = "";
  assert.equal(await accountOf("telegram"), "", "no sign-in is not the same as not connected");
  world.account = undefined;
  assert.equal(await accountOf("telegram"), undefined);
});

test("a call runs on the expected account or not at all", TIMEOUT, async (t) => {
  const { calls, composio, world } = await fixture(t);
  assert.deepEqual(await composio.execute(MAIL, {}, "ca_one"), { ok: true });
  assert.deepEqual(await composio.execute(MAIL, {}), { ok: true }, "naming no account works as before");
  assert.deepEqual(
    calls.map(({ account }) => account),
    ["ca_one", "ca_one"],
  );
  for (const expected of ["ca_two", "CA_ONE", "ca_one ", ""])
    await assert.rejects(composio.execute(MAIL, {}, expected), /not the expected one/, `"${expected}"`);

  world.account = undefined;
  await assert.rejects(composio.execute(MAIL, {}, "ca_one"), /not connected/);
  world.account = "";
  for (const expected of ["ca_one", ""])
    await assert.rejects(composio.execute(MAIL, {}, expected), /not the expected one/, `"${expected}"`);
  assert.equal(calls.length, 2);
  assert.deepEqual(await composio.execute(MAIL, {}), { ok: true });
  assert.equal(calls[2]?.account, undefined);
});

test("the expected account opens nothing that the owner's permissions close", TIMEOUT, async (t) => {
  const { composio, post, sends, start, turn, calls } = await fixture(t);
  const refused = (slug: string, args: Record<string, unknown>, why: string) =>
    assert.rejects(composio.execute(slug, args, "ca_one"), /do not allow/, why);
  await refused(SEND, message, "the channel was never switched on");
  await start();
  assert.deepEqual(await composio.execute(SEND, message, "ca_one"), { ok: true });
  assert.deepEqual(sends(), [{ slug: SEND, args: message, account: "ca_one" }]);

  for (const args of [
    { ...message, chat_id: "666" },
    { ...message, chat_id: Number(OWNER) },
    { ...message, chat_id: [OWNER] },
    { ...message, reply_markup: {} },
    { text: "Hello" },
    { chat_id: OWNER },
  ])
    await refused(SEND, args, JSON.stringify(args));
  await refused(MAIL_SEND, { to: "someone@example.test" }, "only Telegram replies may be sent");

  await post("/connections/policy", { toolkit: "telegram", changes: "deny" });
  await refused(SEND, message, "the owner denied changes");
  await post("/connections/policy", { toolkit: "telegram", changes: "ask" });
  await turn(false);
  await refused(SEND, message, "switched off again");
  assert.equal(sends().length, 1);
  assert.ok(calls.every(({ slug }) => slug !== MAIL_SEND));
});

test("an account that is switched during a call never gets it", TIMEOUT, async (t) => {
  const { channel, composio, sends, start, world } = await fixture(t);
  await start();

  world.beforeAccount = () => {
    world.account = "ca_two";
  };
  await assert.rejects(composio.execute(SEND, message, "ca_one"), /not the expected one/);
  world.account = "ca_one";
  world.beforeAccount = () => {
    world.account = undefined;
  };
  await assert.rejects(composio.execute(SEND, message, "ca_one"), /not connected/);
  assert.deepEqual(sends(), []);

  // Too late to notice here, so it goes to the account that was checked, which Composio no longer runs.
  world.account = "ca_one";
  world.afterAccount = () => {
    world.account = "ca_two";
  };
  await assert.rejects(composio.execute(SEND, message, "ca_one"), /not active/);
  assert.deepEqual(sends(), [{ slug: SEND, args: message, account: "ca_one" }]);

  // The new account is connected, but the channel does not belong to it until the owner says so.
  await assert.rejects(composio.execute(SEND, message, "ca_two"), /do not allow/);
  assert.equal(sends().length, 1);
  await start();
  assert.equal((await channel()).telegram.account, "ca_two");
  assert.deepEqual(await composio.execute(SEND, message, "ca_two"), { ok: true });
  await assert.rejects(composio.execute(SEND, message, "ca_one"), /not the expected one/);
  assert.equal(sends().length, 2);
});

test("a channel that is changed during a call stops it", TIMEOUT, async (t) => {
  const { composio, sends, start, turn, world } = await fixture(t);
  await start();
  world.afterAccount = () => turn(false);
  await assert.rejects(composio.execute(SEND, message, "ca_one"), /do not allow/, "switched off");

  await start();
  world.afterAccount = () => turn(true, "777");
  await assert.rejects(composio.execute(SEND, message, "ca_one"), /do not allow/, "another chat");

  await start();
  world.afterAccount = async () => {
    world.account = "ca_two";
    await turn(true);
    // Back again, so that only the channel still tells the two apart.
    world.account = "ca_one";
  };
  await assert.rejects(composio.execute(SEND, message, "ca_one"), /do not allow/, "another account");
  assert.deepEqual(sends(), []);
});

test("a send with an unknown outcome is reported as such and not repeated", TIMEOUT, async (t) => {
  const { composio, sends, start, world } = await fixture(t);
  await start();
  world.outcome = { status: "uncertain", error: "Timed out" };
  await assert.rejects(composio.execute(SEND, message, "ca_one"), /outcome is unknown.*Timed out/);
  assert.equal(sends().length, 1);
});

test("the model cannot send on its own while the channel is on", TIMEOUT, async (t) => {
  const { app, faux, sends, start } = await fixture(t);
  await start();
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("connection_run", { tool: SEND, arguments: message }), {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("It waits for you."),
  ]);
  const { ctx, main, message: written } = app.zorro;
  await (await main.submit(written("Say hello on Telegram", "owner"), ctx)).wait(ctx);
  const waiting = await app.zorro.services.pendingApprovals?.();
  assert.equal(waiting?.length, 1, "it became a request for the owner");
  assert.deepEqual(sends(), []);
});

test(
  "the channel follows the account out and back in, only when the owner switches it on",
  TIMEOUT,
  async (t) => {
    const { calls, channel, faux, sends, turn, world } = await fixture(t, 0.02);
    const update = (id: number, text: string) => ({
      update_id: id,
      message: {
        message_id: id,
        date: Math.floor(Date.now() / 1000),
        from: { id: Number(OWNER) },
        chat: { id: Number(OWNER), type: "private" },
        text,
      },
    });
    faux.setResponses(["One", "Two", "Three"].map((text) => fauxAssistantMessage(text)));
    await turn(true);
    world.updates = [update(50, "To the first bot")];
    await until(() => sends().length === 1);

    world.account = "ca_two";
    world.updates = [update(1, "Not switched on for this bot")];
    await until(async () => /changed/.test((await channel()).channels.telegram.lastError ?? ""));
    await sleep(200);
    assert.ok(
      calls.every(({ account }) => account === "ca_one"),
      "the new account is neither read nor written",
    );

    world.updates = [];
    await turn(true);
    world.updates = [update(2, "To the second bot")];
    await until(() => sends().length === 2);

    world.updates = [];
    world.account = "ca_one";
    await turn(true);
    world.updates = [update(51, "Back again")];
    await until(() => sends().length === 3);
    await sleep(200);
    assert.deepEqual(
      sends().map(({ args, account }) => [args.text, account]),
      [
        ["One", "ca_one"],
        ["Two", "ca_two"],
        ["Three", "ca_one"],
      ],
    );
  },
);
