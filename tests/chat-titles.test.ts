import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import chat from "../plugins/chat/index.ts";
import { createThreads, Threads, type ThreadView } from "../plugins/chat/threads.ts";
import { firstTitle, shortTitle } from "../plugins/chat/titles.ts";
import type { Config } from "../src/config.ts";
import type { ChatItem } from "../src/history.ts";
import { openZorro } from "../src/kernel.ts";

type App = Awaited<ReturnType<typeof openZorro>>;
type Reply = ReturnType<typeof fauxAssistantMessage>;

const LONG =
  "Hi Zorro! I hope you're doing well. Could you please plan a three day walking trip through the Lake District for my parents, because they have never been there?";
const START = `${LONG.slice(0, 47)}…`;
const SHORT = "Plan a three day walking trip";
const options = { timeout: 20_000 };

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "zorro-titles-"));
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
  /** One for each time the model was asked. */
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
  /** Closing waits for names that are being made, so what the next start shows is final. */
  const restart = async (app: App) => {
    await app.close();
    return open();
  };
  return { answer, requests, open, restart };
}

const ok = async (app: App, path: string, body?: object) => {
  const init = body && { method: "POST", body: JSON.stringify(body) };
  const response = await app.fetch(new Request(`http://localhost${path}`, init));
  const text = await response.text();
  assert.equal(response.status, 200, `${path}: ${text}`);
  return JSON.parse(text);
};
const conversation = async ({ zorro }: App, id: string) =>
  id === "main" ? zorro.main : (await zorro.harness.conversation(Number(id) as ConversationId, zorro.ctx))!;
const create = async (app: App, title?: string) => (await ok(app, "/threads", { title })).id as string;
const idle = async (app: App, id: string) => (await conversation(app, id)).waitForIdle(app.zorro.ctx);
/** Sends a message and waits for the answer. Returns the messages of the chat. */
const say = async (app: App, thread: string, text: string, extra: object = {}) => {
  await ok(app, "/send", { thread, text, ...extra });
  await idle(app, thread);
  return (await ok(app, `/history?thread=${thread}`)).messages as ChatItem[];
};
const titleOf = async (app: App, id: string) =>
  ((await ok(app, "/threads")).threads as ThreadView[]).find((thread) => thread.id === id)?.title;
const titleForZorro = async (app: App, id: string) =>
  createThreads(app.zorro).titleForZorro(await conversation(app, id));

async function until(what: string, holds: () => unknown) {
  for (let attempt = 0; attempt < 300; attempt++) {
    if (await holds()) return;
    await setTimeout(10);
  }
  assert.fail(`${what} took too long`);
}
const named = (app: App, id: string, title: string) =>
  until(`The name "${title}"`, async () => (await titleOf(app, id)) === title);

test("a short name says what a long message asks for", () => {
  const cases: [text: string, title: string | undefined][] = [
    [LONG, SHORT],
    [
      "So I'm trying to sort out the heating. The boiler loses pressure every second day and nobody answers the phone.",
      "Sort out the heating",
    ],
    // The request counts more than the story before it.
    [
      "We moved to a small flat in May and the kitchen is tiny. Can you suggest shelves for a narrow wall? Please keep it short.",
      "Suggest shelves for a narrow wall",
    ],
    [
      "iPhone battery dies quickly since the last update and I have no idea what else I could try to keep it alive",
      "iPhone battery dies quickly",
    ],
    [`\`\`\`\n${"const orchid = grow(water);\n".repeat(5)}\`\`\``, undefined],
    ["z".repeat(80), undefined],
  ];
  for (const [text, title] of cases) {
    assert.equal(shortTitle(text), title, text);
    assert.equal(shortTitle(text), shortTitle(text));
    assert.ok(firstTitle(text).provisional, text);
  }
});

test("names leave out secrets, addresses, numbers and pasted text", () => {
  const guide =
    "Hey, my wifi password is hunter22 and the router sits in the hall. Please write a short guide for guests who want to get online.";
  assert.deepEqual(firstTitle(guide), { title: "Write a short guide for guests", provisional: false });
  // The secret stands on a line of its own.
  const note =
    "Here is the door code for the flat:\ncorrect horse battery\nPlease write a welcome note for the guests arriving tomorrow night";
  assert.deepEqual(firstTitle(note), { title: "Write a welcome note for the guests", provisional: false });
  const only = `My password is hunter22 ${"and I use it everywhere ".repeat(4)}`;
  assert.deepEqual(firstTitle(only), { title: "", provisional: false });
  assert.deepEqual(firstTitle("My password is hunter22"), { title: "", provisional: false });

  const contract =
    "Please summarise the rental contract at https://files.example/a?token=abc and send it to ann@example.com or +44 20 7946 0958 today";
  assert.equal(shortTitle(contract), "Summarise the rental contract");
  const mail =
    "Please draft a friendly answer to this mail.\n\nFrom: Ann\nSubject: Orchid inventory\n\nBook the greenhouse now";
  assert.equal(shortTitle(mail), "Draft a friendly answer to this mail");
});

test("a long first message names the chat at once, and shorter after the reply", options, async (t) => {
  const { answer, requests, open, restart } = fixture(t);
  const app = await open();
  const thread = await create(app);
  const finish = Promise.withResolvers<Reply>();
  answer(() => finish.promise, "Second.", "Third.");
  await ok(app, "/send", { text: LONG, thread });
  await until("The request", () => requests.length === 1);
  assert.equal(await titleOf(app, thread), START);
  finish.resolve(fauxAssistantMessage("A plan."));
  await named(app, thread, SHORT);
  assert.equal(requests.length, 1, "no model is asked for the name");

  // It stays through later messages, a fresh context, the archive and restarts.
  await say(app, thread, `${LONG} Please compare that with a week by the sea.`);
  await ok(app, "/context", { action: "reset", thread });
  await ok(app, "/threads/update", { id: thread, archived: true });
  const next = await restart(app);
  assert.equal(await titleOf(next, thread), SHORT);
  await say(next, thread, "And now?");
  assert.equal(await titleOf(await restart(next), thread), SHORT);
  assert.equal(requests.length, 3);
});

test("open pages get the new name", options, async (t) => {
  const { answer, open } = fixture(t);
  const app = await open();
  const thread = await create(app);
  const response = await app.fetch(new Request("http://localhost/events?thread=main"));
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  answer("A plan.");
  await ok(app, "/send", { text: LONG, thread });
  let rest = "";
  for (let seen = false; !seen; ) {
    const { value, done } = await reader.read();
    assert.ok(!done, "the stream ended");
    const parts = (rest + decoder.decode(value, { stream: true })).split("\n\n");
    rest = parts.pop()!;
    seen = parts
      .map((part) => JSON.parse(part.slice("data: ".length)) as { type: string; threads?: ThreadView[] })
      .some(({ threads }) => threads?.some(({ id, title }) => id === thread && title === SHORT));
  }
  await reader.cancel();
});

test("a name the owner gives stays, also when it is given during the answer", options, async (t) => {
  const { answer, requests, open, restart } = fixture(t);
  const app = await open();
  const [before, during, same, racing] = [
    await create(app, "Mine"),
    await create(app),
    await create(app),
    await create(app),
  ];
  const all = [before, during, same, racing];
  const finish = Promise.withResolvers<void>();
  const reply = () => finish.promise.then(() => fauxAssistantMessage("A plan."));
  answer(...all.map(() => reply));
  for (const thread of all) await ok(app, "/send", { text: LONG, thread });
  await until("The requests", () => requests.length === all.length);

  await ok(app, "/threads/update", { id: during, title: "Parents" });
  // The same words, but chosen by the owner now.
  await ok(app, "/threads/update", { id: same, title: START });
  finish.resolve();
  await Promise.all([
    ok(app, "/threads/update", { id: racing, title: "Racing" }),
    ...all.map((thread) => idle(app, thread)),
  ]);
  const next = await restart(app);
  const titles = await Promise.all(all.map((thread) => titleOf(next, thread)));
  assert.deepEqual(titles, ["Mine", "Parents", START, "Racing"]);

  // Pinning is no naming.
  const pinned = await create(next);
  answer("A plan.");
  await ok(next, "/threads/update", { id: pinned, pinned: true });
  await say(next, pinned, LONG);
  await named(next, pinned, SHORT);
});

test("short messages, chats from before and the main chat keep their names", options, async (t) => {
  const { answer, open, restart } = fixture(t);
  const app = await open();
  const [short, old] = [await create(app), await create(app)];
  answer("Hi.", "A plan.", "Another plan.");
  await say(app, short, "Hey, can you help me with taxes?");
  await say(app, old, LONG);
  await named(app, old, SHORT);
  // As it was stored before names were made in two steps.
  await app.zorro.harness.commit(async (tx) => {
    const thread = (await tx.doc(Threads)).threads[old]!;
    thread.title = START;
    delete thread.auto;
  }, app.zorro.ctx);

  const next = await restart(app);
  await say(next, "main", LONG);
  answer("Yes.", "Yes.");
  for (const thread of [short, old]) await say(next, thread, "Go on");
  const last = await restart(next);
  assert.equal(await titleOf(last, short), "Hey, can you help me with taxes?");
  assert.equal(await titleOf(last, old), START);
  assert.equal(await titleOf(last, "main"), "Main chat");
});

test("a name that was still due when Zorro stopped is made at the next start", options, async (t) => {
  const { answer, open, restart } = fixture(t);
  const app = await open();
  const thread = await create(app);
  answer("A plan.");
  await say(app, thread, LONG);
  await named(app, thread, SHORT);
  // What is stored when it stops right after the reply.
  await app.zorro.harness.commit(async (tx) => {
    const stored = (await tx.doc(Threads)).threads[thread]!;
    stored.title = START;
    stored.auto!.provisional = true;
  }, app.zorro.ctx);
  await named(await restart(app), thread, SHORT);
});

test("hiding a message hides its name from Zorro, deleting takes it away", options, async (t) => {
  const { answer, open, restart } = fixture(t);
  const app = await open();
  const thread = await create(app);
  answer("A plan.", "Fine.");
  const [first] = await say(app, thread, LONG);
  await named(app, thread, SHORT);
  const later = (await say(app, thread, "Something else")).at(-2)!;
  assert.equal(await titleForZorro(app, thread), SHORT);

  const change = (id: string, action: string) => ok(app, "/messages/context", { thread, id, action });
  await change(later.id, "delete");
  assert.equal(await titleForZorro(app, thread), SHORT, "another message does not matter");
  assert.equal(await titleOf(app, thread), SHORT);
  await change(first!.id, "hide");
  assert.equal(await titleForZorro(app, thread), "");
  assert.equal(await titleOf(app, thread), SHORT, "the owner still sees a hidden message, and its name");
  await change(first!.id, "show");
  assert.equal(await titleForZorro(app, thread), SHORT);
  await change(first!.id, "delete");
  assert.equal(await titleForZorro(app, thread), "");
  assert.equal(await titleOf(app, thread), "");
  const next = await restart(app);
  assert.equal(await titleForZorro(next, thread), "");
  assert.equal(await titleOf(next, thread), "");

  // The start looks for names of deleted messages, and leaves what the owner chose, even in the same words.
  await ok(next, "/threads/update", { id: thread, title: "Walks" });
  const renamed = await restart(next);
  assert.equal(await titleForZorro(renamed, thread), "Walks");
  assert.equal(await titleOf(renamed, thread), "Walks");
  await ok(renamed, "/threads/update", { id: thread, title: SHORT });
  assert.equal(await titleOf(await restart(renamed), thread), SHORT);
});

test("a message deleted before its reply gives no new name, nor does a deleted chat", options, async (t) => {
  const { answer, requests, open, restart } = fixture(t);
  const app = await open();
  const [thread, gone] = [await create(app), await create(app)];
  const blocked = Promise.withResolvers<Reply>();
  answer(
    () => blocked.promise,
    () => blocked.promise,
  );
  for (const id of [thread, gone]) await ok(app, "/send", { text: LONG, thread: id });
  await until("The requests", () => requests.length === 2);
  await ok(app, "/threads/update", { id: gone, deleted: true });
  const [message] = (await ok(app, `/history?thread=${thread}`)).messages as ChatItem[];
  const deleting = ok(app, "/messages/context", { thread, id: message!.id, action: "delete", stop: true });
  await setTimeout(50);
  blocked.resolve(fauxAssistantMessage("Too late."));
  await deleting;
  assert.equal(await titleOf(app, thread), "");
  assert.equal(await titleForZorro(app, thread), "");

  // The next message gives the name, and nothing of the deleted one comes back.
  answer("Go ahead.");
  await say(app, thread, "Something else");
  const next = await restart(app);
  assert.equal(await titleOf(next, thread), "Something else");
  assert.equal(await titleForZorro(next, thread), "Something else");
  const listed = JSON.stringify(await ok(next, "/threads"));
  for (const stale of [START, SHORT]) assert.ok(!listed.includes(stale), stale);
  assert.equal(await titleOf(next, gone), undefined);
  const stored = (await next.zorro.harness.snapshot(Threads, next.zorro.ctx))!.threads[gone]!;
  assert.deepEqual([stored.title, stored.deleted], [START, true]);
});

test("attachments never name a chat", options, async (t) => {
  const { answer, requests, open, restart } = fixture(t);
  const app = await open();
  const upload = async () => {
    const content = "Please order the orchid inventory for the greenhouse. ".repeat(5);
    const path = `/media/upload?name=orchids.txt&type=text/plain&size=${content.length}`;
    const response = await app.fetch(
      new Request(`http://localhost${path}`, { method: "POST", body: content }),
    );
    return ((await response.json()) as { item: { id: string } }).item.id;
  };
  const [alone, together] = [await create(app), await create(app)];
  answer("Seen.", "Seen too.");
  await say(app, alone, "", { attachments: [await upload()] });
  await say(app, together, LONG, { attachments: [await upload()] });
  for (const request of requests) assert.match(request, /orchid inventory/);
  await named(app, together, SHORT);

  const next = await restart(app);
  assert.equal(await titleOf(next, alone), "");
  answer("Twelve.");
  await say(next, alone, "Count these");
  assert.equal(await titleOf(next, alone), "Count these");
});

test("a secret in the first message does not become the name", options, async (t) => {
  const { answer, open, restart } = fixture(t);
  const app = await open();
  const thread = await create(app);
  answer("Noted.", "Sure.");
  await say(app, thread, "My password is hunter22");
  assert.equal(await titleOf(app, thread), "");
  await say(app, thread, "Set up the guest wifi");
  assert.equal(await titleOf(await restart(app), thread), "Set up the guest wifi");
});
