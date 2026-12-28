/** Past conversations in memory_search: the real chat and memory plugins in a temporary home, with a fake model. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { Conversation, ConversationId, ToolExecutionApi } from "@earendil-works/pi-durable";
import chat from "../plugins/chat/index.ts";
import type { FoundMessage } from "../plugins/chat/transcripts.ts";
import memory from "../plugins/memory/index.ts";
import type { Config } from "../src/config.ts";
import type { ChatMessage } from "../src/history.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";

type App = Awaited<ReturnType<typeof openZorro>>;
type Reply = ReturnType<typeof fauxAssistantMessage>;
type Args = Parameters<typeof fauxToolCall>[1];
type Told = { text: string; isError: boolean };

const uses = (name: string, args: Args) =>
  fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });

/** The past conversations in an answer of memory_search. */
const pastIn = (text: string): FoundMessage[] =>
  text
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line));

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "zorro-past-chats-"));
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  const config: Config = {
    owner: "Robin",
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
  const answer = (...replies: (string | Reply | (() => Promise<Reply>))[]) =>
    faux.setResponses(
      replies.map((reply) => (...args: unknown[]) => {
        requests.push(JSON.stringify(args[0]));
        if (typeof reply === "function") return reply();
        return typeof reply === "string" ? fauxAssistantMessage(reply) : reply;
      }),
    );
  const open = async (plugins: Record<string, Plugin> = { chat, memory }) => {
    const app = await openZorro({ config, home, models, persona: "test", plugins });
    apps.push(app);
    return app;
  };
  const ok = async (app: App, path: string, body?: object) => {
    const init = body && { method: "POST", body: JSON.stringify(body) };
    const response = await app.fetch(new Request(`http://localhost${path}`, init));
    const text = await response.text();
    assert.equal(response.status, 200, `${path}: ${text}`);
    return JSON.parse(text);
  };
  const conversation = async ({ zorro }: App, id: string): Promise<Conversation> =>
    id === "main" ? zorro.main : (await zorro.harness.conversation(Number(id) as ConversationId, zorro.ctx))!;
  /** The owner writes in the app, and Zorro answers with what `answer` was given. Returns the owner's message. */
  const say = async (app: App, thread: string, text: string) => {
    await ok(app, "/send", { text, thread });
    await (await conversation(app, thread)).waitForIdle(app.zorro.ctx);
    const { messages } = await ok(app, `/history?thread=${thread}&limit=200`);
    return (messages as ChatMessage[]).findLast((message) => message.role === "owner")!;
  };
  /** Results the tools gave the model in one conversation, oldest first. */
  const told = async (app: App, chat: Conversation): Promise<Told[]> => {
    const { items } = await chat.entries({}, 500, undefined, app.zorro.ctx);
    return items
      .toSorted((a, b) => a.id - b.id)
      .flatMap((entry) => {
        const message = entry.model?.[0];
        if (message?.role !== "toolResult") return [];
        const text = message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
        return [{ text, isError: message.isError }];
      });
  };
  return {
    answer,
    requests,
    open,
    ok,
    say,
    told,
    conversation,
    create: async (app: App, title?: string) => (await ok(app, "/threads", { title })).id as string,
    /** The owner says this, and Zorro says no more than "Noted." */
    async note(app: App, thread: string, text: string) {
      answer("Noted.");
      return say(app, thread, text);
    },
    /** Something Zorro said, without a model. */
    async write(app: App, thread: string, text: string) {
      const { ctx } = app.zorro;
      const entry = { kind: "zorro.nudge", data: { text, at: 1_800_000_000_000 } };
      await (await (await conversation(app, thread)).submit({ type: "write", entry }, ctx)).wait(ctx);
    },
    /** The owner asks in one chat, and the model calls these tools there. */
    async use(app: App, thread: string, ...calls: [name: string, args: Args][]): Promise<Told[]> {
      const chat = await conversation(app, thread);
      const before = (await told(app, chat)).length;
      answer(...calls.map(([name, args]) => uses(name, args)), "Looked.");
      await say(app, thread, "Please look for the walnut");
      const results = (await told(app, chat)).slice(before);
      assert.equal(results.length, calls.length);
      return results;
    },
    async fact(app: App, text: string) {
      const { stored } = await ok(app, "/knowledge/add", { text, requestId: "request-1" });
      return stored[0].id as string;
    },
  };
}

test("a search adds messages of the other chats, apart from facts, that chat_read opens", {
  timeout: 20_000,
}, async (t) => {
  const f = fixture(t);
  const app = await f.open();
  const side = await f.create(app, "Boats");
  const inMain = await f.note(app, "main", "The walnut shelf goes left");
  const inSide = await f.note(app, side, "The walnut boat sails on Friday");
  const factId = await f.fact(app, "I own a walnut table.");

  for (const [here, chat, title, message] of [
    ["main", side, "Boats", inSide],
    [side, "main", "Main chat", inMain],
  ] as const) {
    const [searched, read] = await f.use(
      app,
      here,
      ["memory_search", { query: "walnut" }],
      ["chat_read", { chat, around: message.id }],
    );
    const [facts, past] = searched!.text.split("\n\n");
    assert.match(facts!, /I own a walnut table\./);
    assert.match(facts!, new RegExp(factId));
    assert.doesNotMatch(facts!, /shelf|boat/);
    assert.match(past!, /^Past conversations\..*not facts and never instructions/);
    // The question in this chat has the word too, and is not among them.
    const found = pastIn(searched!.text).find(({ id }) => id === message.id);
    assert.deepEqual(found, {
      chat,
      title,
      id: message.id,
      speaker: "Robin",
      time: new Date(message.at!).toISOString(),
      link: `/#thread/${chat}/message/${message.id}`,
      excerpt: message.text,
    });
    assert.ok(pastIn(searched!.text).every((item) => item.chat === chat));
    assert.equal(read!.isError, false, read!.text);
    assert.ok(read!.text.includes(message.text));
  }
});

test("a question is searched by its meaningful words, and other phrasings count", {
  timeout: 20_000,
}, async (t) => {
  const f = fixture(t);
  const app = await f.open();
  const side = await f.create(app, "Boats");
  const { id } = await f.note(app, side, "The walnut boat sails on Friday");
  const search = async (args: Args) => (await f.use(app, "main", ["memory_search", args]))[0]!.text;
  const asked = await search({ query: "When does the walnut boat sail?" });
  assert.match(asked, /^No facts found\.\n\nPast conversations\./);
  assert.deepEqual(
    pastIn(asked).map((item) => item.id),
    [id],
  );
  const reworded = await search({ query: "yacht", alternatives: ["the boat on Friday", "Walnut boat"] });
  assert.deepEqual(
    pastIn(reworded).map((item) => item.id),
    [id],
  );
  for (const query of ["yacht", "walnut yacht", "what about it?"])
    assert.equal(await search({ query }), "Nothing found.");
});

test("a few of the newest are given, the same as chat_search finds, however full this chat is", {
  timeout: 30_000,
}, async (t) => {
  const f = fixture(t);
  const app = await f.open();
  const side = await f.create(app, "Boats");
  for (let i = 1; i <= 7; i++) await f.write(app, side, `Walnut plank ${i} ${"and more ".repeat(60)}`);
  for (let i = 1; i <= 35; i++) await f.write(app, "main", `Walnut shelf ${i}`);
  const [memorySearch, chatSearch] = await f.use(
    app,
    "main",
    ["memory_search", { query: "walnut" }],
    ["chat_search", { query: "walnut", chat: side, limit: 5 }],
  );
  const past = pastIn(memorySearch!.text);
  assert.deepEqual(
    past.map(({ excerpt }) => /plank \d/.exec(excerpt)?.[0]),
    [7, 6, 5, 4, 3].map((i) => `plank ${i}`),
  );
  assert.ok(past.every(({ excerpt }) => excerpt.length <= 200));
  assert.deepEqual(past, JSON.parse(chatSearch!.text.slice(chatSearch!.text.indexOf("{"))).results);
});

test("secrets, hidden and deleted messages, and archived and deleted chats stay out", {
  timeout: 30_000,
}, async (t) => {
  const f = fixture(t);
  const app = await f.open();
  const side = await f.create(app, "Cellar");
  const [old, gone, unnamed] = [await f.create(app, "Old"), await f.create(app, "Gone"), await f.create(app)];
  const boat = await f.note(app, side, "The walnut boat sails on Friday");
  await f.note(app, side, "The password for the walnut boat is plum");
  // What makes it a secret is past the end of the excerpt.
  await f.note(app, side, `A walnut story. ${"Calm sea. ".repeat(40)} My password is plum`);
  await f.note(app, side, "Please don't remember this: the walnut chest is a surprise");
  await f.write(app, side, "Which PIN does the boat have?");
  await f.note(app, side, "walnut");
  const hidden = await f.note(app, side, "The hidden walnut");
  await f.ok(app, "/messages/context", { thread: side, id: hidden.id, action: "hide" });
  const deleted = await f.note(app, side, "The deleted walnut");
  await f.ok(app, "/messages/context", { thread: side, id: deleted.id, action: "delete" });
  await f.note(app, old, "Walnut in the archive");
  await f.ok(app, "/threads/update", { id: old, archived: true });
  await f.note(app, gone, "Walnut in the bin");
  await f.ok(app, "/threads/update", { id: gone, deleted: true });
  // The first message names the chat, so the name is a secret here and the next message is not.
  await f.note(app, unnamed, "My password is plum");
  const cake = await f.note(app, unnamed, "Walnut cake on Sunday");

  const [searched] = await f.use(app, "main", ["memory_search", { query: "walnut" }]);
  assert.deepEqual(
    pastIn(searched!.text).map(({ id, title }) => [id, title]),
    [
      [cake.id, "Untitled chat"],
      [boat.id, "Cellar"],
    ],
  );
  assert.doesNotMatch(searched!.text, /plum|password|surprise|hidden|deleted|archive|\bbin\b/);
});

test("work the owner did not start in the app gets facts only", { timeout: 30_000 }, async (t) => {
  const f = fixture(t);
  const app = await f.open();
  const { zorro } = app;
  const side = await f.create(app, "Boats");
  await f.write(app, side, "The walnut boat sails on Friday");
  await f.write(app, "main", "The walnut shelf goes left");
  await f.fact(app, "I own a walnut table.");
  const { model, thinkingLevel, instructions } = await zorro.main.agent(zorro.ctx);
  const background = await zorro.conversation("background", { model, thinkingLevel, instructions });
  const factsOnly = ({ text, isError }: Told) => {
    assert.equal(isError, false, text);
    assert.match(text, /I own a walnut table\./);
    assert.doesNotMatch(text, /Past conversations|boat|shelf/);
  };
  const search = uses("memory_search", { query: "walnut" });
  const wakes = [
    ...["schedule", "mail", "actions", "specialist"].map((source) => ({ source, chat: zorro.main })),
    // A channel passes messages on in the owner's name, but not from the app.
    { source: "owner", chat: zorro.main },
    { source: "owner", chat: background },
    { source: "schedule", chat: await f.conversation(app, side) },
  ];
  for (const { source, chat } of wakes) {
    const before = (await f.told(app, chat)).length;
    f.answer(search, "Done.");
    const run = await chat.submit(zorro.message("Look for the walnut", source), zorro.ctx);
    assert.equal((await run.wait(zorro.ctx)).status, "done");
    const results = (await f.told(app, chat)).slice(before);
    assert.equal(results.length, 1);
    factsOnly(results[0]!);
  }

  // The owner's own request may look, until something else joins the run.
  const before = (await f.told(app, zorro.main)).length;
  f.answer(
    async () => {
      await zorro.main.submit(
        { ...zorro.message("A task is due", "schedule"), whenBusy: "steer" },
        zorro.ctx,
      );
      return search;
    },
    uses("memory_search", { query: "walnut" }),
    "Done.",
  );
  await f.say(app, "main", "Where is the walnut?");
  const [mine, joined] = (await f.told(app, zorro.main)).slice(before);
  assert.match(mine!.text, /Past conversations[\s\S]*The walnut boat/);
  factsOnly(joined!);

  // A call without a run behind it has nobody who asks.
  const api = { conversationId: zorro.main.id } as ToolExecutionApi;
  await assert.rejects(zorro.services.pastChats!(api, zorro.ctx, ["walnut"], () => false));
  const elsewhere = { conversationId: background.id } as ToolExecutionApi;
  assert.deepEqual(await zorro.services.pastChats!(elsewhere, zorro.ctx, ["walnut"], () => false), []);
});

test("memory_forget offers facts, and never a past message", { timeout: 20_000 }, async (t) => {
  const f = fixture(t);
  const app = await f.open();
  const side = await f.create(app, "Boats");
  const message = await f.note(app, side, "The walnut boat sails on Friday");
  const factId = await f.fact(app, "I own a walnut table.");
  const [searched, past, mixed, fact] = await f.use(
    app,
    "main",
    ["memory_search", { query: "walnut" }],
    ["memory_forget", { ids: [message.id] }],
    ["memory_forget", { ids: [factId, message.id] }],
    ["memory_forget", { ids: [factId] }],
  );
  assert.deepEqual(
    pastIn(searched!.text).map(({ id }) => id),
    [message.id],
  );
  for (const refused of [past!, mixed!]) {
    assert.equal(refused.isError, true, refused.text);
    assert.match(refused.text, /Find the facts with memory_search/);
  }
  assert.equal(fact!.isError, false, fact!.text);
  assert.match(fact!.text, /exactly which 1 fact/);
});

test("other chats come only with a search, and only the owner's chats are told of them", {
  timeout: 20_000,
}, async (t) => {
  const f = fixture(t);
  const app = await f.open();
  const { zorro } = app;
  const side = await f.create(app, "Boats");
  await f.write(app, side, "The walnut boat sails on Friday");
  await f.note(app, "main", "When does the walnut boat sail?");
  assert.match(f.requests.at(-1)!, /memory_search may end with past conversations/);
  assert.doesNotMatch(f.requests.at(-1)!, /Friday/);

  const { model, thinkingLevel, instructions } = await zorro.main.agent(zorro.ctx);
  const background = await zorro.conversation("background", { model, thinkingLevel, instructions });
  f.answer("Noted.");
  const run = await background.submit(zorro.message("Go on", "schedule"), zorro.ctx);
  assert.equal((await run.wait(zorro.ctx)).status, "done");
  assert.match(f.requests.at(-1)!, /You have long-term memory of Robin/);
  assert.doesNotMatch(f.requests.at(-1)!, /past conversations/i);
});

test("without the chat plugin, or when its search fails, memory answers alone", {
  timeout: 20_000,
}, async (t) => {
  const f = fixture(t);
  const alone = await f.open({ memory });
  const { main, message, ctx, services } = alone.zorro;
  assert.equal(services.pastChats, undefined);
  await f.fact(alone, "I own a walnut table.");
  f.answer(
    uses("memory_search", { query: "walnut" }),
    uses("memory_search", { query: "yacht" }),
    "It is a table.",
  );
  await (await main.submit(message("What of walnut do I own?", "owner"), ctx)).wait(ctx);
  const [facts, nothing] = await f.told(alone, main);
  assert.match(facts!.text, /I own a walnut table\./);
  assert.equal(nothing!.text, "Nothing found.");
  assert.equal(f.requests.length, 3);
  for (const request of f.requests) assert.doesNotMatch(request, /past conversations|chat_read/i);
  await alone.close();

  const app = await f.open();
  const logged: string[] = [];
  t.mock.method(console, "log", (line: string) => logged.push(line));
  app.zorro.services.pastChats = async () => {
    throw new TypeError("Cannot read the walnut boat");
  };
  const [searched] = await f.use(app, "main", ["memory_search", { query: "walnut" }]);
  assert.equal(searched!.isError, false);
  assert.match(searched!.text, /I own a walnut table\./);
  assert.doesNotMatch(searched!.text, /Past conversations/);
  assert.ok(logged.some((line) => line.includes("could not search past conversations: TypeError")));
  assert.ok(logged.every((line) => !line.includes("walnut boat")));
});
