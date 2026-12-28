/** A summary made from messages that are deleted or hidden meanwhile must never reach the model. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { CompactionEntry, InboxDoc, LiveDoc } from "@earendil-works/pi-durable";
import chat from "../plugins/chat/index.ts";
import type { MarksView } from "../plugins/chat/threads.ts";
import type { Config } from "../src/config.ts";
import type { ChatItem } from "../src/history.ts";
import { openZorro } from "../src/kernel.ts";

type App = Awaited<ReturnType<typeof openZorro>>;
type StopArguments = Parameters<App["zorro"]["harness"]["abortTask"]>;
type Page = { messages: ChatItem[]; marks: MarksView };
type Reply = ReturnType<typeof fauxAssistantMessage>;
type Step = (signal: AbortSignal | undefined) => Reply | Promise<Reply>;

const SECRET = "The password is plum";
const SUMMARY = "They said the password is plum.";
/** What `stoppedWithSummary` leaves in the inbox. */
const QUEUED = [CompactionEntry.kind, "zorro.note", "zorro.note"];

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "zorro-checkpoints-"));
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
  const answer = (...replies: (string | Step)[]) =>
    faux.setResponses(
      replies.map((reply) => (context: unknown, options: { signal?: AbortSignal } | undefined) => {
        requests.push(JSON.stringify(context));
        return typeof reply === "string" ? fauxAssistantMessage(reply) : reply(options?.signal);
      }),
    );
  const open = async () => {
    const app = await openZorro({ config, home, models, persona: "test", plugins: { chat } });
    apps.push(app);
    // Summaries keep only the newest message, so everything before it goes into them.
    await app.zorro.main.configure({ compaction: { keepRecentTokens: 1 } }, app.zorro.ctx);
    return app;
  };
  return { answer, requests, open };
}

/** A reply that waits for `finish`, or until its request is stopped. */
function held() {
  const started = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<Reply>();
  const step: Step = (signal) => {
    signal?.addEventListener("abort", () => reply.resolve(fauxAssistantMessage("Too late.")), { once: true });
    started.resolve();
    return reply.promise;
  };
  return { step, started: started.promise, finish: reply.resolve };
}

const call = async (app: App, path: string, body?: object) =>
  app.fetch(new Request(`http://localhost${path}`, body && { method: "POST", body: JSON.stringify(body) }));
const ok = async (app: App, path: string, body?: object) => {
  const response = await call(app, path, body);
  const text = await response.text();
  assert.equal(response.status, 200, `${path}: ${text}`);
  return JSON.parse(text);
};
const read = async (app: App) => (await ok(app, "/history?thread=main")) as Page;
const say = async (app: App, text: string) => {
  await ok(app, "/send", { text });
  await app.zorro.main.waitForIdle(app.zorro.ctx);
  return read(app);
};
const compact = (app: App) => call(app, "/context", { action: "compact" });
const remove = (app: App, id: string) => call(app, "/messages/context", { id, action: "delete", turn: true });

/** The kinds of the entries that wait for Zorro's next step. */
const waiting = async ({ zorro }: App) =>
  ((await zorro.harness.snapshot(InboxDoc, zorro.main.id, zorro.ctx))?.items ?? []).map((item) =>
    item.mode === "write" ? item.entry.kind : item.mode,
  );
const summarising = async ({ zorro }: App) =>
  (await zorro.harness.snapshot(LiveDoc, zorro.main.id, zorro.ctx))?.compactions !== undefined;

type Fixture = ReturnType<typeof fixture>;

/** Two finished turns, the first with the secret. */
async function talked(f: Fixture) {
  const app = await f.open();
  f.answer("Noted.", "Second answer.");
  await say(app, SECRET);
  const { messages } = await say(app, "Second question");
  return { app, secret: messages[0]!.id, second: messages[2]!.id };
}

/**
 * A summary was made while Zorro worked, and Zorro was stopped before it was put in. Two reactions wait behind it: one
 * to the secret, whose note quotes it, and one to another message.
 */
async function stoppedWithSummary(f: Fixture) {
  const { app, secret, second } = await talked(f);
  const run = held();
  f.answer(run.step, SUMMARY);
  await ok(app, "/send", { text: "Third question" });
  await run.started;
  const response = await compact(app);
  assert.deepEqual(await response.json(), { ok: true, compacted: "queued" });
  assert.match(f.requests.at(-1)!, /plum/);
  await ok(app, "/messages/react", { id: secret, emoji: "👍" });
  await ok(app, "/messages/react", { id: second, emoji: "🎉" });
  await ok(app, "/stop", {});
  assert.deepEqual(await waiting(app), QUEUED);
  return { app, secret };
}

/** A summary is being made. `done` is what the request for it comes to, also when Zorro closes. */
async function summaryUnderWay(f: Fixture) {
  const found = await talked(f);
  const summary = held();
  f.answer(summary.step);
  const done = Promise.allSettled([compact(found.app)]);
  await summary.started;
  assert.match(f.requests.at(-1)!, /plum/);
  return { ...found, summary, done };
}

/** The next request has none of the secret, and still what was said around it. */
async function assertClean(f: Fixture, app: App, ...kept: RegExp[]) {
  f.answer("Clean.");
  const page = await say(app, "And now?");
  const request = f.requests.at(-1)!;
  assert.match(request, /And now\?/);
  assert.doesNotMatch(request, /plum/i);
  for (const pattern of kept) assert.match(request, pattern);
  assert.doesNotMatch(JSON.stringify(page), /plum/i);
}

test("a summary that waits after a stop is put in with the next message", { timeout: 10_000 }, async (t) => {
  const f = fixture(t);
  const { app } = await stoppedWithSummary(f);
  f.answer("Yes.");
  await say(app, "Still there?");
  assert.match(f.requests.at(-1)!, /They said the password is plum/);
  assert.match(f.requests.at(-1)!, /🎉/);
  assert.deepEqual(await waiting(app), []);
});

for (const restart of [false, true])
  test(`deleting after a stop drops only the waiting summary${restart ? ", also after a restart" : ""}`, {
    timeout: 10_000,
  }, async (t) => {
    const f = fixture(t);
    let { app, secret } = await stoppedWithSummary(f);
    if (restart) {
      await app.close();
      app = await f.open();
      assert.deepEqual(await waiting(app), QUEUED);
    }
    assert.equal((await remove(app, secret)).status, 200);
    assert.deepEqual(await waiting(app), []);
    // assertClean looks for the secret, which the note about the first reaction quotes too.
    await assertClean(f, app, /Second question/, /Third question/, /🎉/);
  });

test("a message stays until the summary made from it was stopped, also across a restart", {
  timeout: 10_000,
}, async (t) => {
  const f = fixture(t);
  const { app, secret, done } = await summaryUnderWay(f);
  // Where a crash between the two would leave it: the summary goes on, so the message may not be gone yet.
  t.mock.method(app.zorro.harness, "abortTask", async () => {
    throw new Error("Could not stop");
  });
  await assert.rejects(remove(app, secret), /Could not stop/);
  const page = await read(app);
  assert.equal(page.messages[0]!.text, SECRET);
  assert.deepEqual(page.marks.deleted, []);
  assert.equal(await summarising(app), true);
  await app.close();
  await done;

  const again = held();
  f.answer(again.step);
  const next = await f.open();
  await again.started;
  assert.equal(await summarising(next), true);
  assert.equal((await remove(next, secret)).status, 200);
  assert.equal(await summarising(next), false);
  await assertClean(f, next, /Second question/, /Second answer/);
});

for (const [what, reply, status] of [
  ["lands", fauxAssistantMessage(SUMMARY), 200],
  ["fails", fauxAssistantMessage("", { stopReason: "error", errorMessage: "No such key" }), 502],
] as const)
  test(`deleting copes with a summary that ${what} before it can be stopped`, {
    timeout: 10_000,
  }, async (t) => {
    const f = fixture(t);
    const { app, secret, summary, done } = await summaryUnderWay(f);
    const { harness } = app.zorro;
    const stop = t.mock.method(harness, "abortTask", async (...task: StopArguments) => {
      summary.finish(reply);
      await harness.waitForTask(...task);
      return "terminal" as const;
    });
    assert.equal((await remove(app, secret)).status, 200);
    assert.equal(stop.mock.callCount(), 1);
    const [made] = await done;
    assert.equal(made.status === "fulfilled" && made.value.status, status);
    await assertClean(f, app, /Second answer/);
  });

test("deleting gives up, and changes nothing, when a summary does not stop", {
  timeout: 10_000,
}, async (t) => {
  const f = fixture(t);
  const { app, secret, done } = await summaryUnderWay(f);
  const { harness } = app.zorro;
  const stop = t.mock.method(harness, "abortTask", async () => "marked" as const);
  const wait = t.mock.method(harness, "waitForTask", async () => ({}) as never);
  assert.equal((await remove(app, secret)).status, 409);
  assert.equal(stop.mock.callCount(), 1);
  assert.equal((await read(app)).messages[0]!.text, SECRET);

  stop.mock.restore();
  wait.mock.restore();
  assert.equal((await remove(app, secret)).status, 200);
  const [made] = await done;
  assert.equal(made.status === "fulfilled" && made.value.status, 409);
  await assertClean(f, app, /Second question/);
});

test("showing a message does not bring back a summary with another that is gone", {
  timeout: 10_000,
}, async (t) => {
  const f = fixture(t);
  const { app, secret, second } = await talked(f);
  f.answer("Third answer.", `${SUMMARY} Then came a second question.`);
  await say(app, "Third question");
  assert.deepEqual(await (await compact(app)).json(), { ok: true, compacted: true });
  await ok(app, "/messages/context", { id: second, action: "hide" });
  assert.equal((await remove(app, secret)).status, 200);
  await ok(app, "/messages/context", { id: second, action: "show" });
  await assertClean(f, app, /Third answer/);
});
