/** Telegram answers are never sent twice: what happens when nobody knows whether a message arrived. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import channels from "../plugins/channels/index.ts";
import { Channels, type Uncertain } from "../plugins/channels/state.ts";
import chat from "../plugins/chat/index.ts";
import { loadConfig } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";

type App = Awaited<ReturnType<typeof openZorro>>;

const OWNER = "4242";
const TIMEOUT = { timeout: 30_000 };
/** What a failed call may quote: the address of the bot, with its token. */
const TOKEN = "987654321:AAFakeTokenForThisTestOnly";
const lost = () => {
  throw new Error(`Connection lost: https://api.telegram.org/bot${TOKEN}/sendMessage`);
};
const accepted = { successful: true, data: { ok: true, result: { message_id: 1 } } };

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "zorro-telegram-delivery-"));
  const apps: App[] = [];
  t.after(async () => {
    for (const app of apps) await app.close();
    rmSync(home, { recursive: true, force: true });
  });
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  /** Every text handed to Telegram, whatever became of it. */
  const handed: string[] = [];
  const world = {
    account: "ca_one" as string | undefined,
    updates: [] as object[],
    /** What the call for a message ends in. The message counts as handed over before. */
    reply: (_text: string): unknown => accepted,
  };
  const composio: Plugin = (zorro) => {
    const service = {
      connected: async (_toolkit: string) => world.account !== undefined,
      accountOf: async (_toolkit: string) => world.account,
      execute: async (slug: string, args: Record<string, unknown>): Promise<unknown> => {
        if (slug === "TELEGRAM_GET_UPDATES")
          return { successful: true, data: { ok: true, result: world.updates } };
        assert.equal(slug, "TELEGRAM_SEND_MESSAGE");
        assert.equal(args.chat_id, OWNER);
        handed.push(String(args.text));
        return world.reply(String(args.text));
      },
    };
    zorro.services.composio = service;
    return {};
  };
  return {
    faux,
    handed,
    home,
    world,
    async open() {
      const app = await openZorro({
        home,
        models,
        persona: "test",
        plugins: { chat, channels, composio },
        config: {
          ...loadConfig(home).config,
          model: `${model.provider}/${model.id}`,
          plugins: { channels: { telegramSeconds: 0.02 } },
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
const resolve = (app: App, id: unknown) => post(app, "/api/channels", { channel: "telegram", resolve: id });
const listed = async (app: App) => {
  const response = await app.fetch(new Request("http://localhost/api/channels"));
  return response.text();
};
/** The replies that may not have arrived, as the owner sees them. */
async function uncertain(app: App): Promise<Uncertain[]> {
  const { channels: rows } = JSON.parse(await listed(app)) as {
    channels: { name: string; uncertain?: Uncertain[] }[];
  };
  return rows.find(({ name }) => name === "telegram")!.uncertain!;
}
const stored = async (app: App) => (await app.zorro.harness.snapshot(Channels, app.zorro.ctx))!.telegram;

async function until(condition: () => boolean | Promise<boolean>) {
  for (let attempt = 0; attempt < 800; attempt++) {
    if (await condition()) return;
    await sleep(10);
  }
  assert.fail("Timed out waiting");
}
/** Long enough for several more checks. */
const several = () => sleep(250);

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
/** An answer that goes out in several parts. */
const LONG = Array.from({ length: 1000 }, (_, index) => `w${index}`).join(" ");

test("a part that arrived before the connection was lost is never sent again", TIMEOUT, async (t) => {
  const { faux, handed, open, world } = fixture(t);
  faux.setResponses([LONG, "The next answer"].map((text) => fauxAssistantMessage(text)));
  let app = await open();
  await turn(app, true, OWNER);
  world.reply = () => (handed.length === 2 ? lost() : accepted);
  world.updates = [update(1, "Tell me everything")];
  await until(async () => (await uncertain(app)).length > 0);
  await several();
  assert.equal(handed.length, 2, "neither that part again nor the ones after it");
  assert.notEqual(handed[0], handed[1]);
  const [item, ...others] = await uncertain(app);
  assert.deepEqual(others, []);
  assert.deepEqual([item!.part, item!.parts], [2, 3]);
  assert.deepEqual(Object.keys(item!).sort(), ["at", "id", "part", "parts"]);
  assert.deepEqual((await stored(app)).replies, []);

  await app.close();
  app = await open();
  await several();
  assert.equal(handed.length, 2, "not after a restart either");
  assert.deepEqual(await uncertain(app), [item], "still there to be seen");
  const page = await app.fetch(new Request("http://localhost/channels"));
  assert.match(await page.text(), /may not have arrived/);

  world.updates = [update(1, "Tell me everything"), update(2, "And then?")];
  await until(() => handed.length === 3);
  await several();
  assert.equal(handed[2], "The next answer", "later answers are not held up");
  assert.equal(handed.length, 3);

  assert.equal((await resolve(app, item!.id + 1000)).status, 400);
  assert.equal((await uncertain(app)).length, 1);
  assert.equal((await resolve(app, item!.id)).status, 200);
  assert.deepEqual(await uncertain(app), []);
  assert.equal((await resolve(app, item!.id)).status, 400, "settled once");
  await several();
  assert.equal(handed.length, 3, "settling it sends nothing");
});

/** Has one answer sent for each unclear outcome, named after it, and checks that each went out once. */
async function sendEach(t: TestContext, unclear: Record<string, () => unknown>) {
  const given = fixture(t);
  const { faux, handed, open, world } = given;
  const names = Object.keys(unclear);
  faux.setResponses(names.map((text) => fauxAssistantMessage(text)));
  const app = await open();
  await turn(app, true, OWNER);
  world.reply = (text) => unclear[text]!();
  for (const index of names.keys()) {
    world.updates = [update(index + 1, `Question ${index}`)];
    // A refusal by mistake shows as a second try, and would never get listed.
    await until(async () => handed.length > index + 1 || (await uncertain(app)).length === index + 1);
    assert.deepEqual(handed, names.slice(0, index + 1));
  }
  await several();
  assert.deepEqual(handed, names, "each one once");
  assert.equal((await uncertain(app)).length, names.length);
  return { ...given, app, names };
}

test("only Telegram's own refusal is tried again", TIMEOUT, async (t) => {
  const { app, faux, handed, names, world } = await sendEach(t, {
    "a lost connection": lost,
    "a failure Composio reports": () => ({ successful: false, error: `Timed out for bot${TOKEN}`, data: {} }),
    "a failure around a success": () => ({ ...accepted, successful: false }),
    "a failure of Telegram's server": () => ({
      successful: false,
      data: { ok: false, error_code: 502, description: "Bad Gateway" },
    }),
    "an empty result": () => ({ successful: true, data: {} }),
    "no result": () => undefined,
  });
  for (const text of [await listed(app), JSON.stringify(await stored(app))])
    assert.doesNotMatch(text, /AAFakeToken|987654321/, "the bot's token is not kept or shown");

  const refusals = [
    { successful: false, data: { ok: false, error_code: 403, description: "Blocked" } },
    { successful: true, data: {}, response_data: { ok: false, error_code: 400 } },
    { ok: false, error_code: 499 },
  ];
  for (const [index, refusal] of refusals.entries()) {
    const before = handed.length;
    const text = `refused ${index}`;
    faux.setResponses([fauxAssistantMessage(text)]);
    world.reply = () => refusal;
    world.updates = [update(names.length + index + 1, "One more")];
    await until(async () => handed.length > before && (await stored(app)).replies.length === 0);
    await several();
    assert.deepEqual(handed.slice(before), [text, text, text]);
  }
  assert.equal((await uncertain(app)).length, names.length, "a refusal leaves no doubt");
});

test("a malformed or contradictory refusal is not tried again, also after a restart", TIMEOUT, async (t) => {
  const rejected = { ok: false, error_code: 400 };
  const { app, handed, names, open, world } = await sendEach(t, {
    "no code": () => ({ successful: false, data: { ok: false } }),
    "a code of null": () => ({ ok: false, error_code: null }),
    "a code as text": () => ({ ok: false, error_code: "400" }),
    "a code that is no number": () => ({ ok: false, error_code: Number.NaN }),
    "a broken code": () => ({ ok: false, error_code: 400.5 }),
    "a code below 400": () => ({ ok: false, error_code: 399 }),
    "a code of 500": () => ({ ok: false, error_code: 500 }),
    "ok as text": () => ({ ok: "false", error_code: 400 }),
    "a code without ok": () => ({ error_code: 400 }),
    "a success with a code": () => ({ ok: true, error_code: 400 }),
    "a refusal inside a success": () => ({ ok: true, data: rejected }),
    "a success inside a refusal": () => ({ ...rejected, data: { ok: true } }),
    "a success beside a refusal": () => ({ data: rejected, response_data: { ok: true } }),
    "a refusal with a message id": () => ({ ...rejected, message_id: 1 }),
    "a refusal with a message": () => ({ ...rejected, result: { message_id: 1 } }),
    "two codes that differ": () => ({ ...rejected, data: { ok: false, error_code: 502 } }),
  });
  const items = await uncertain(app);
  await app.close();
  world.reply = () => accepted;
  const reopened = await open();
  await several();
  assert.deepEqual(handed, names);
  assert.deepEqual(await uncertain(reopened), items);
});

test("messages that share an answer do not send an uncertain one again", TIMEOUT, async (t) => {
  const { faux, handed, open, world } = fixture(t);
  const asked = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  faux.setResponses([
    async () => {
      asked.resolve();
      await gate.promise;
      return fauxAssistantMessage("First answer");
    },
    fauxAssistantMessage("Second answer"),
  ]);
  const app = await open();
  await turn(app, true, OWNER);
  world.reply = lost;
  world.updates = [update(1, "One thing")];
  await asked.promise;
  world.updates = [update(1, "One thing"), update(2, "And another")];
  await until(async () => (await stored(app)).replies.length === 2);
  gate.resolve();
  await until(async () => (await stored(app)).replies.length === 0);
  await several();
  assert.ok(handed.length > 0);
  assert.equal(new Set(handed).size, handed.length, `sent twice: ${handed.join(", ")}`);
});

test("a stop while a part is on its way leaves it uncertain", TIMEOUT, async (t) => {
  const { faux, handed, open, world } = fixture(t);
  faux.setResponses([fauxAssistantMessage(LONG)]);
  let app = await open();
  await turn(app, true, OWNER);
  world.reply = () => new Promise(() => {});
  world.updates = [update(1, "Tell me everything")];
  await until(() => handed.length === 1);
  const [reply] = (await stored(app)).replies;
  assert.deepEqual([reply?.sending?.part, reply?.sending?.parts], [1, 3], "stored before it was handed over");
  await app.close();

  world.reply = () => accepted;
  app = await open();
  await until(async () => (await uncertain(app)).length === 1);
  await several();
  assert.equal(handed.length, 1);
  assert.deepEqual((await stored(app)).replies, []);
});

test("after SIGKILL during a send, the answer is not sent again", TIMEOUT, async (t) => {
  const { faux, handed, home, open, world } = fixture(t);
  const source = `
    import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
    import channels from "./plugins/channels/index.ts";
    import chat from "./plugins/chat/index.ts";
    import { loadConfig } from "./src/config.ts";
    import { openZorro } from "./src/kernel.ts";
    const [home, updates] = process.argv.slice(1);
    const faux = fauxProvider();
    faux.setResponses([fauxAssistantMessage("Only once")]);
    const models = createModels();
    models.setProvider(faux.provider);
    const model = faux.getModel();
    const composio = (zorro) => {
      zorro.services.composio = {
        connected: async () => true,
        accountOf: async () => "ca_one",
        async execute(slug, args) {
          if (slug === "TELEGRAM_GET_UPDATES")
            return { successful: true, data: { ok: true, result: JSON.parse(updates) } };
          console.log("handed over: " + args.text);
          process.kill(process.pid, "SIGKILL");
          return new Promise(() => {});
        },
      };
      return {};
    };
    const app = await openZorro({
      home, models, persona: "test", plugins: { chat, channels, composio },
      config: {
        ...loadConfig(home).config,
        model: model.provider + "/" + model.id,
        plugins: { channels: { telegramSeconds: 0.02 } },
      },
    });
    const response = await app.fetch(new Request("http://localhost/api/channels", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ channel: "telegram", enabled: true, owner: "${OWNER}" }),
    }));
    if (!response.ok) throw Error(await response.text());
    setInterval(() => {}, 1000);
  `;
  // Dated ahead, as the child switches the channel on only after it has started.
  const first = update(1, "Are you there?");
  first.message.date += 60;
  const updates = JSON.stringify([first]);
  const child = spawn(process.execPath, ["--input-type=module", "-e", source, home, updates], {
    cwd: new URL("..", import.meta.url),
    timeout: 15_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  for (const stream of [child.stdout, child.stderr])
    stream?.on("data", (data) => {
      logs += data;
    });
  const [, signal] = await once(child, "close");
  assert.equal(signal, "SIGKILL", logs);
  assert.match(logs, /handed over: Only once/);

  faux.setResponses([fauxAssistantMessage("Back again")]);
  world.updates = [first];
  const app = await open();
  await until(async () => (await uncertain(app)).length === 1);
  await several();
  assert.deepEqual(handed, []);
  const [item] = await uncertain(app);
  assert.deepEqual([item!.part, item!.parts], [1, 1]);

  world.updates = [first, { ...first, update_id: 2 }];
  await until(() => handed.length > 0);
  await several();
  assert.deepEqual(handed, ["Back again"]);
});

test("switching off and on keeps the list, and another user ID clears it", TIMEOUT, async (t) => {
  const { faux, handed, open, world } = fixture(t);
  faux.setResponses([fauxAssistantMessage("Did it arrive?")]);
  const app = await open();
  await turn(app, true, OWNER);
  const call = Promise.withResolvers<unknown>();
  world.reply = () => call.promise;
  world.updates = [update(1, "Hello")];
  await until(() => handed.length === 1);
  await turn(app, false);
  const [item] = await uncertain(app);
  assert.ok(item, "it was on its way when the channel was switched off");
  call.reject(new Error("Connection lost"));
  await turn(app, true);
  await several();
  assert.deepEqual(await uncertain(app), [item]);

  await turn(app, true, "777");
  assert.deepEqual(await uncertain(app), []);
  await several();
  assert.equal(handed.length, 1);
});

test("a side chat deleted during a send gets nothing more", TIMEOUT, async (t) => {
  const { faux, handed, open, world } = fixture(t);
  faux.setResponses([LONG, LONG].map((text) => fauxAssistantMessage(text)));
  const app = await open();
  await turn(app, true, OWNER);
  for (const [index, arrives] of [true, false].entries()) {
    const call = Promise.withResolvers<unknown>();
    world.reply = () => call.promise;
    world.updates = [update(index + 1, `Question ${index}`)];
    await until(() => handed.length === index + 1);
    const side = (await app.zorro.services.threads!()).find(({ id }) => id !== app.zorro.main.id);
    const deleted = await post(app, "/threads/update", { id: String(side!.id), deleted: true });
    assert.equal(deleted.status, 200);
    if (arrives) call.resolve(accepted);
    else call.reject(new Error("Connection lost"));
    await until(async () => (await stored(app)).replies.length === 0);
    await several();
    assert.equal(handed.length, index + 1);
    assert.equal((await uncertain(app)).length, arrives ? 0 : 1);
  }
});

test("an account that goes away during a send leaves that part uncertain", TIMEOUT, async (t) => {
  const { faux, handed, open, world } = fixture(t);
  faux.setResponses([fauxAssistantMessage(LONG)]);
  const app = await open();
  await turn(app, true, OWNER);
  world.reply = () => {
    world.account = undefined;
    return lost();
  };
  world.updates = [update(1, "Tell me everything")];
  await until(async () => (await stored(app)).uncertain?.length === 1);
  await several();
  world.account = "ca_one";
  world.reply = () => accepted;
  await several();
  assert.equal(handed.length, 1);
  assert.equal((await uncertain(app)).length, 1, "the owner has not reset the channel");
});
