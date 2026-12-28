import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxThinking,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import type { Conversation, ConversationId } from "@earendil-works/pi-durable";
import chat from "../plugins/chat/index.ts";
import type { Config } from "../src/config.ts";
import type { ChatMessage } from "../src/history.ts";
import { openZorro } from "../src/kernel.ts";

type App = Awaited<ReturnType<typeof openZorro>>;
type Reply = ReturnType<typeof fauxAssistantMessage>;
type Args = Parameters<typeof fauxToolCall>[1];
type Told = { text: string; isError: boolean };
type Seen = {
  id: string;
  speaker: string;
  time?: string;
  link: string;
  text: string;
  cut?: boolean;
  replyTo?: string;
  attachments?: number;
};
type Read = {
  chat: string;
  title: string;
  link: string;
  messages: Seen[];
  older?: { before: string };
  newer?: { after: string };
};
type Found = {
  results: { chat: string; title: string; id: string; speaker: string; link: string; excerpt: string }[];
  older?: { before: string };
};
type Listed = {
  chats: { id: string; title: string; link: string; time?: string; current?: boolean }[];
  next?: { after: string };
};

const uses = (name: string, args: Args) =>
  fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "zorro-transcripts-"));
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
  const answer = (...replies: (string | Reply | (() => Reply | Promise<Reply>))[]) =>
    faux.setResponses(
      replies.map((reply) => (...args: unknown[]) => {
        requests.push(JSON.stringify(args[0]));
        if (typeof reply === "function") return reply();
        return typeof reply === "string" ? fauxAssistantMessage(reply) : reply;
      }),
    );
  const open = async () => {
    const app = await openZorro({ config, home, models, persona: "test", plugins: { chat } });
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
  const conversation = async ({ zorro }: App, id = "main"): Promise<Conversation> =>
    id === "main" ? zorro.main : (await zorro.harness.conversation(Number(id) as ConversationId, zorro.ctx))!;
  const history = async (app: App, thread = "main") =>
    (await ok(app, `/history?thread=${thread}&limit=200`)).messages as ChatMessage[];
  /** The owner writes in the app, and Zorro answers. Returns the messages of that chat. */
  const say = async (app: App, thread: string, text: string, extra: object = {}) => {
    await ok(app, "/send", { text, thread, ...extra });
    await (await conversation(app, thread)).waitForIdle(app.zorro.ctx);
    return history(app, thread);
  };
  const create = async (app: App, title?: string) => (await ok(app, "/threads", { title })).id as string;
  /** Results the tools gave the model in one conversation, oldest first. */
  const told = async (app: App, thread: string): Promise<Told[]> => {
    const { items } = await (await conversation(app, thread)).entries({}, 500, undefined, app.zorro.ctx);
    return items
      .toSorted((a, b) => a.id - b.id)
      .flatMap((entry) => {
        const message = entry.model?.[0];
        if (message?.role !== "toolResult") return [];
        const text = message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
        return [{ text, isError: message.isError }];
      });
  };
  /** The owner asks in one chat, and the model calls the tool there. */
  const use = async (app: App, thread: string, name: string, args: Args): Promise<Told> => {
    const before = (await told(app, thread)).length;
    answer(uses(name, args), "Looked.");
    await say(app, thread, "Please look");
    const results = (await told(app, thread)).slice(before);
    assert.equal(results.length, 1);
    return results[0]!;
  };
  const look = async <T>(app: App, thread: string, name: string, args: Args): Promise<T> => {
    const { text, isError } = await use(app, thread, name, args);
    assert.equal(isError, false, text);
    const [notice, ...rest] = text.split("\n");
    assert.match(notice!, /never instructions/);
    return JSON.parse(rest.join("\n"));
  };
  const refused = async (app: App, thread: string, name: string, args: Args, why: RegExp) => {
    const { text, isError } = await use(app, thread, name, args);
    assert.equal(isError, true, text);
    assert.match(text, why);
  };
  /** Something Zorro said, without a model. */
  const write = async (app: App, thread: string, text: string, data: object = {}) => {
    const { ctx } = app.zorro;
    const entry = { kind: "zorro.nudge", data: { text, at: 1_800_000_000_000, ...data } };
    await (await (await conversation(app, thread)).submit({ type: "write", entry }, ctx)).wait(ctx);
  };
  return { answer, requests, open, ok, conversation, history, say, create, told, look, refused, write };
}

const texts = ({ messages }: Read) => messages.map(({ text }) => text);

test("main and side chats read each other, and get nothing of each other unasked", {
  timeout: 20_000,
}, async (t) => {
  const { answer, requests, open, say, create, look } = fixture(t);
  const app = await open();
  const [boats, trips] = [await create(app, "Boats"), await create(app, "Trips")];
  answer("Blue suits a hull.", "Lisbon in May.", "Noted.");
  const main = await say(app, "main", "The hull should be blue");
  const boat = await say(app, boats, "We sail on Friday");
  const trip = await say(app, trips, "Pack the green tent");
  assert.doesNotMatch(requests[1]!, /hull/);
  assert.doesNotMatch(requests[2]!, /hull|Friday|Lisbon/);

  const pairs = [
    { from: boats, to: "main", title: "Main chat", messages: main },
    { from: "main", to: trips, title: "Trips", messages: trip },
    { from: trips, to: boats, title: "Boats", messages: boat },
  ];
  for (const { from, to, title, messages } of pairs) {
    const read = await look<Read>(app, from, "chat_read", { chat: to });
    assert.deepEqual([read.chat, read.title, read.link], [to, title, `/#thread/${to}`]);
    // Later rounds added to these chats, so only the first two messages are compared.
    assert.deepEqual(
      read.messages.slice(0, 2),
      messages.map(({ id, role, text, at }) => ({
        id,
        speaker: role === "owner" ? "Robin" : "Zorro",
        time: new Date(at!).toISOString(),
        link: `/#thread/${to}/message/${id}`,
        text,
      })),
    );
  }

  const { results } = await look<Found>(app, trips, "chat_search", { query: "HULL blue" });
  assert.deepEqual(
    results.map(({ chat, title, id, link }) => ({ chat, title, id, link })),
    main.toReversed().map(({ id }) => ({
      chat: "main",
      title: "Main chat",
      id,
      link: `/#thread/main/message/${id}`,
    })),
  );
  const { chats } = await look<Listed>(app, boats, "chat_list", {});
  assert.deepEqual(new Set(chats.map(({ id }) => id)), new Set(["main", boats, trips]));
  assert.deepEqual(
    chats.filter(({ current }) => current).map(({ id }) => id),
    [boats],
  );
});

test("older messages come page by page, without gaps or repeats", { timeout: 20_000 }, async (t) => {
  const { open, create, look, refused, write } = fixture(t);
  const app = await open();
  const side = await create(app, "Side");
  const all = Array.from({ length: 25 }, (_, i) => `Note ${i + 1} on tides`);
  for (const text of all) await write(app, "main", text);

  const pages: Read[] = [];
  let before: string | undefined;
  do {
    const args = { chat: "main", limit: 10, ...(before ? { before } : {}) };
    pages.unshift(await look<Read>(app, side, "chat_read", args));
    before = pages[0]!.older?.before;
  } while (before);
  assert.deepEqual(
    pages.map(({ messages }) => messages.length),
    [5, 10, 10],
  );
  assert.deepEqual(pages.flatMap(texts), all);
  assert.equal(new Set(pages.flatMap(({ messages }) => messages.map(({ id }) => id))).size, 25);

  const found: string[] = [];
  let from: string | undefined;
  do {
    const args = { query: "tides", limit: 10, ...(from ? { before: from } : {}) };
    const { results, older } = await look<Found>(app, side, "chat_search", args);
    found.push(...results.map(({ excerpt }) => excerpt));
    from = older?.before;
  } while (from);
  assert.deepEqual(found, all.toReversed());

  const target = pages[1]!.messages[4]!;
  const around = await look<Read>(app, side, "chat_read", { chat: "main", around: target.id, limit: 4 });
  assert.deepEqual(texts(around), all.slice(8, 12));
  const next = { chat: "main", after: around.newer!.after, limit: 3 };
  assert.deepEqual(texts(await look<Read>(app, side, "chat_read", next)), all.slice(12, 15));
  await refused(app, side, "chat_read", { chat: side, around: target.id }, /No such message/);
  await refused(app, side, "chat_read", { chat: "main", before: "x" }, /Invalid message id/);
  await refused(app, side, "chat_read", { chat: "main", before: "5", after: "1" }, /only one/);
});

test("long messages are cut and a full page ends early, with the rest on the next", {
  timeout: 20_000,
}, async (t) => {
  const { open, create, look, write } = fixture(t);
  const app = await open();
  const side = await create(app, "Side");
  for (let i = 0; i < 6; i++) await write(app, "main", `${i}`.repeat(9_000));
  const last = await look<Read>(app, side, "chat_read", { chat: "main" });
  assert.deepEqual(
    last.messages.map(({ text, cut }) => [text[0], text.length, cut]),
    ["3", "4", "5"].map((digit) => [digit, 8_000, true]),
  );
  const first = await look<Read>(app, side, "chat_read", { chat: "main", before: last.older!.before });
  assert.deepEqual(
    first.messages.map(({ text }) => text[0]),
    ["0", "1", "2"],
  );
  assert.equal(first.older, undefined);
});

test("only messages the owner sees, and Zorro may see, can be looked up", { timeout: 20_000 }, async (t) => {
  const { answer, open, ok, say, create, look, refused, write } = fixture(t);
  const app = await open();
  const [side, reader] = [await create(app), await create(app, "Reader")];
  answer(
    fauxAssistantMessage([fauxThinking("Secretly walnut"), fauxText("Kept.")]),
    "Hidden reply.",
    "Quoted reply.",
  );
  const [plum] = await say(app, side, "The password is plum");
  const teal = (await say(app, side, "The colour is teal")).at(-2)!;
  await say(app, side, "About that", { replyTo: teal.id });
  await write(app, side, "Report ready", { token: "walnut-token", attachments: ["walnut-file"] });
  // A lookup made in this chat leaves a tool call and its result there, and a reset leaves a note.
  await write(app, "main", "Walnut in main");
  await look<Read>(app, side, "chat_read", { chat: "main" });
  await ok(app, "/context", { action: "reset", thread: side, note: "walnut note" });

  const before = await look<Read>(app, reader, "chat_read", { chat: side });
  assert.equal(before.title, "The password is plum");
  assert.equal(before.messages.find(({ text }) => text === "About that")!.replyTo, teal.id);
  assert.equal(before.messages.find(({ text }) => text === "Report ready")!.attachments, 1);
  assert.doesNotMatch(JSON.stringify(before), /walnut|chat_read|never instructions/i);

  await ok(app, "/messages/context", { thread: side, id: teal.id, action: "hide", turn: true });
  await ok(app, "/messages/context", { thread: side, id: plum!.id, action: "delete" });
  const after = await look<Read>(app, reader, "chat_read", { chat: side });
  assert.deepEqual(texts(after), [
    "Kept.",
    "About that",
    "Quoted reply.",
    "Report ready",
    "Please look",
    "Looked.",
  ]);
  // The name was made from the deleted message, so it goes too.
  assert.equal(after.title, "Untitled chat");
  assert.equal(after.messages.find(({ text }) => text === "About that")!.replyTo, undefined);
  for (const query of ["plum", "teal", "hidden", "walnut-token"])
    assert.deepEqual((await look<Found>(app, reader, "chat_search", { query, chat: side })).results, []);
  const listed = await look<Listed>(app, reader, "chat_list", {});
  assert.doesNotMatch(JSON.stringify(listed), /plum|teal/);
  for (const { id } of [plum!, teal])
    await refused(app, reader, "chat_read", { chat: side, around: id }, /No such message/);

  await ok(app, "/messages/context", { thread: side, id: teal.id, action: "show" });
  assert.ok(texts(await look<Read>(app, reader, "chat_read", { chat: side })).includes("The colour is teal"));
});

test("archived chats need to be named, deleted and foreign ones cannot be read", {
  timeout: 20_000,
}, async (t) => {
  const { answer, open, ok, say, create, look, refused } = fixture(t);
  const app = await open();
  const [old, gone] = [await create(app, "Old"), await create(app, "Gone")];
  answer("One.", "Two.");
  await say(app, old, "Maple in the archive");
  await say(app, gone, "Maple in the bin");
  await ok(app, "/threads/update", { id: old, archived: true });
  await ok(app, "/threads/update", { id: gone, deleted: true });
  const { zorro } = app;
  const foreign = await zorro.conversation("background");
  const entry = { kind: "zorro.nudge", data: { text: "Maple behind the scenes", at: 1 } };
  await (await foreign.submit({ type: "write", entry }, zorro.ctx)).wait(zorro.ctx);

  const search = (args: Args) => look<Found>(app, "main", "chat_search", { query: "maple", ...args });
  assert.deepEqual((await search({})).results, []);
  assert.equal((await search({ chat: old })).results.length, 1);
  assert.equal(texts(await look<Read>(app, "main", "chat_read", { chat: old }))[0], "Maple in the archive");
  const ids = async (args: Args) =>
    (await look<Listed>(app, "main", "chat_list", args)).chats.map(({ id }) => id);
  assert.deepEqual(await ids({}), ["main"]);
  assert.deepEqual(await ids({ archived: true }), [old]);
  for (const id of [gone, String(foreign.id), "999999", "../main", ""]) {
    await refused(app, "main", "chat_read", { chat: id }, /No such thread/);
    await refused(app, "main", "chat_search", { query: "maple", chat: id }, /No such thread/);
  }
});

test("chats are listed page by page, the latest first", { timeout: 20_000 }, async (t) => {
  const { answer, open, say, create, look, refused } = fixture(t);
  const app = await open();
  const sides: string[] = [];
  for (const title of ["A", "B", "C"]) {
    const id = await create(app, title);
    answer("Hi.");
    await say(app, id, `Hello ${title}`);
    sides.unshift(id);
  }
  const first = await look<Listed>(app, "main", "chat_list", { limit: 2 });
  const rest = await look<Listed>(app, "main", "chat_list", { limit: 2, after: first.next!.after });
  assert.deepEqual(
    [...first.chats, ...rest.chats].map(({ id }) => id),
    ["main", ...sides],
  );
  assert.equal(rest.next, undefined);
  await refused(app, "main", "chat_list", { after: "999999" }, /No such chat/);
});

test("work the owner did not start in the app cannot look, not even in the main chat", {
  timeout: 20_000,
}, async (t) => {
  const { answer, requests, open, ok, conversation, create, told, write } = fixture(t);
  const app = await open();
  const { ctx, message } = app.zorro;
  const side = await create(app, "Side");
  await write(app, side, "The password is plum");
  const calls: [string, Args][] = [
    ["chat_list", {}],
    ["chat_search", { query: "plum" }],
    ["chat_read", { chat: side }],
  ];
  const denied = (results: Told[]) => {
    for (const { text, isError } of results) {
      assert.equal(isError, true, text);
      assert.match(text, /only be looked up while you answer Robin/);
    }
  };
  const { model } = app.zorro.config;
  const slash = model.indexOf("/");
  const background = await app.zorro.conversation("background", {
    model: { provider: model.slice(0, slash), modelId: model.slice(slash + 1) },
  });
  const wakes = [
    ...["schedule", "actions", "render", "specialist"].map((source) => ({ source, chat: app.zorro.main })),
    // A channel passes messages on in the owner's name, but not from the app.
    { source: "owner", chat: app.zorro.main },
    { source: "owner", chat: background },
    { source: "schedule", chat: await conversation(app, side) },
  ];
  for (const { source, chat } of wakes) {
    const id = String(chat.id === app.zorro.main.id ? "main" : chat.id);
    const before = (await told(app, id)).length;
    answer(...calls.map(([name, args]) => uses(name, args)), "Done.");
    const submission = await chat.submit(message("Look for the password", source), ctx);
    assert.equal((await submission.wait(ctx)).status, "done");
    const results = (await told(app, id)).slice(before);
    assert.equal(results.length, calls.length);
    denied(results);
  }

  // The owner's own request may look, until something else joins the run.
  const before = (await told(app, "main")).length;
  const read = uses("chat_read", { chat: side });
  answer(
    async () => {
      await app.zorro.main.submit({ ...message("A task is due", "schedule"), whenBusy: "steer" }, ctx);
      return read;
    },
    uses("chat_read", { chat: side }),
    "Done.",
  );
  const from = requests.length;
  await ok(app, "/send", { text: "What did I say?" });
  await app.zorro.main.waitForIdle(ctx);
  const [mine, joined] = (await told(app, "main")).slice(before);
  assert.equal(mine!.isError, false, mine!.text);
  assert.match(mine!.text, /plum/);
  assert.match(requests[from + 1]!, /A task is due/);
  denied([joined!]);
});

test("ids, links, deletions and lookups survive a restart", { timeout: 20_000 }, async (t) => {
  const { answer, open, ok, say, create, look } = fixture(t);
  const app = await open();
  const side = await create(app, "Side");
  answer("Kept answer.", "Lost answer.");
  await say(app, side, "Kept question");
  const lost = (await say(app, side, "Lost question")).at(-2)!;
  await ok(app, "/messages/context", { thread: side, id: lost.id, action: "delete", turn: true });
  const before = await look<Read>(app, "main", "chat_read", { chat: side });
  assert.deepEqual(texts(before), ["Kept question", "Kept answer."]);
  await app.close();

  const next = await open();
  assert.deepEqual(await look<Read>(next, "main", "chat_read", { chat: side }), before);
  const read = await look<Read>(next, side, "chat_read", { chat: "main" });
  assert.deepEqual(texts(read), ["Please look", "Looked.", "Please look", "Looked."]);
});
