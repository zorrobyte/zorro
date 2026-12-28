import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import notify from "../plugins/notify/index.ts";
import { loadConfig } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import { type Plugin, say } from "../src/plugin.ts";

type App = Awaited<ReturnType<typeof openZorro>>;

const URL_OK = "https://ntfy.example.com/my-topic";
const TOKEN_ENV = "ZORRO_TEST_NTFY_TOKEN";

const look: Plugin = () => ({
  extension: {
    tools: [
      defineTool({
        name: "look",
        description: "Look something up.",
        parameters: obj({}),
        replay: "safe",
        execute: async () => say("Found it."),
      }),
    ],
  },
});

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "zorro-notify-"));
  const apps: App[] = [];
  t.after(async () => {
    for (const app of apps) await app.close();
    rmSync(home, { recursive: true, force: true });
  });
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  const { config } = loadConfig(home);

  const sent: { url: string; init: RequestInit }[] = [];
  const net = { respond: async (_init: RequestInit): Promise<Response> => new Response("{}") };
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init: RequestInit = {}) => {
    sent.push({ url: String(input), init });
    return net.respond(init);
  });

  return {
    faux,
    sent,
    net,
    async open(options: Record<string, unknown> = { url: URL_OK }) {
      const app = await openZorro({
        home,
        models,
        persona: "test",
        config: { ...config, model: `${model.provider}/${model.id}`, plugins: { notify: options } },
        plugins: { look, notify },
      });
      apps.push(app);
      return app;
    },
  };
}

const get = async (app: App) => (await app.fetch(new Request("http://localhost/notify"))).json();

const post = async (app: App, body: string) =>
  app.fetch(new Request("http://localhost/notify", { method: "POST", body }));

const enable = async (app: App) => assert.equal((await post(app, '{"enabled":true}')).status, 200);

async function nudge(app: App, text = "private words") {
  const { main, ctx } = app.zorro;
  const entry = { kind: "zorro.nudge", data: { text, at: Date.now() } };
  await (await main.submit({ type: "write", entry }, ctx)).wait(ctx);
}

async function until(condition: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 300; i++) {
    if (await condition()) return;
    await sleep(10);
  }
  assert.fail("Timed out waiting");
}

/** Long enough for a wrong extra request to show up. */
const quiet = () => sleep(100);

const authorization = (init: RequestInit) => (init.headers as Record<string, string>).authorization;

function setToken(t: TestContext, value: string | undefined) {
  const previous = process.env[TOKEN_ENV];
  if (value === undefined) delete process.env[TOKEN_ENV];
  else process.env[TOKEN_ENV] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[TOKEN_ENV];
    else process.env[TOKEN_ENV] = previous;
  });
}

test("without an endpoint nothing is sent and it cannot be switched on", async (t) => {
  const { open, sent } = fixture(t);
  const app = await open({});
  assert.deepEqual(await get(app), { configured: false, enabled: false });
  assert.equal((await post(app, '{"enabled":true}')).status, 409);
  await nudge(app);
  await quiet();
  assert.equal(sent.length, 0);
  assert.deepEqual(await get(app), { configured: false, enabled: false });
});

test("bad settings are rejected without repeating them", async (t) => {
  const { open } = fixture(t);
  for (const options of [
    { url: 42 },
    { url: "hunter2" },
    { url: "ftp://ntfy.example.com/hunter2" },
    { url: "https://owner:hunter2@ntfy.example.com/topic" },
    { url: "https://ntfy.example.com/topic?auth=hunter2" },
    { url: "https://ntfy.example.com/topic#hunter2" },
    { url: "https://ntfy.example.com/" },
    { url: URL_OK, tokenEnv: "hunter2 is not a name" },
    { url: URL_OK, message: " " },
    { url: URL_OK, retrySeconds: "hunter2" },
    { url: URL_OK, retrySeconds: 0 },
    { url: URL_OK, retrySeconds: 3601 },
  ])
    await assert.rejects(open(options), (error: Error) => {
      assert.match(error.message, /^notify\./);
      assert.doesNotMatch(error.message, /hunter2/);
      return true;
    });
});

test("POST /notify accepts only a boolean", async (t) => {
  const { open } = fixture(t);
  const app = await open();
  for (const body of ["{", "null", "{}", '{"enabled":"true"}', '{"enabled":1}'])
    assert.equal((await post(app, body)).status, 400);
  assert.deepEqual(await get(app), { configured: true, enabled: false });
});

test("once switched on, nudges and finished replies send a generic text", { timeout: 10_000 }, async (t) => {
  const { open, sent, faux } = fixture(t);
  const app = await open();
  await nudge(app);
  await quiet();
  assert.equal(sent.length, 0, "off by default");

  await enable(app);
  await quiet();
  assert.equal(sent.length, 0, "what came before stays quiet");

  await nudge(app);
  await until(async () => (await get(app)).lastSentAt !== undefined);
  assert.equal(sent.length, 1);

  faux.setResponses([
    fauxAssistantMessage([{ type: "text", text: "private step" }, fauxToolCall("look", {})], {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("private answer"),
  ]);
  const { main, ctx, message } = app.zorro;
  const submission = await main.submit(message("private question", "owner"), ctx);
  assert.equal((await submission.wait(ctx)).status, "done");
  await until(() => sent.length === 2);
  await quiet();
  assert.equal(sent.length, 2, "the step before the tool call does not count");

  for (const { url, init } of sent) {
    assert.equal(url, URL_OK);
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "manual");
    assert.equal(authorization(init), undefined);
    assert.equal(init.body, "Zorro has a new message for you.");
    assert.doesNotMatch(JSON.stringify(init), /private/);
  }

  assert.equal((await post(app, '{"enabled":false}')).status, 200);
  await nudge(app);
  await quiet();
  assert.equal(sent.length, 2, "off again");
});

test("a restart keeps the switch and does not repeat old messages", async (t) => {
  const { open, sent } = fixture(t);
  let app = await open();
  await enable(app);
  await nudge(app);
  await until(async () => (await get(app)).lastSentAt !== undefined);
  const { lastSentAt } = await get(app);
  await app.close();

  app = await open();
  await quiet();
  assert.equal(sent.length, 1);
  assert.deepEqual(await get(app), { configured: true, enabled: true, lastSentAt });
  await nudge(app);
  await until(() => sent.length === 2);
  await app.close();

  // Written while the plugin is not configured: history by the time it is back.
  app = await open({});
  await nudge(app);
  await app.close();
  app = await open();
  await quiet();
  assert.equal(sent.length, 2);
});

test("the token goes only to the configured address; refused and unclear requests are not retried", async (t) => {
  const { open, sent, net } = fixture(t);
  setToken(t, "tk_secret");
  const app = await open({ url: URL_OK, tokenEnv: TOKEN_ENV });
  await enable(app);

  net.respond = async () =>
    new Response(null, { status: 302, headers: { location: "https://elsewhere.example.com/" } });
  await nudge(app);
  await until(async () => (await get(app)).lastError !== undefined);
  await quiet();
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.url, URL_OK);
  assert.equal(sent[0]!.init.redirect, "manual");
  assert.equal(authorization(sent[0]!.init), "Bearer tk_secret");
  assert.match((await get(app)).lastError, /HTTP 302/);

  net.respond = async () => {
    throw new TypeError(`Bearer tk_secret could not reach ${URL_OK}`);
  };
  await nudge(app);
  await until(async () => /connection failed/.test((await get(app)).lastError));
  await quiet();
  assert.equal(sent.length, 2);
  const failed = JSON.stringify(await get(app));
  for (const secret of ["tk_secret", TOKEN_ENV, "example.com", "my-topic"])
    assert.ok(!failed.includes(secret), secret);

  net.respond = async () => new Response("{}");
  await nudge(app);
  await until(async () => (await get(app)).lastSentAt !== undefined);
  assert.equal((await get(app)).lastError, undefined);
  assert.equal(sent.length, 3);
});

test("a named token that is not set stops the request", async (t) => {
  const { open, sent } = fixture(t);
  setToken(t, undefined);
  const app = await open({ url: URL_OK, tokenEnv: TOKEN_ENV });
  await enable(app);
  await nudge(app);
  await until(async () => (await get(app)).lastError !== undefined);
  assert.match((await get(app)).lastError, /token is missing/);
  assert.equal(sent.length, 0);
});

test("messages that arrive during a request share the next one", async (t) => {
  const { open, sent, net } = fixture(t);
  const app = await open();
  await enable(app);
  const first = Promise.withResolvers<Response>();
  net.respond = () => first.promise;
  await nudge(app);
  await until(() => sent.length === 1);
  for (let i = 0; i < 3; i++) await nudge(app);
  await quiet();
  assert.equal(sent.length, 1);
  net.respond = async () => new Response("{}");
  first.resolve(new Response("{}"));
  await until(() => sent.length === 2);
  await quiet();
  assert.equal(sent.length, 2);
});

test("shutdown aborts a hanging request and does not send it again", { timeout: 10_000 }, async (t) => {
  const { open, sent, net } = fixture(t);
  let app = await open();
  await enable(app);
  net.respond = (init) =>
    new Promise((_resolve, reject) => {
      init.signal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
  await nudge(app);
  await until(() => sent.length === 1);
  const started = performance.now();
  await app.close();
  assert.ok(performance.now() - started < 2_000);
  assert.equal(sent[0]!.init.signal!.aborted, true);

  net.respond = async () => new Response("{}");
  app = await open();
  await quiet();
  assert.equal(sent.length, 1);
  assert.match((await get(app)).lastError, /Interrupted by shutdown/);
});
