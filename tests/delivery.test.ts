import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import notify from "../plugins/notify/index.ts";
import { change, type Delivery, MAX_AGE, MAX_ATTEMPTS, Notify, Outbox } from "../plugins/notify/outbox.ts";
import { retryAfter } from "../plugins/notify/worker.ts";
import { loadConfig } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";

type App = Awaited<ReturnType<typeof openZorro>>;

const TOPIC = "https://ntfy.example.com/my-topic";
const CHAT = "Zorro has a new message for you.";
const APPROVAL = "Zorro needs your approval for an action.";
const FAST = { url: TOPIC, approvalSeconds: 0.02, retrySeconds: 0.02 };
/** The first retry comes long after the test. */
const SLOW = { ...FAST, retrySeconds: 600 };

const ok = () => new Response("{}");
const answer = (status: number, headers: Record<string, string> = {}) =>
  new Response(null, { status, headers });
/** What fetch throws when nothing listens at the address. */
const refused = () =>
  new TypeError(`fetch failed for ${TOPIC}`, {
    cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED", syscall: "connect" }),
  });

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "zorro-delivery-"));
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

  const sent: { body: unknown; at: number }[] = [];
  const net = { respond: async (): Promise<Response> => ok() };
  t.mock.method(globalThis, "fetch", async (_input: unknown, init: RequestInit = {}) => {
    sent.push({ body: init.body, at: Date.now() });
    return net.respond();
  });
  const logged: string[] = [];
  t.mock.method(console, "log", (...parts: unknown[]) => void logged.push(parts.join(" ")));

  const waiting: { id: string; createdAt: number }[] = [];
  const actions: Plugin = (zorro) => {
    zorro.services.pendingApprovals = async () => waiting;
    return {};
  };
  return {
    sent,
    net,
    logged,
    waiting,
    async open(options: Record<string, unknown> = FAST) {
      const app = await openZorro({
        home,
        models,
        persona: "test",
        config: { ...config, model: `${model.provider}/${model.id}`, plugins: { notify: options } },
        plugins: { actions, notify },
      });
      apps.push(app);
      return app;
    },
  };
}

const post = async (app: App, path: string, body: unknown = {}) =>
  app.fetch(new Request(`http://localhost${path}`, { method: "POST", body: JSON.stringify(body) }));

async function set(app: App, body: { enabled?: boolean; approvals?: boolean }) {
  assert.equal((await post(app, "/notify", body)).status, 200);
}

const get = async (app: App, path = "/notify") =>
  (await app.fetch(new Request(`http://localhost${path}`))).json();

/** Newest first. */
const list = async (app: App): Promise<Delivery[]> => (await get(app, "/notify/deliveries")).deliveries;

async function nudge(app: App) {
  const { main, ctx } = app.zorro;
  const entry = { kind: "zorro.nudge", data: { text: "private words", at: Date.now() } };
  await (await main.submit({ type: "write", entry }, ctx)).wait(ctx);
}

async function until(condition: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 600; i++) {
    if (await condition()) return;
    await sleep(10);
  }
  assert.fail("Timed out waiting");
}

const settled = (app: App, status: Delivery["status"]) =>
  until(async () => (await list(app))[0]?.status === status);

/** Long enough for a wrong extra request to show up. */
const quiet = () => sleep(150);

test("Retry-After holds seconds or a date", () => {
  const now = Date.parse("2026-12-27T10:00:00Z");
  assert.equal(retryAfter(null, now), undefined);
  assert.equal(retryAfter("soon", now), undefined);
  assert.equal(retryAfter("120", now), 120_000);
  assert.equal(retryAfter("Sun, 27 Dec 2026 10:01:00 GMT", now), 60_000);
  assert.equal(retryAfter("Sun, 27 Dec 2026 09:00:00 GMT", now), 0);
});

test("a passing failure is retried until the server accepts the alert", { timeout: 15_000 }, async (t) => {
  const { open, sent, net } = fixture(t);
  const app = await open();
  await set(app, { enabled: true });
  const answers = [() => answer(503), () => Promise.reject(refused()), () => answer(429), ok];
  net.respond = async () => answers.shift()!();
  await nudge(app);
  await settled(app, "sent");
  await quiet();
  assert.deepEqual(
    sent.map(({ body }) => body),
    [CHAT, CHAT, CHAT, CHAT],
  );
  const [delivery, ...others] = await list(app);
  assert.equal(others.length, 0);
  assert.equal(delivery!.attempts, 4);
  assert.equal(delivery!.httpStatus, 200);
  assert.equal(delivery!.error, undefined);
  assert.ok(delivery!.sentAt! >= delivery!.createdAt);
  const status = await get(app);
  assert.equal(status.lastError, undefined);
  assert.equal(status.nextRetryAt, undefined);
  assert.equal(status.lastSentAt, delivery!.sentAt);
});

test("retries slow down and stop; the owner can start again", { timeout: 20_000 }, async (t) => {
  const { open, sent, net } = fixture(t);
  const app = await open();
  await set(app, { enabled: true });
  net.respond = async () => answer(500);
  await nudge(app);
  await settled(app, "failed");
  await quiet();
  assert.equal(sent.length, MAX_ATTEMPTS);
  for (let i = 1; i < sent.length; i++) {
    // Timers may fire a moment early.
    assert.ok(sent[i]!.at - sent[i - 1]!.at >= 20 * 2 ** (i - 1) - 2, `wait ${i}`);
  }
  const [failed] = await list(app);
  assert.match(failed!.error!, /HTTP 500/);
  assert.match((await get(app)).lastError, /HTTP 500/);

  net.respond = async () => ok();
  assert.equal((await post(app, "/notify/retry", { id: failed!.id })).status, 200);
  await settled(app, "sent");
  assert.equal(sent.length, MAX_ATTEMPTS + 1);
  assert.equal((await list(app))[0]!.attempts, MAX_ATTEMPTS + 1);
  assert.equal((await post(app, "/notify/retry", { id: failed!.id })).status, 409, "already sent");
});

test("Retry-After overrides a shorter wait, and one beyond a day ends the retries", async (t) => {
  const { open, net, sent } = fixture(t);
  const app = await open();
  await set(app, { enabled: true });
  net.respond = async () => answer(429, { "retry-after": "600" });
  await nudge(app);
  await until(async () => (await get(app)).nextRetryAt !== undefined);
  await quiet();
  assert.equal(sent.length, 1);
  const [waiting] = await list(app);
  assert.equal(waiting!.status, "pending");
  assert.equal(waiting!.httpStatus, 429);
  assert.ok(waiting!.nextAttemptAt! - waiting!.lastAttemptAt! >= 600_000);
  const status = await get(app);
  assert.equal(status.nextRetryAt, waiting!.nextAttemptAt);
  assert.match(status.lastError, /HTTP 429/);

  await set(app, { enabled: false });
  await set(app, { enabled: true });
  net.respond = async () => answer(429, { "retry-after": "90000" });
  await nudge(app);
  await settled(app, "failed");
  assert.equal(sent.length, 2);
});

test("a waiting retry survives a restart and nothing goes out twice", { timeout: 15_000 }, async (t) => {
  const { open, sent, net } = fixture(t);
  let app = await open(SLOW);
  await set(app, { enabled: true });
  net.respond = async () => answer(503);
  await nudge(app);
  await until(async () => (await get(app)).nextRetryAt !== undefined);
  const [before] = await list(app);
  await app.close();

  net.respond = async () => ok();
  app = await open(SLOW);
  await quiet();
  assert.equal(sent.length, 1, "a restart does not shorten the wait");
  assert.deepEqual(await list(app), [before]);
  await change(app.zorro, (box) => {
    box.deliveries[0]!.nextAttemptAt = Date.now() + 300;
  });
  await app.close();

  app = await open(SLOW);
  await settled(app, "sent");
  await app.close();
  app = await open(SLOW);
  await quiet();
  assert.equal(sent.length, 2);
  assert.equal((await list(app)).length, 1);
});

test("an alert whose outcome was lost in a crash is unknown and waits for the owner", async (t) => {
  const { open, sent } = fixture(t);
  let app = await open();
  await set(app, { enabled: true });
  // As a crash during the request leaves it.
  const now = Date.now();
  await change(app.zorro, (box) => {
    box.deliveries.push({
      id: "lost",
      kind: "chat",
      status: "sending",
      createdAt: now,
      queuedAt: now,
      attempts: 1,
      triesLeft: MAX_ATTEMPTS - 1,
      lastAttemptAt: now,
    });
  });
  await app.close();

  app = await open();
  await settled(app, "unknown");
  await quiet();
  assert.equal(sent.length, 0);
  assert.match((await get(app)).lastError, /may or may not have arrived/);
  assert.equal((await post(app, "/notify/retry", { id: "lost" })).status, 200);
  await settled(app, "sent");
  assert.equal(sent.length, 1);
});

test("a gateway timeout is unknown, not retried", async (t) => {
  const { open, sent, net } = fixture(t);
  const app = await open();
  await set(app, { enabled: true });
  net.respond = async () => answer(504);
  await nudge(app);
  await settled(app, "unknown");
  await quiet();
  assert.equal(sent.length, 1);
  assert.match((await list(app))[0]!.error!, /HTTP 504.*may or may not have arrived/);
});

test("switching alerts off drops what waits, for good", async (t) => {
  const { open, sent, net } = fixture(t);
  const app = await open(SLOW);
  await set(app, { enabled: true });
  net.respond = async () => answer(503);
  await nudge(app);
  await until(async () => (await get(app)).nextRetryAt !== undefined);
  await set(app, { enabled: false });
  const [dropped] = await list(app);
  assert.equal(dropped!.status, "cancelled");
  assert.equal((await get(app)).nextRetryAt, undefined);
  assert.equal((await post(app, "/notify/retry", { id: dropped!.id })).status, 409);

  net.respond = async () => ok();
  await set(app, { enabled: true });
  await quiet();
  assert.equal(sent.length, 1);
});

test("switching off during a request prevents its retry", async (t) => {
  const { open, sent, net } = fixture(t);
  const app = await open();
  await set(app, { enabled: true });
  const first = Promise.withResolvers<Response>();
  net.respond = () => first.promise;
  await nudge(app);
  await until(() => sent.length === 1);
  await set(app, { enabled: false });
  first.resolve(answer(503));
  await settled(app, "failed");
  const [failed] = await list(app);
  assert.equal((await post(app, "/notify/retry", { id: failed!.id })).status, 409, "still off");
  await quiet();
  assert.equal(sent.length, 1);
});

test("an approval reappearing after a source outage and restart has already alerted", {
  timeout: 15_000,
}, async (t) => {
  const { open, sent, waiting } = fixture(t);
  const app = await open();
  await set(app, { enabled: true, approvals: true });
  const first = { id: "workspace:one", createdAt: Date.now() };
  waiting.push(first);
  await until(() => sent.length === 1);
  await settled(app, "sent");
  waiting.splice(0, 1, { id: "computer:one", createdAt: Date.now() });
  await until(() => sent.length === 2);
  await settled(app, "sent");
  await app.close();
  waiting.push(first);
  await open();
  await quiet();
  assert.deepEqual(
    sent.map(({ body }) => body),
    [APPROVAL, APPROVAL],
  );
});

test("approval alerts are retried too, in the order they were queued", { timeout: 15_000 }, async (t) => {
  const { open, sent, net, waiting } = fixture(t);
  const app = await open();
  await set(app, { enabled: true, approvals: true });
  const first = Promise.withResolvers<Response>();
  net.respond = () => first.promise;
  waiting.push({ id: "a", createdAt: Date.now() });
  await until(() => sent.length === 1);
  await nudge(app);
  await until(async () => (await list(app)).length === 2);

  net.respond = async () => (sent.length < 3 ? answer(503) : ok());
  first.resolve(answer(503));
  await until(async () => (await list(app)).every(({ status }) => status === "sent"));
  await quiet();
  assert.deepEqual(
    sent.map(({ body }) => body),
    [APPROVAL, APPROVAL, APPROVAL, CHAT],
  );
});

test("messages that arrive while an alert waits share it", async (t) => {
  const { open, sent, net } = fixture(t);
  const app = await open(SLOW);
  await set(app, { enabled: true });
  const first = Promise.withResolvers<Response>();
  net.respond = () => first.promise;
  await nudge(app);
  await until(() => sent.length === 1);
  await nudge(app);
  await until(async () => (await list(app)).length === 2);
  first.resolve(answer(503));
  await until(async () => (await get(app)).nextRetryAt !== undefined);
  await nudge(app);
  await quiet();
  assert.equal((await list(app)).length, 1);
  assert.equal(sent.length, 1);
});

test("an alert that waited for more than a day is not sent", async (t) => {
  const { open, sent, net } = fixture(t);
  let app = await open(SLOW);
  await set(app, { enabled: true });
  net.respond = async () => answer(503);
  await nudge(app);
  await until(async () => (await get(app)).nextRetryAt !== undefined);
  await change(app.zorro, (box) => {
    box.deliveries[0]!.queuedAt -= MAX_AGE;
  });
  await app.close();

  app = await open(SLOW);
  await settled(app, "failed");
  await quiet();
  assert.equal(sent.length, 1);
  assert.match((await list(app))[0]!.error!, /waited too long/);
});

test("state from before the outbox still works and is not replayed", async (t) => {
  const { open, sent } = fixture(t);
  let app = await open({});
  await nudge(app);
  const { harness, ctx } = app.zorro;
  await harness.commit(async (tx) => {
    const state = await tx.doc(Notify);
    state.enabled = true;
    state.lastSentAt = 1000;
    state.lastError = "The server answered HTTP 500.";
  }, ctx);
  await app.close();

  app = await open();
  await quiet();
  assert.equal(sent.length, 0);
  assert.deepEqual(await get(app), {
    configured: true,
    enabled: true,
    lastSentAt: 1000,
    lastError: "The server answered HTTP 500.",
  });
  assert.deepEqual(await list(app), []);
  await nudge(app);
  await settled(app, "sent");
  assert.equal(sent.length, 1);
});

test("clearing the history keeps what still waits, and bad requests are refused", async (t) => {
  const { open, sent, net } = fixture(t);
  const app = await open(SLOW);
  await set(app, { enabled: true });
  net.respond = async () => answer(403);
  await nudge(app);
  await settled(app, "failed");
  net.respond = async () => answer(503);
  await nudge(app);
  await until(async () => (await get(app)).nextRetryAt !== undefined);

  const cleared = await post(app, "/notify/clear");
  assert.deepEqual(await cleared.json(), { cleared: 1 });
  const left = await list(app);
  assert.deepEqual(
    left.map(({ status }) => status),
    ["pending"],
  );
  assert.equal((await get(app)).lastError, undefined);
  assert.equal((await post(app, "/notify/retry", { id: left[0]!.id })).status, 409, "still waiting");
  assert.equal((await post(app, "/notify/retry", { id: "nope" })).status, 404);
  for (const body of [null, {}, { id: 1 }])
    assert.equal((await post(app, "/notify/retry", body)).status, 400);
  await quiet();
  assert.equal(sent.length, 2);
});

test("no text, topic or token reaches the evidence, store or log", { timeout: 15_000 }, async (t) => {
  const name = "ZORRO_TEST_DELIVERY_TOKEN";
  process.env[name] = "tk_secret";
  t.after(() => delete process.env[name]);
  const { open, net, logged } = fixture(t);
  const app = await open({ ...FAST, tokenEnv: name });
  await set(app, { enabled: true });
  const failures = [
    refused(),
    new TypeError(`Bearer tk_secret could not reach ${TOPIC}`, { cause: new Error("private words") }),
  ];
  net.respond = () => Promise.reject(failures.shift());
  await nudge(app);
  await settled(app, "unknown");
  const { harness, ctx } = app.zorro;
  const seen = [
    JSON.stringify(await list(app)),
    JSON.stringify(await get(app)),
    JSON.stringify(await harness.snapshot(Outbox, ctx)),
    JSON.stringify(await harness.snapshot(Notify, ctx)),
    ...logged.filter((line) => line.includes(" notify: ")),
  ];
  assert.ok(seen.length >= 6, "both failures are logged");
  for (const text of seen)
    for (const secret of ["tk_secret", name, "example.com", "my-topic", "private", CHAT])
      assert.ok(!text.includes(secret), `${secret} in ${text}`);
});
