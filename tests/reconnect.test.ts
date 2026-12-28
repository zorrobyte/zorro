/** Clients that repeat requests, lose answers and drop connections, against the real chat with a scripted model. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import type { ConversationId, JsonObject } from "@earendil-works/pi-durable";
import chat from "../plugins/chat/index.ts";
import type { MarksView, SendStatus, ThreadView } from "../plugins/chat/threads.ts";
import type { Config } from "../src/config.ts";
import type { ChatItem } from "../src/history.ts";
import { openZorro } from "../src/kernel.ts";

type App = Awaited<ReturnType<typeof openZorro>>;
type Reply = ReturnType<typeof fauxAssistantMessage>;
type Page = { messages: ChatItem[]; marks: MarksView };
type Event = { type: string; message?: ChatItem; messages?: ChatItem[]; marks?: MarksView; busy?: boolean };

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "zorro-reconnect-"));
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
  const answer = (...replies: (string | (() => Promise<Reply>))[]) =>
    faux.setResponses(
      replies.map((reply) => (...args: unknown[]) => {
        requests.push(JSON.stringify(args[0]));
        return typeof reply === "string" ? fauxAssistantMessage(reply) : reply();
      }),
    );
  const open = async () => {
    const app = await openZorro({ config, home, models, persona: "test", plugins: { chat } });
    apps.push(app);
    return app;
  };
  return { home, answer, requests, open };
}

/** An answer that waits until the test lets it go. */
function held() {
  const started = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<Reply>();
  return {
    started: started.promise,
    release: (text: string) => reply.resolve(fauxAssistantMessage(text)),
    respond: () => {
      started.resolve();
      return reply.promise;
    },
  };
}

const call = async (app: App, path: string, body?: object) =>
  app.fetch(new Request(`http://localhost${path}`, body && { method: "POST", body: JSON.stringify(body) }));
const ok = async (app: App, path: string, body?: object) => {
  const response = await call(app, path, body);
  const text = await response.text();
  assert.equal(response.status, 200, `${path}: ${text}`);
  return JSON.parse(text);
};
const status = async (app: App, id: string, thread = "main") =>
  (await ok(app, `/send/status?id=${id}&thread=${thread}`)) as SendStatus;
const read = async (app: App, thread = "main") => (await ok(app, `/history?thread=${thread}`)) as Page;
const texts = async (app: App, thread?: string) => (await read(app, thread)).messages.map(({ text }) => text);
const create = async (app: App, title: string) => (await ok(app, "/threads", { title })).id as string;
const threadsOf = async (app: App) =>
  new Map(((await ok(app, "/threads")).threads as ThreadView[]).map((thread) => [thread.id, thread]));
const idle = async ({ zorro }: App, thread = "main") => {
  const conversation =
    thread === "main"
      ? zorro.main
      : await zorro.harness.conversation(Number(thread) as ConversationId, zorro.ctx);
  await conversation!.waitForIdle(zorro.ctx);
};

/** Reads an event stream as a page does. */
async function listen(app: App, thread = "main", signal?: AbortSignal) {
  const response = await app.fetch(new Request(`http://localhost/events?thread=${thread}`, { signal }));
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const events: Event[] = [];
  let rest = "";
  /** Reads on. False once the stream has ended. */
  const more = async () => {
    const { value, done } = await reader.read();
    if (done) return false;
    const parts = (rest + decoder.decode(value, { stream: true })).split("\n\n");
    rest = parts.pop()!;
    events.push(...parts.map((part) => JSON.parse(part.slice("data: ".length)) as Event));
    return true;
  };
  const until = async (wanted: (event: Event) => boolean) => {
    for (;;) {
      const found = events.find(wanted);
      if (found) return found;
      assert.ok(await more(), "the stream ended");
    }
  };
  const end = async () => {
    while (await more());
  };
  return { events, until, end, cancel: () => reader.cancel() };
}

test("a message sent many times at once is one message with one answer", { timeout: 10_000 }, async (t) => {
  const { answer, requests, open } = fixture(t);
  const app = await open();
  const page = await listen(app);
  answer("Hi!");
  const request = { text: "Hello", id: "once" };
  const results = await Promise.all(Array.from({ length: 8 }, () => ok(app, "/send", request)));
  for (const result of results) assert.deepEqual(result, results[0]);
  assert.deepEqual([results[0].status, results[0].thread], ["accepted", "main"]);
  await idle(app);
  assert.deepEqual(await ok(app, "/send", request), results[0]);
  await idle(app);

  assert.equal(requests.length, 1);
  assert.deepEqual(await texts(app), ["Hello", "Hi!"]);
  await page.until((event) => event.message?.text === "Hi!");
  assert.deepEqual(
    page.events.flatMap(({ message }) => (message ? [message.text] : [])),
    ["Hello", "Hi!"],
  );
  await page.cancel();
});

test("a request id cannot carry another message, and the refusal repeats and logs no words", {
  timeout: 10_000,
}, async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { answer, requests, open } = fixture(t);
  const app = await open();
  answer("Noted.", "Noted too.");
  await ok(app, "/send", { text: "The first secret", id: "used" });
  await idle(app);
  const [first] = (await read(app)).messages;
  for (const other of [
    { text: "The second secret" },
    { text: "The first secret", replyTo: first!.id },
    { text: "The first secret", attachments: ["a".repeat(32)] },
  ]) {
    const response = await call(app, "/send", { ...other, id: "used" });
    assert.equal(response.status, 409, JSON.stringify(other));
    assert.doesNotMatch(await response.text(), /secret/);
  }
  assert.deepEqual(await texts(app), ["The first secret", "Noted."]);

  // Two messages race for one id: one gets it.
  const raced = await Promise.all(["Left", "Right"].map((text) => call(app, "/send", { text, id: "raced" })));
  assert.deepEqual(raced.map((response) => response.status).sort(), [200, 409]);
  await idle(app);
  assert.equal((await texts(app)).length, 4);
  assert.equal(requests.length, 2);
  assert.doesNotMatch(log.mock.calls.map(({ arguments: args }) => args.join(" ")).join("\n"), /secret/);
});

test("a request id counts within its thread", { timeout: 10_000 }, async (t) => {
  const { answer, requests, open } = fixture(t);
  const app = await open();
  const thread = await create(app, "Side");
  answer("In main.", "In the thread.");
  const main = await ok(app, "/send", { text: "For main", id: "same" });
  await idle(app);
  assert.equal((await call(app, `/send/status?id=same&thread=${thread}`)).status, 404);
  const side = await ok(app, "/send", { text: "For the thread", id: "same", thread });
  await idle(app, thread);
  assert.notEqual(main.submission, side.submission);
  assert.deepEqual([main.thread, side.thread], ["main", thread]);
  assert.deepEqual(await texts(app), ["For main", "In main."]);
  assert.deepEqual(await texts(app, thread), ["For the thread", "In the thread."]);
  assert.equal(requests.length, 2);
});

test("after a restart a repeated request gets the same answer and another message the same refusal", {
  timeout: 10_000,
}, async (t) => {
  const { answer, requests, open } = fixture(t);
  const app = await open();
  const thread = await create(app, "Side");
  answer("Yes.");
  const request = { text: "Still there?", id: "kept", thread };
  const result = await ok(app, "/send", request);
  await idle(app, thread);
  const before = await status(app, "kept", thread);
  assert.deepEqual([before.state, before.finished], ["done", true]);
  await app.close();

  const next = await open();
  assert.deepEqual(await ok(next, "/send", request), result);
  assert.equal((await call(next, "/send", { ...request, text: "Something else" })).status, 409);
  await idle(next, thread);
  assert.deepEqual(await status(next, "kept", thread), before);
  assert.deepEqual(await texts(next, thread), ["Still there?", "Yes."]);
  assert.equal(requests.length, 1);
});

test("a message accepted right before a restart is answered after it, once", {
  timeout: 20_000,
}, async (t) => {
  const { answer, open } = fixture(t);
  const app = await open();
  const first = held();
  answer(first.respond);
  const request = { text: "A long job", id: "long" };
  const result = await ok(app, "/send", request);
  await first.started;
  const closing = app.close();
  await setTimeout(50);
  first.release("The answer.");
  await closing;

  answer("The answer.");
  const next = await open();
  assert.deepEqual(await ok(next, "/send", request), result);
  await idle(next);
  assert.equal((await status(next, "long")).state, "done");
  assert.deepEqual(await texts(next), ["A long job", "The answer."]);
});

test("a repeat needs neither the quoted message nor the attachment, and leaves the thread archived", {
  timeout: 10_000,
}, async (t) => {
  const { home, answer, requests, open } = fixture(t);
  const app = await open();
  const thread = await create(app, "Side");
  answer("Seen.", "Done.");
  await ok(app, "/send", { text: "Quote me", thread });
  await idle(app, thread);
  const quoted = (await read(app, thread)).messages[0]!.id;
  const content = "orchid inventory";
  const upload = await app.fetch(
    new Request(`http://localhost/media/upload?name=list.txt&type=text/plain&size=${content.length}`, {
      method: "POST",
      body: content,
    }),
  );
  const { item } = (await upload.json()) as { item: { id: string } };
  const request = { text: "Sum up", id: "full", thread, replyTo: quoted, attachments: [item.id] };
  const result = await ok(app, "/send", request);
  await idle(app, thread);
  assert.match(requests[1]!, /orchid inventory/);

  await ok(app, "/messages/context", { thread, id: quoted, action: "delete" });
  rmSync(join(home, "media", item.id), { recursive: true });
  await ok(app, "/threads/update", { id: thread, archived: true });
  const before = await texts(app, thread);
  assert.deepEqual(await ok(app, "/send", request), result);
  await idle(app, thread);
  assert.equal((await threadsOf(app)).get(thread)!.archived, true);
  assert.deepEqual(await texts(app, thread), before);
  assert.equal(requests.length, 2);
  // As a new message it is refused.
  assert.equal((await call(app, "/send", { ...request, id: "new" })).status, 404);
});

test("an id from before receipts were kept still stands for its message", { timeout: 10_000 }, async (t) => {
  const { answer, requests, open } = fixture(t);
  const app = await open();
  const { main, ctx, message } = app.zorro;
  answer("One.", "Two.");
  for (const [text, requestId] of [
    ["First", "old-1"],
    ["Second", "old-2"],
  ] as const)
    await (await main.submit({ ...message(text, "owner"), requestId }, ctx)).wait(ctx);
  const before = await texts(app);
  assert.deepEqual(before, ["First", "One.", "Second", "Two."]);

  assert.equal((await ok(app, "/send", { text: "First", id: "old-1" })).status, "accepted");
  assert.equal((await status(app, "old-1")).state, "done");
  assert.equal((await call(app, "/send", { text: "Not the second", id: "old-2" })).status, 409);
  await idle(app);
  assert.deepEqual(await texts(app), before);
  assert.equal(requests.length, 2);
});

/** What Pi itself has for a request id, and the newest entry of the main chat. */
const stored = ({ zorro }: App, requestId: string) =>
  zorro.harness.commit(
    async (tx) => ({
      submission: await tx.submissionByRequest(zorro.main.id, requestId),
      latest: await tx.latestEntryId(zorro.main.id),
    }),
    zorro.ctx,
  );

test("the chat and Pi agree on what a request id stands for, and a refusal writes nothing", {
  timeout: 10_000,
}, async (t) => {
  const { answer, requests, open } = fixture(t);
  const app = await open();
  assert.equal((await stored(app, "shared")).submission, undefined);
  answer("Hi!");
  const request = { text: "Hello", id: "shared" };
  const result = await ok(app, "/send", request);
  await idle(app);
  const before = await stored(app, "shared");
  assert.equal(String(before.submission!.id), result.submission);
  assert.equal((await call(app, "/send", { ...request, text: "Other" })).status, 409);
  assert.deepEqual(await stored(app, "shared"), before);
  await app.close();

  const next = await open();
  const reopened = await stored(next, "shared");
  assert.deepEqual(reopened.submission, before.submission);
  assert.equal((await call(next, "/send", { ...request, text: "Other" })).status, 409);
  assert.deepEqual(await ok(next, "/send", request), result);
  assert.deepEqual(await stored(next, "shared"), reopened);
  assert.equal(requests.length, 1);
});

test("without a receipt the quote and the attachments still tell messages apart", {
  timeout: 10_000,
}, async (t) => {
  const { answer, requests, open } = fixture(t);
  const app = await open();
  const { main, ctx, message } = app.zorro;
  answer("One.", "Two.");
  await ok(app, "/send", { text: "Quote me" });
  await idle(app);
  const [quoted, reply] = (await read(app)).messages;
  const base = message("Sum up", "owner");
  const data = {
    ...(base.entry!.data as JsonObject),
    replyTo: { id: quoted!.id, role: "owner", text: "Quote me" },
    attachments: ["a", "b"],
  };
  const old = await main.submit({ ...base, entry: { kind: base.entry!.kind, data }, requestId: "old" }, ctx);
  await old.wait(ctx);
  const before = await stored(app, "old");

  const request = { text: "Sum up", id: "old", replyTo: quoted!.id, attachments: ["a", "b"] };
  for (const change of [
    { replyTo: undefined },
    { replyTo: reply!.id },
    { attachments: [] },
    { attachments: ["b", "a"] },
    { attachments: ["a,b"] },
  ])
    assert.equal((await call(app, "/send", { ...request, ...change })).status, 409, JSON.stringify(change));
  // The attachments were never uploaded, so this also shows that a repeat does not read them.
  assert.equal((await ok(app, "/send", request)).submission, String(before.submission!.id));
  assert.deepEqual(await stored(app, "old"), before);
  assert.equal(requests.length, 2);
});

test("a message still waiting for its turn is told apart by its receipt, and refused without one", {
  timeout: 10_000,
}, async (t) => {
  const { answer, open } = fixture(t);
  const app = await open();
  const { main, ctx, message } = app.zorro;
  const first = held();
  answer(first.respond, "Both done.", "Done.");
  await ok(app, "/send", { text: "Start" });
  await first.started;
  const request = { text: "New", id: "new" };
  const result = await ok(app, "/send", request);
  await main.submit({ ...message("Old", "owner"), whenBusy: "steer", requestId: "old" }, ctx);
  for (const id of ["new", "old"]) assert.equal((await stored(app, id)).submission!.status, "queued", id);

  assert.deepEqual(await ok(app, "/send", request), result);
  assert.equal((await call(app, "/send", { text: "Other", id: "new" })).status, 409);
  for (const text of ["Old", "Other"])
    assert.equal((await call(app, "/send", { text, id: "old" })).status, 409, text);

  first.release("Started.");
  await idle(app);
  // Now that it is in the chat, it can be compared.
  await ok(app, "/send", { text: "Old", id: "old" });
  assert.equal((await call(app, "/send", { text: "Other", id: "old" })).status, 409);
  await idle(app);
  const owner = (await read(app)).messages.filter(({ role }) => role === "owner");
  assert.deepEqual(
    owner.map(({ text }) => text),
    ["Start", "New", "Old"],
  );
});

test("accepted, working and finished are told apart, and stopping one thread leaves the others", {
  timeout: 10_000,
}, async (t) => {
  const { answer, requests, open } = fixture(t);
  const app = await open();
  const thread = await create(app, "Side");
  const [inThread, inMain] = [held(), held()];
  answer(inThread.respond, inMain.respond);
  const request = { text: "Stop me", id: "side", thread };
  const result = await ok(app, "/send", request);
  await inThread.started;
  await ok(app, "/send", { text: "Let me finish", id: "main" });
  await inMain.started;
  for (const state of [await status(app, "side", thread), await status(app, "main")])
    assert.deepEqual([state.state, state.finished, state.answer], ["working", false, undefined]);

  // A body that was cut off, or names no thread that exists, stops nothing.
  const cut = await app.fetch(new Request("http://localhost/stop", { method: "POST", body: '{"thread":' }));
  assert.equal(cut.status, 400);
  assert.equal((await call(app, "/stop", { thread: "999999" })).status, 404);
  assert.equal((await status(app, "main")).state, "working");

  const stopping = ok(app, "/stop", { thread });
  await setTimeout(50);
  inThread.release("Too late.");
  await stopping;
  await idle(app, thread);
  const stopped = await status(app, "side", thread);
  assert.deepEqual([stopped.state, stopped.finished], ["stopped", true]);
  assert.equal((await threadsOf(app)).get(thread)!.busy, false);
  assert.equal((await status(app, "main")).state, "working");

  // Stopping again is fine, and repeating the request does not start the work again.
  await ok(app, "/stop", { thread });
  assert.deepEqual(await ok(app, "/send", request), result);
  await idle(app, thread);
  assert.equal((await status(app, "side", thread)).state, "stopped");
  assert.equal((await texts(app, thread)).filter((text) => text === "Stop me").length, 1);

  inMain.release("Finished.");
  await idle(app);
  const done = await status(app, "main");
  const messages = (await read(app)).messages;
  assert.deepEqual(done, {
    ok: true,
    state: "done",
    finished: true,
    message: messages[0]!.id,
    answer: messages[1]!.id,
  });
  assert.equal(requests.length, 2);
  assert.equal((await call(app, "/send/status?id=unknown")).status, 404);
  assert.equal((await call(app, "/send/status")).status, 400);
});

test("work goes on while the page is away, and the next connection brings what was missed once", {
  timeout: 10_000,
}, async (t) => {
  const { answer, open } = fixture(t);
  const app = await open();
  const thread = await create(app, "Side");
  const reply = held();
  answer(reply.respond);
  const connection = new AbortController();
  const page = await listen(app, thread, connection.signal);
  await page.until((event) => event.type === "history");
  const request = { text: "Take your time", id: "away", thread };
  await ok(app, "/send", request);
  await reply.started;
  await page.until((event) => event.type === "live" && event.busy === true);
  connection.abort();
  await page.end();

  // Back while the answer is still being written: the message is in the history, and sending it again adds nothing.
  const back = await listen(app, thread);
  const history = await back.until((event) => event.type === "history");
  assert.deepEqual(
    history.messages!.map(({ text }) => text),
    ["Take your time"],
  );
  await back.until((event) => event.type === "live" && event.busy === true);
  await ok(app, "/send", request);
  await back.cancel();

  // Away again when the answer arrives.
  reply.release("Here it is.");
  await idle(app, thread);
  const last = await listen(app, thread);
  const { messages } = await last.until((event) => event.type === "history");
  assert.deepEqual(
    messages!.map(({ text }) => text),
    ["Take your time", "Here it is."],
  );
  const live = await last.until((event) => event.type === "live");
  assert.equal(live.busy, false);
  await last.cancel();
});

test("a page that stopped reading is let go and catches up when it connects again", {
  timeout: 30_000,
}, async (t) => {
  const { answer, open } = fixture(t);
  const app = await open();
  answer("Hi!");
  await ok(app, "/send", { text: "Hello" });
  await idle(app);
  const { id } = (await read(app)).messages.at(-1)!;
  const stalled = await listen(app);
  for (let i = 0; i < 80; i++) await ok(app, "/messages/react", { id, emoji: i % 2 ? "👍" : "🎉" });
  // What was waiting for it can still be read. Then the stream ends, instead of growing without limit.
  await stalled.end();
  assert.ok(stalled.events.length <= 64, `${stalled.events.length} events were kept`);

  const next = await listen(app);
  const history = await next.until((event) => event.type === "history");
  assert.equal(history.marks!.reactions[id], "👍");
  assert.deepEqual(
    history.messages!.map(({ text }) => text),
    ["Hello", "Hi!"],
  );
  await next.cancel();
});

test("a page that left before its stream began is not kept", { timeout: 10_000 }, async (t) => {
  const { open } = fixture(t);
  const app = await open();
  const gone = await listen(app, "main", AbortSignal.abort());
  await gone.end();
  assert.equal(gone.events[0]?.type, "history");
});
