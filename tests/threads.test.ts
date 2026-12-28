import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type Message,
} from "@earendil-works/pi-ai";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai/utils/transcript";
import type { ConversationId } from "@earendil-works/pi-durable";
import chat from "../plugins/chat/index.ts";
import type { MarksView, ThreadView } from "../plugins/chat/threads.ts";
import { Archive } from "../plugins/memory/archive.ts";
import memory from "../plugins/memory/index.ts";
import type { Config } from "../src/config.ts";
import { type ChatItem, history } from "../src/history.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";

type App = Awaited<ReturnType<typeof openZorro>>;
type Page = { messages: ChatItem[]; older: boolean; newer: boolean; marks: MarksView };
type Reply = ReturnType<typeof fauxAssistantMessage>;

function fixture(t: TestContext, plugins: Record<string, Plugin> = {}) {
  const home = mkdtempSync(join(tmpdir(), "zorro-threads-"));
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
  const answer = (...replies: (string | (() => Reply | Promise<Reply>))[]) =>
    faux.setResponses(
      replies.map((reply) => (...args: unknown[]) => {
        requests.push(JSON.stringify(args[0]));
        return typeof reply === "string" ? fauxAssistantMessage(reply) : reply();
      }),
    );
  const open = async () => {
    const app = await openZorro({ config, home, models, persona: "test", plugins: { chat, ...plugins } });
    apps.push(app);
    return app;
  };
  return { answer, requests, open, home };
}

const call = async (app: App, path: string, body?: object) =>
  app.fetch(new Request(`http://localhost${path}`, body && { method: "POST", body: JSON.stringify(body) }));
const ok = async (app: App, path: string, body?: object) => {
  const response = await call(app, path, body);
  const text = await response.text();
  assert.equal(response.status, 200, `${path}: ${text}`);
  return JSON.parse(text);
};
const conversation = async ({ zorro }: App, id = "main") =>
  id === "main" ? zorro.main : (await zorro.harness.conversation(Number(id) as ConversationId, zorro.ctx))!;
/** Sends a message and waits for the answer. Returns the thread's messages. */
const say = async (app: App, text: string, extra: { thread?: string; replyTo?: string } = {}) => {
  await ok(app, "/send", { text, ...extra });
  await (await conversation(app, extra.thread)).waitForIdle(app.zorro.ctx);
  return read(app, extra.thread);
};
const read = async (app: App, thread = "main", query = "") =>
  (await ok(app, `/history?thread=${thread}${query}`)) as Page;
const list = async (app: App) => (await ok(app, "/threads")).threads as ThreadView[];
const create = async (app: App, title?: string) => (await ok(app, "/threads", { title })).id as string;
const texts = (page: Page) => page.messages.map((message) => message.text);

test("threads keep their own transcript, follow the main chat's settings and run side by side", {
  timeout: 10_000,
}, async (t) => {
  const { answer, requests, open } = fixture(t);
  const app = await open();
  const { main, ctx } = app.zorro;
  await main.configure({ instructions: "Speak like a pirate." }, ctx);
  const [slow, quick] = [await create(app), await create(app, "Quick")];

  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<Reply>();
  answer(() => {
    started.resolve();
    return finish.promise;
  }, "Quick answer.");
  await ok(app, "/send", { text: "The password is plum", thread: slow });
  await started.promise;
  assert.deepEqual(texts(await say(app, "Hello", { thread: quick })), ["Hello", "Quick answer."]);
  const busy = new Map((await list(app)).map((thread) => [thread.id, thread.busy]));
  assert.deepEqual([busy.get(slow), busy.get(quick), busy.get("main")], [true, false, false]);
  finish.resolve(fauxAssistantMessage("Slow answer."));
  await (await conversation(app, slow)).waitForIdle(ctx);

  assert.match(requests[0]!, /plum/);
  assert.match(requests[1]!, /pirate/);
  assert.doesNotMatch(requests[1]!, /plum/);
  assert.deepEqual(texts(await read(app)), []);
  // Named after its first message, unless it has a name.
  const titles = new Map((await list(app)).map((thread) => [thread.id, thread.title]));
  assert.deepEqual([titles.get(slow), titles.get(quick)], ["The password is plum", "Quick"]);

  await main.configure({ instructions: "Speak like a poet." }, ctx);
  answer("Verse.");
  await say(app, "Again", { thread: quick });
  // Pi keeps earlier system updates in the transcript, so only the latest one and what they add up to count.
  const { messages } = JSON.parse(requests[2]!) as { messages: Message[] };
  const update = JSON.stringify(messages.findLast((message) => message.role === "system"));
  assert.match(update, /poet/);
  assert.doesNotMatch(update, /pirate/);
  const prompt = getCurrentSystemPrompt(messages);
  assert.match(prompt, /poet/);
  assert.doesNotMatch(prompt, /pirate/);
  assert.doesNotMatch(requests[2]!, /plum/);
  assert.deepEqual(texts(await read(app)), []);
});

test("closing waits until the work of a deleted thread has stopped", { timeout: 10_000 }, async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { answer, requests, open } = fixture(t);
  const app = await open();
  const thread = await create(app);
  const started = Promise.withResolvers<void>();
  const blocked = Promise.withResolvers<Reply>();
  answer(() => {
    started.resolve();
    return blocked.promise;
  });
  await ok(app, "/send", { text: "A long job", thread });
  await started.promise;
  await ok(app, "/threads/update", { id: thread, deleted: true });
  const closing = app.close();
  await setTimeout(50);
  blocked.resolve(fauxAssistantMessage("Too late."));
  await closing;
  const lines = log.mock.calls.map((call) => String(call.arguments[0]));
  assert.deepEqual(
    lines.filter((line) => line.includes("could not stop a deleted thread")),
    [],
  );

  // Nothing of it is left to run after a restart.
  const next = await open();
  await (await conversation(next, thread)).waitForIdle(next.zorro.ctx);
  assert.equal(requests.length, 1);
  assert.deepEqual(
    (await list(next)).map(({ id }) => id),
    ["main"],
  );
});

test("the page links to the owner's pages and hides those the server does not have", async () => {
  const read = (file: string) => readFileSync(new URL(`../app/public/${file}`, import.meta.url), "utf8");
  const nav = /<nav id="pages"[\s\S]*?<\/nav>/.exec(read("page.html"))![0];
  const links = Array.from(nav.matchAll(/href="([^"]+)"/g), ([, href]) => ({
    href: href!,
    hidden: false,
    getAttribute: () => href,
  }));
  const hrefs = links.map(({ href }) => href);
  for (const path of [
    "/desk",
    "/tasks",
    "/files",
    "/knowledge",
    "/workspace",
    "/computer",
    "/connections",
    "/channels",
    "/preferences",
    "/feedback",
  ])
    assert.ok(hrefs.includes(path), path);
  assert.equal(new Set(hrefs).size, hrefs.length);

  // Just enough of a page for nav.js to start.
  const element = () => {
    const listeners = new Map<string, () => void>();
    return {
      open: false,
      listeners,
      addEventListener: (type: string, listener: () => void) => void listeners.set(type, listener),
      querySelector: () => ({}),
    };
  };
  const elements = new Map<string, ReturnType<typeof element>>();
  const getElementById = (id: string) => {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id)!;
  };
  const missing = ["/feedback", "/channels"];
  const asked: string[] = [];
  runInNewContext(read("nav.js"), {
    document: {
      getElementById,
      addEventListener() {},
      querySelectorAll: (selector: string) => (selector === "#pages a" ? links : []),
    },
    window: { addEventListener() {} },
    setInterval() {},
    get: () => new Promise(() => {}),
    fetch: async (path: string) => {
      asked.push(path);
      if (path === "/files") throw new Error("offline");
      return new Response(null, { status: missing.includes(path) || path === "/actions" ? 404 : 200 });
    },
  });
  assert.deepEqual(asked, ["/actions"]);
  const more = getElementById("more");
  more.open = true;
  more.listeners.get("toggle")!();
  await setTimeout(0);
  assert.ok(!asked.includes("/desk"));
  assert.deepEqual(
    links.filter(({ hidden }) => hidden).map(({ href }) => href),
    ["/channels", "/feedback"],
  );
});

test("unread, pinned, archived and deleted threads survive a restart", { timeout: 10_000 }, async (t) => {
  const { answer, open } = fixture(t);
  const app = await open();
  const [a, b, gone] = [await create(app, "A"), await create(app, "B"), await create(app, "Gone")];
  answer("one", "two", "three");
  const { messages } = await say(app, "hey a", { thread: a });
  await say(app, "hey b", { thread: b });
  await say(app, "hey gone", { thread: gone });
  const unread = async (app: App) =>
    Object.fromEntries((await list(app)).map((thread) => [thread.id, thread.unread]));
  assert.deepEqual(await unread(app), { main: 0, [a]: 1, [b]: 1, [gone]: 1 });
  await ok(app, "/threads/read", { id: a, through: messages.at(-1)!.id });
  await ok(app, "/threads/update", { id: a, pinned: true });
  await ok(app, "/threads/update", { id: b, archived: true });
  await ok(app, "/threads/update", { id: gone, deleted: true });
  await app.close();

  const next = await open();
  const threads = await list(next);
  assert.deepEqual(
    threads.map(({ id, pinned, archived, unread }) => ({ id, pinned, archived, unread })),
    [
      { id: "main", pinned: false, archived: false, unread: 0 },
      { id: a, pinned: true, archived: false, unread: 0 },
      { id: b, pinned: false, archived: true, unread: 1 },
    ],
  );
  assert.equal((await call(next, `/history?thread=${gone}`)).status, 404);
  assert.equal((await call(next, "/send", { text: "hey", thread: gone })).status, 404);
  assert.equal((await call(next, "/threads/update", { id: "main", deleted: true })).status, 400);
  assert.deepEqual((await ok(next, "/search?q=hey%20gone")).results, []);

  await ok(next, "/threads/read", { id: a, unread: true });
  assert.equal((await unread(next))[a], 1);
  await ok(next, "/threads/update", { id: b, archived: false });
  assert.equal((await list(next)).find(({ id }) => id === b)!.archived, false);
  assert.deepEqual(texts(await read(next, b)), ["hey b", "two"]);
});

test("search finds an old message, and history can be read around it in both directions", async (t) => {
  const { open } = fixture(t);
  const app = await open();
  const { main, ctx } = app.zorro;
  const thread = await create(app);
  for (let i = 1; i <= 90; i++)
    await (
      await main.submit(
        { type: "write", entry: { kind: "zorro.nudge", data: { text: `Note ${i} on tides`, at: i } } },
        ctx,
      )
    ).wait(ctx);
  await (
    await (
      await conversation(app, thread)
    ).submit(
      { type: "write", entry: { kind: "zorro.nudge", data: { text: "Tides elsewhere", at: 91 } } },
      ctx,
    )
  ).wait(ctx);

  const { results } = await ok(app, "/search?q=TIDES%20note%2017");
  assert.equal(results.length, 1);
  assert.equal(results[0].thread, "main");
  const first = await ok(app, "/search?q=tides");
  assert.equal(first.results[0].thread, thread);
  assert.equal(first.more, true);
  const second = await ok(app, `/search?q=tides&before=${first.results.at(-1).id}`);
  assert.equal(second.results[0].text, "Note 61 on tides");
  assert.equal((await ok(app, "/search?q=elsewhere&thread=main")).results.length, 0);

  const around = await read(app, "main", `&around=${results[0].id}&limit=10`);
  assert.deepEqual(
    texts(around),
    Array.from({ length: 10 }, (_, i) => `Note ${13 + i} on tides`),
  );
  assert.deepEqual([around.older, around.newer], [true, true]);
  const before = await read(app, "main", `&before=${around.messages[0]!.id}`);
  assert.equal(texts(before).at(-1), "Note 12 on tides");
  assert.deepEqual([before.messages.length, before.older], [12, false]);
  const after = await read(app, "main", `&after=${around.messages.at(-1)!.id}&limit=68`);
  assert.equal(texts(after)[0], "Note 23 on tides");
  assert.deepEqual([after.messages.length, after.newer], [68, false]);
  assert.equal((await call(app, "/history?before=x")).status, 400);
});

test("the agent sees replies, the current reaction and ticked items", { timeout: 10_000 }, async (t) => {
  const { answer, requests, open } = fixture(t);
  const app = await open();
  answer("- [ ] Milk\n- [ ] Eggs", "Done.");
  const { messages } = await say(app, "Shopping list");
  const { id } = messages.at(-1)!;
  await ok(app, "/messages/react", { id, emoji: "👍" });
  await ok(app, "/messages/react", { id, emoji: "🎉" });
  await ok(app, "/messages/check", { id, index: 0, checked: true });
  await ok(app, "/messages/check", { id, index: 1, checked: true });
  await ok(app, "/messages/check", { id, index: 0, checked: false });
  const page = await say(app, "This one", { replyTo: messages[0]!.id });

  const [, request] = requests;
  assert.match(request!, /reacted 🎉/);
  assert.doesNotMatch(request!, /👍/);
  assert.match(request!, /ticked \\"Eggs\\"/);
  assert.doesNotMatch(request!, /ticked \\"Milk\\"/);
  assert.match(request!, /In reply to their own message: \\"Shopping list\\"/);
  assert.deepEqual(page.marks, {
    deleted: [],
    hidden: [],
    reactions: { [id]: "🎉" },
    checks: { [id]: { 0: false, 1: true } },
  });
  const sent = page.messages.find((message) => message.text === "This one")!;
  assert.deepEqual("replyTo" in sent && sent.replyTo, {
    id: messages[0]!.id,
    role: "owner",
    text: "Shopping list",
  });
  assert.equal((await call(app, "/messages/react", { id, emoji: "<b>" })).status, 400);
  assert.equal((await call(app, "/messages/check", { id, index: 2, checked: true })).status, 404);
});

test("a deleted turn leaves the chat, later requests and whatever quoted it", {
  timeout: 10_000,
}, async (t) => {
  const { answer, requests, open } = fixture(t);
  const app = await open();
  const { main, ctx } = app.zorro;
  answer("Plum it is.", "Sure.", "Clean.");
  const { messages } = await say(app, "The password is plum");
  await ok(app, "/messages/react", { id: messages[0]!.id, emoji: "👍" });
  await say(app, "Remember this", { replyTo: messages[0]!.id });
  assert.match(requests[1]!, /plum/i);
  await ok(app, "/messages/context", { id: messages[0]!.id, action: "delete", turn: true });

  const page = await say(app, "What do you know?");
  assert.doesNotMatch(requests[2]!, /plum/i);
  assert.match(requests[2]!, /Remember this/);
  assert.deepEqual(texts(page), ["Remember this", "Sure.", "What do you know?", "Clean."]);
  assert.doesNotMatch(JSON.stringify(page), /plum/i);
  assert.deepEqual(
    (await history(main, ctx, 20)).map((message) => message.text),
    texts(page),
  );
  assert.deepEqual((await ok(app, "/search?q=plum")).results, []);
});

test("a hidden message stays in the chat and can be shown to the agent again", {
  timeout: 10_000,
}, async (t) => {
  const { answer, requests, open } = fixture(t);
  const app = await open();
  answer("Noted.", "First.", "Second.");
  const { messages } = await say(app, "The colour is teal");
  const { id } = messages[0]!;
  await ok(app, "/messages/context", { id, action: "hide" });
  const hidden = await say(app, "And now?");
  assert.doesNotMatch(requests[1]!, /teal/);
  assert.equal(texts(hidden)[0], "The colour is teal");
  assert.deepEqual(hidden.marks.hidden, [id]);
  assert.equal((await call(app, "/messages/react", { id, emoji: "👍" })).status, 409);
  await ok(app, "/messages/context", { id, action: "show" });
  const shown = await say(app, "And then?");
  assert.match(requests[2]!, /teal/);
  assert.deepEqual(shown.marks.hidden, []);
});

test("deleting a message drops the summary that was made from it", { timeout: 10_000 }, async (t) => {
  const { answer, requests, open } = fixture(t);
  const app = await open();
  await app.zorro.main.configure({ compaction: { keepRecentTokens: 1 } }, app.zorro.ctx);
  answer("Noted.", "A longer second answer.", "The password is plum.", "Yes.", "No.");
  const { messages } = await say(app, "The password is plum");
  await say(app, "Second question");
  assert.deepEqual(await ok(app, "/context", { action: "compact" }), { ok: true, compacted: true });
  const page = await say(app, "Still there?");
  assert.match(requests[3]!, /plum/);
  assert.deepEqual(
    page.messages.map((message) => message.role),
    ["owner", "zorro", "owner", "zorro", "note", "owner", "zorro"],
  );
  await ok(app, "/messages/context", { id: messages[0]!.id, action: "delete" });
  await say(app, "And now?");
  assert.doesNotMatch(requests[4]!, /plum/);
  assert.match(requests[4]!, /Still there/);
});

test("a fresh context keeps the visible history", { timeout: 10_000 }, async (t) => {
  const { answer, requests, open } = fixture(t);
  const app = await open();
  answer("Noted.", "Fresh.");
  await say(app, "The colour is teal");
  await ok(app, "/context", { action: "reset", note: "We talk about boats." });
  const page = await say(app, "Go on");
  assert.doesNotMatch(requests[1]!, /teal/);
  assert.match(requests[1]!, /We talk about boats/);
  assert.deepEqual(
    page.messages.map((message) => message.role),
    ["owner", "zorro", "note", "owner", "zorro"],
  );
});

test("deleting while the agent works asks to stop it first", { timeout: 10_000 }, async (t) => {
  const { answer, open } = fixture(t);
  const app = await open();
  const started = Promise.withResolvers<void>();
  const blocked = Promise.withResolvers<Reply>();
  answer(() => {
    started.resolve();
    return blocked.promise;
  });
  await ok(app, "/send", { text: "The password is plum" });
  await started.promise;
  const { id } = (await read(app)).messages[0]!;
  assert.equal((await call(app, "/messages/context", { id, action: "delete" })).status, 409);
  const deleting = call(app, "/messages/context", { id, action: "delete", turn: true, stop: true });
  await setTimeout(50);
  blocked.resolve(fauxAssistantMessage("Too late."));
  assert.equal((await deleting).status, 200);
  assert.deepEqual(texts(await read(app)), []);
});

test("a stream carries its own thread, marks and the thread list", { timeout: 10_000 }, async (t) => {
  const { answer, open } = fixture(t);
  const app = await open();
  const thread = await create(app);
  const response = await call(app, `/events?thread=${thread}`);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const events: { type: string; [key: string]: unknown }[] = [];
  let rest = "";
  const until = async (test: (event: (typeof events)[number]) => boolean) => {
    for (;;) {
      const found = events.find(test);
      if (found) return found;
      const { value, done } = await reader.read();
      assert.ok(!done, "the stream ended");
      const parts = (rest + decoder.decode(value, { stream: true })).split("\n\n");
      rest = parts.pop()!;
      events.push(...parts.map((part) => JSON.parse(part.slice("data: ".length))));
    }
  };
  answer("In main.", "In the thread.");
  await say(app, "To main");
  const page = await say(app, "To the thread", { thread });
  await until((event) => JSON.stringify(event).includes("In the thread."));
  const sent = events.filter((event) => event.type === "message") as unknown as { message: ChatItem }[];
  assert.ok(!sent.some(({ message }) => message.text === "In main."));
  assert.equal(events[0]!.type, "history");
  await until(
    (event) =>
      event.type === "threads" &&
      (event.threads as ThreadView[]).some((view) => view.id === thread && view.unread === 1),
  );
  const { id } = page.messages.at(-1)!;
  await ok(app, "/messages/react", { thread, id, emoji: "👍" });
  await until((event) => event.type === "marks" && (event.marks as MarksView).reactions[id] === "👍");
  await reader.cancel();
  assert.equal((await call(app, "/events?thread=999999")).status, 404);
});

/** When the owner said what `remember` stores. */
const SAID = Date.UTC(2026, 4, 3, 12);

/** Waits for something that takes a moment after the start, and fails when it takes two seconds. */
async function until(what: string, holds: () => unknown) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (await holds()) return;
    await setTimeout(10);
  }
  assert.fail(`${what} took too long`);
}

/**
 * The chat with the real memory plugin on a temporary home that already holds `known`. Facts go straight into the
 * plugin's own archive, because no model is configured that could learn them.
 */
async function withMemory(t: TestContext, ...known: string[]) {
  const archives: Archive[] = [];
  const { open: openArchive, records: readRecords } = Archive.prototype;
  t.mock.method(Archive.prototype, "open", async function (this: Archive) {
    await openArchive.call(this);
    archives.push(this);
  });
  // The archive is also read for the standing pages, and to check that recalled facts still hold. Only a search weighs
  // the evidence of the facts it finds, so that tells a search from those.
  const searches: Set<string>[] = [];
  t.mock.method(Archive.prototype, "records", async function (this: Archive) {
    const hits = new Set<string>();
    return (await readRecords.call(this)).map((item) => ({
      ...item,
      get evidence() {
        if (!hits.size) searches.push(hits);
        hits.add(item.text);
        return item.evidence;
      },
    }));
  });
  const { answer, requests, open, home } = fixture(t, { memory });

  const remember = (...facts: string[]) => {
    const document = `owner-${randomUUID()}`;
    return archives.at(-1)!.append(
      document,
      facts.map((text) => ({
        text,
        kind: "fact",
        salience: "normal",
        confidence: 1,
        quote: `In my words: ${text}`,
        evidence: [document],
      })),
      SAID,
    );
  };
  const start = async (fact: string) => {
    const app = await open();
    await until("Recall", () => app.zorro.services.recall!(fact));
    return app;
  };
  const app = await open();
  await until("Opening the archive", () => archives.length);
  await remember(...known);
  await until("Recall", () => app.zorro.services.recall!(known[0]!));
  /** The facts that each search found meanwhile. */
  const searched = async (run: () => Promise<unknown>) => {
    const before = searches.length;
    await run();
    return searches.slice(before).map((hits) => [...hits]);
  };
  return { app, answer, requests, home, remember, start, searched };
}

/** What memory added to the owner's messages in a request to the model. */
const recalled = (request: string) =>
  (JSON.parse(request) as { messages: Message[] }).messages
    .flatMap(({ role, content }) => {
      if (role !== "user") return [];
      if (typeof content === "string") return [content];
      return content.flatMap((part) => (part.type === "text" ? [part.text] : []));
    })
    .flatMap((text) => Array.from(text.matchAll(/<memory>\n([\s\S]*?)\n<\/memory>/g), ([, found]) => found!));

test("the main chat and threads recall long-term memory once per message", { timeout: 10_000 }, async (t) => {
  const { app, answer, requests, remember } = await withMemory(
    t,
    "Owner likes to drink green tea",
    "Owner checks the backup every Friday",
  );
  const { main, message, ctx } = app.zorro;
  const thread = await create(app);
  const search = () =>
    fauxAssistantMessage(fauxToolCall("memory_search", { query: "drinks" }), { stopReason: "toolUse" });
  // Something new is learned during the run. A search finds it, and the memory of this message stays as it was.
  answer(async () => {
    await remember("Owner must not drink coffee after noon");
    return search();
  }, "Tea.");
  await say(app, "What should I drink?", { thread });
  assert.equal(requests.length, 2);
  const [first, second] = requests.map(recalled);
  assert.equal(first!.length, 1);
  assert.match(first![0]!, /^- .*green tea/);
  assert.doesNotMatch(first![0]!, /coffee|backup/);
  assert.deepEqual(second, first);
  assert.match(requests[1]!, /must not drink coffee/);

  // The next message has a lookup of its own. What else arrives during its run neither starts one nor takes it away.
  assert.match(await app.zorro.services.recall!("The backup finished."), /every Friday/);
  answer(async () => {
    await main.submit({ ...message("The backup finished.", "schedule"), whenBusy: "steer" }, ctx);
    return search();
  }, "Tea again.");
  await say(app, "And what can I drink tonight?");
  assert.equal(requests.length, 4);
  assert.match(requests[3]!, /The backup finished/);
  const [third, fourth] = requests.slice(2).map(recalled);
  assert.equal(third!.length, 1);
  assert.match(third![0]!, /green tea/);
  assert.match(third![0]!, /must not drink coffee/);
  assert.doesNotMatch(third![0]!, /backup/);
  assert.deepEqual(fourth, third);
  assert.deepEqual(
    (await app.zorro.services.threads!()).map(({ id }) => id),
    [main.id, Number(thread)],
  );
});

test("recall searches for the owner's own words, without quotes and attachments", {
  timeout: 10_000,
}, async (t) => {
  const { app, answer, requests } = await withMemory(
    t,
    "Owner's boat is teal",
    "Owner keeps an orchid inventory",
    "Owner wants people to summarise in three points",
  );
  const { recall } = app.zorro.services;
  assert.match(await recall!("orchid inventory"), /orchid/);
  const thread = await create(app);
  answer("Noted.", "Done.");
  const { messages } = await say(app, "The boat is teal", { thread });
  const content = "orchid inventory";
  const upload = await app.fetch(
    new Request(`http://localhost/media/upload?name=list.txt&type=text/plain&size=${content.length}`, {
      method: "POST",
      body: content,
    }),
  );
  const { item } = (await upload.json()) as { item: { id: string } };
  const text = "Summarise this";
  await ok(app, "/send", { text, thread, replyTo: messages[0]!.id, attachments: [item.id] });
  await (await conversation(app, thread)).waitForIdle(app.zorro.ctx);
  assert.match(requests[1]!, /orchid inventory/);
  assert.match(requests[1]!, /In reply to their own message/);
  const [boat, summary] = requests.map(recalled);
  assert.equal(boat!.length, 1);
  assert.match(boat![0]!, /boat is teal/);
  // The quoted message and the attachment would have found the other two.
  assert.equal(summary!.length, 1);
  assert.match(summary![0]!, /three points/);
  assert.doesNotMatch(summary![0]!, /boat|orchid/);
});

test("a repeated request looks up no memory and asks the model nothing", { timeout: 10_000 }, async (t) => {
  const fact = "Owner likes to drink green tea";
  const { app, answer, requests, searched } = await withMemory(t, fact);
  const thread = await create(app);
  // A second answer is ready, so a second request to the model would show.
  answer("Tea.", "Tea again.");
  const request = { text: "What should I drink?", thread, id: "drink" };
  const conversationOf = await conversation(app, thread);
  const both = await searched(async () => {
    await Promise.all([ok(app, "/send", request), ok(app, "/send", request)]);
    await conversationOf.waitForIdle(app.zorro.ctx);
  });
  assert.deepEqual(both, [[fact]]);
  const again = await searched(async () => {
    await ok(app, "/send", request);
    await conversationOf.waitForIdle(app.zorro.ctx);
  });
  assert.deepEqual(again, []);
  assert.equal(requests.length, 1);
  assert.equal(recalled(requests[0]!).length, 1);
  assert.match(recalled(requests[0]!)[0]!, /green tea/);
  assert.deepEqual(texts(await read(app, thread)), ["What should I drink?", "Tea."]);
});

test("nothing is recalled for secrets, opt-outs, pasted text, other input or other conversations", {
  timeout: 10_000,
}, async (t) => {
  // Every message below has a fact that its words find, as this shows first.
  const facts = {
    "password manager": "Owner uses a password manager",
    party: "Owner is planning a party in June",
    golf: "Owner loves golf",
    wifi: "Owner has slow wifi at home",
    tulip: "Owner grows tulips",
    calendar: "Owner keeps a paper calendar",
    "sort the files": "Owner sorts files by year",
  };
  const { app, answer, requests, searched } = await withMemory(t, ...Object.values(facts));
  const { main, message, ctx, config, services } = app.zorro;
  for (const [query, fact] of Object.entries(facts))
    assert.deepEqual(await searched(() => services.recall!(query)), [[fact]], query);

  /** Sends one message, which has to reach the model without a search and without any of the facts. */
  const hidden = async (text: string, send: () => Promise<unknown>) => {
    requests.length = 0;
    assert.deepEqual(await searched(send), [], text);
    assert.equal(requests.length, 1, text);
    const [request] = requests;
    assert.ok(request!.includes(text), text);
    assert.deepEqual(recalled(request!), [], text);
    for (const fact of Object.values(facts)) assert.ok(!request!.includes(fact), `${text}: ${fact}`);
  };
  const thread = await create(app);
  answer("Ok.", "Ok.", "Ok.", "What is the password?", "Ok.", "Ok.", "Ok.");
  for (const text of [
    "My password is hunter22",
    "Don't remember this: I am planning a party",
    "> The owner loves golf",
  ])
    await hidden(text, () => say(app, text, { thread }));

  // An ordinary message in the same thread does get its fact, so what hides the others is what they say.
  requests.length = 0;
  assert.deepEqual(await searched(() => say(app, "Open the wifi page", { thread })), [[facts.wifi]]);
  assert.equal(requests.length, 1);
  assert.equal(recalled(requests[0]!).length, 1);
  assert.match(recalled(requests[0]!)[0]!, /^- Owner has slow wifi at home/);

  // The model just asked for the password, so a single word is likely the answer.
  await hidden("tulip", () => say(app, "tulip", { thread }));
  await hidden("Review the calendar.", async () =>
    (await main.submit(message("Review the calendar.", "schedule"), ctx)).wait(ctx),
  );
  const [provider, modelId] = config.model.split("/") as [string, string];
  const work = await app.zorro.conversation("work", { model: { provider, modelId } });
  await hidden("Sort the files.", async () =>
    (await work.submit(message("Sort the files.", "owner"), ctx)).wait(ctx),
  );
});

test("memory is read back from Markdown after a restart, and a forgotten fact stays away", {
  timeout: 10_000,
}, async (t) => {
  const { app, answer, requests, home, remember, start } = await withMemory(t, "Owner plays the cello");
  const [golf] = await remember("Owner plays golf on Sunday");
  // The source keeps the owner's own words next to the fact.
  const source = readFileSync(join(home, "memory", "2026-05-03.md"), "utf8");
  assert.match(source, /In my words: Owner plays the cello/);
  assert.match(source, /In my words: Owner plays golf on Sunday/);
  await app.close();

  const next = await start("cello");
  answer("Both.", "The cello.", "Still the cello.");
  const thread = await create(next);
  const question = "What do I play?";
  await say(next, question, { thread });
  assert.match(recalled(requests[0]!).join(), /cello/);
  assert.match(recalled(requests[0]!).join(), /golf/);

  await ok(next, "/knowledge/forget", { ids: [golf!.id], confirm: true });
  await say(next, question, { thread });
  assert.match(recalled(requests[1]!).join(), /cello/);
  assert.doesNotMatch(requests[1]!, /golf/);
  await next.close();

  const last = await start("cello");
  await say(last, question, { thread });
  assert.match(recalled(requests[2]!).join(), /cello/);
  assert.doesNotMatch(requests[2]!, /golf/);
});

test("malformed requests are refused", async (t) => {
  const { open } = fixture(t);
  const app = await open();
  for (const [path, body] of [
    ["/send", { text: "x", attachments: "file" }],
    ["/send", { text: "x", replyTo: 5 }],
    ["/send", { text: " " }],
    ["/threads/update", { id: "main", title: "x" }],
    ["/threads/read", { id: "main" }],
    ["/context", { action: "burn" }],
    ["/messages/context", { id: "1", action: "burn" }],
    ["/messages/check", { id: "1", index: -1, checked: true }],
  ] as const)
    assert.equal((await call(app, path, body)).status, 400, path);
  assert.equal((await call(app, "/send", { text: "x", thread: "__proto__" })).status, 404);
  assert.equal((await call(app, "/messages/react", { id: "999999", emoji: "👍" })).status, 404);
});
