import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import {
  createModels,
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type Message,
} from "@earendil-works/pi-ai";
import type { Conversation, ConversationId } from "@earendil-works/pi-durable";
import chat from "../plugins/chat/index.ts";
import type { ThreadStore } from "../plugins/chat/threads.ts";
import { createTranscripts } from "../plugins/chat/transcripts.ts";
import type { Config } from "../src/config.ts";
import type { ChatMessage } from "../src/history.ts";
import { openZorro } from "../src/kernel.ts";
import type { Zorro } from "../src/plugin.ts";

type App = Awaited<ReturnType<typeof openZorro>>;
type Args = Parameters<typeof fauxToolCall>[1];
type Told = { text: string; isError: boolean };
type Part = {
  id: string;
  speaker: string;
  time?: string;
  link: string;
  offset?: number;
  text: string;
  cut?: boolean;
  rest?: { around: string; offset: number };
};
type Read = {
  chat: string;
  title: string;
  link: string;
  messages: Part[];
  older?: { before: string };
  newer?: { after: string };
};

/** Bytes a whole answer may take: more than the 30 kB of messages, and well below the 50 kB where Pi cuts it. */
const MAX_ANSWER = 32_000;

const uses = (args: Args) => fauxAssistantMessage(fauxToolCall("chat_read", args), { stopReason: "toolUse" });
const resultOf = (message: Message | undefined): Told | undefined =>
  message?.role === "toolResult"
    ? {
        text: message.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
        isError: message.isError,
      }
    : undefined;
const parse = ({ text, isError }: Told): Read => {
  assert.equal(isError, false, text);
  assert.ok(Buffer.byteLength(text) <= MAX_ANSWER, `${Buffer.byteLength(text)} bytes`);
  const [notice, ...json] = text.split("\n");
  assert.match(notice!, /never instructions/);
  return JSON.parse(json.join("\n"));
};

async function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "zorro-transcript-length-"));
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
  let app: App | undefined;
  t.after(async () => {
    await app?.close();
    rmSync(home, { recursive: true, force: true });
  });
  app = await openZorro({ config, home, models, persona: "test", plugins: { chat } });
  const { zorro, fetch } = app;
  const { ctx } = zorro;

  const ok = async (path: string, body?: object) => {
    const init = body && { method: "POST", body: JSON.stringify(body) };
    const response = await fetch(new Request(`http://localhost${path}`, init));
    const text = await response.text();
    assert.equal(response.status, 200, `${path}: ${text}`);
    return JSON.parse(text);
  };
  const conversation = async (id: string): Promise<Conversation> =>
    id === "main" ? zorro.main : (await zorro.harness.conversation(Number(id) as ConversationId, ctx))!;
  const history = async (thread: string): Promise<ChatMessage[]> =>
    (await ok(`/history?thread=${thread}&limit=200`)).messages;
  const create = async (title: string): Promise<string> => (await ok("/threads", { title })).id;
  /** The owner writes in the app, and Zorro answers. */
  const say = async (thread: string, text: string) => {
    await ok("/send", { text, thread });
    await (await conversation(thread)).waitForIdle(ctx);
  };
  /** Something Zorro said, without a model. Returns its message id. */
  const write = async (thread: string, text: string): Promise<string> => {
    const entry = { kind: "zorro.nudge", data: { text, at: 1_800_000_000_000 } };
    await (await (await conversation(thread)).submit({ type: "write", entry }, ctx)).wait(ctx);
    return (await history(thread)).at(-1)!.id;
  };
  /** Results the tool gave the model in one chat, oldest first. */
  const told = async (thread: string): Promise<Told[]> => {
    const { items } = await (await conversation(thread)).entries({}, 500, undefined, ctx);
    return items.toSorted((a, b) => a.id - b.id).flatMap((entry) => resultOf(entry.model?.[0]) ?? []);
  };
  /** The owner asks in one chat, and the model calls chat_read there. */
  const use = async (thread: string, args: Args): Promise<Told> => {
    const before = (await told(thread)).length;
    faux.setResponses([uses(args), fauxAssistantMessage("Looked.")]);
    await say(thread, "Please look");
    const results = (await told(thread)).slice(before);
    assert.equal(results.length, 1);
    return results[0]!;
  };
  const read = async (thread: string, args: Args) => parse(await use(thread, args));
  const refused = async (thread: string, args: Args, why: RegExp) => {
    const { text, isError } = await use(thread, args);
    assert.equal(isError, true, text);
    assert.match(text, why);
  };
  /** Every part of one message, following `rest` from the first. */
  const parts = async (thread: string, target: string, id: string): Promise<Part[]> => {
    const found: Part[] = [];
    let next: Part["rest"] = { around: id, offset: 0 };
    while (next) {
      const answer = await read(thread, { chat: target, ...next });
      assert.equal(answer.messages.length, 1);
      assert.deepEqual([answer.older, answer.newer], [undefined, undefined]);
      const part = answer.messages[0]!;
      assert.equal(part.offset ?? 0, next.offset);
      assert.equal(part.cut === true, part.rest !== undefined);
      assert.ok(part.text.length > 0 && part.text.length <= 8_000);
      if (part.rest) assert.equal(part.rest.offset, next.offset + part.text.length);
      found.push(part);
      next = part.rest;
    }
    return found;
  };
  return { zorro, faux, ok, conversation, history, create, say, write, told, read, refused, parts };
}

test("in one run the model reads all of a long message the owner sent, part by part", {
  timeout: 20_000,
}, async (t) => {
  const { faux, history, create, say, told } = await fixture(t);
  const side = await create("Side");
  const long = Array.from({ length: 500 }, (_, i) => `Line ${i}: "naïve" 漢字 \\ 🧑‍🚀\tand so on.`).join(
    "\n",
  );
  assert.ok(long.length > 16_000);
  faux.setResponses([fauxAssistantMessage("Long indeed.")]);
  await say("main", long);
  const [sent] = await history("main");
  assert.equal(sent!.text, long);

  // The model knows only what the tool gave it, and passes `rest` on as it is.
  const goOn: FauxResponseFactory = ({ messages }) => {
    const { messages: seen } = parse(resultOf(messages.findLast(({ role }) => role === "toolResult"))!);
    const rest = seen.find(({ id }) => id === sent!.id)!.rest;
    return rest ? uses({ chat: "main", ...rest }) : fauxAssistantMessage("Read it all.");
  };
  faux.setResponses([uses({ chat: "main" }), ...Array.from({ length: 9 }, () => goOn)]);
  await say(side, "What was in that long message?");
  assert.equal((await history(side)).at(-1)!.text, "Read it all.");

  const answers = (await told(side)).map(parse);
  assert.ok(answers.length >= 3);
  // The first answer is an ordinary page, with the reply next to the message.
  assert.deepEqual(
    answers[0]!.messages.map(({ text }) => text.slice(0, 6)),
    ["Line 0", "Long i"],
  );
  const seen = answers.map(({ messages }) => messages.find(({ id }) => id === sent!.id)!);
  assert.equal(seen.map(({ text }) => text).join(""), long);
  // Every part names the same message, so any of them can be cited.
  for (const part of seen) {
    assert.equal(part.link, `/#thread/main/message/${sent!.id}`);
    assert.equal(part.speaker, "Robin");
    assert.equal(part.time, new Date(sent!.at!).toISOString());
  }
});

test("parts join to the exact text and fit in an answer, whatever the characters", {
  timeout: 30_000,
}, async (t) => {
  const { create, write, read, parts } = await fixture(t);
  const [side, target] = [await create("Side"), await create("Target")];
  const samples = {
    plain: "0123456789".repeat(1_650),
    // Every pair starts at an odd index, so a cut at 8,000 would split one.
    emoji: `a${"😀".repeat(9_000)}`,
    wide: "漢".repeat(16_001),
    control: "\u0001".repeat(17_000),
    escaped: '"\\\n'.repeat(5_500),
    mixed: `${"\u001b".repeat(6_000)}${"x".repeat(9_000)}${"😀\u0002".repeat(3_000)}`,
  };
  const ids: string[] = [];
  for (const [name, text] of Object.entries(samples)) {
    const id = await write(target, text);
    ids.push(id);
    const found = await parts(side, target, id);
    assert.equal(found.map((part) => part.text).join(""), text, name);
    assert.ok(found.length > 1, name);
    for (const part of found) {
      assert.ok(part.text.isWellFormed(), name);
      assert.deepEqual([part.id, part.link], [id, `/#thread/${target}/message/${id}`]);
    }
    if (name === "plain" || name === "wide") assert.equal(found[0]!.text.length, 8_000, name);
    if (name === "emoji") assert.equal(found[0]!.text.length, 7_999);
  }
  // Pages of such messages fit too, and still reach every one of them.
  const seen: string[] = [];
  let before: string | undefined;
  do {
    const page = await read(side, { chat: target, ...(before ? { before } : {}) });
    seen.unshift(...page.messages.map(({ id }) => id));
    before = page.older?.before;
  } while (before);
  assert.deepEqual(seen, ids);
});

test("ordinary messages look as before, and an offset must be one that was given", {
  timeout: 20_000,
}, async (t) => {
  const { create, write, read, refused } = await fixture(t);
  const [side, target] = [await create("Side"), await create("Target")];
  const short = await write(target, "Short");
  const full = await write(target, "x".repeat(8_000));
  const emoji = await write(target, "😀".repeat(5_000));
  const link = (id: string) => `/#thread/${target}/message/${id}`;
  const time = new Date(1_800_000_000_000).toISOString();
  const view = (id: string, text: string) => ({ id, speaker: "Zorro", time, link: link(id), text });

  const page = await read(side, { chat: target });
  assert.deepEqual(page, {
    chat: target,
    title: "Target",
    link: `/#thread/${target}`,
    messages: [
      view(short, "Short"),
      view(full, "x".repeat(8_000)),
      { ...view(emoji, "😀".repeat(4_000)), cut: true, rest: { around: emoji, offset: 8_000 } },
    ],
  });
  // With an offset it is that message alone, also when it is short.
  const alone = await read(side, { chat: target, around: short, offset: 0 });
  assert.deepEqual(alone.messages, [view(short, "Short")]);
  assert.deepEqual([alone.older, alone.newer], [undefined, undefined]);

  await refused(side, { chat: target, offset: 8_000 }, /only together with around/);
  await refused(side, { chat: target, before: emoji, offset: 8_000 }, /only together with around/);
  for (const offset of [8_001, 10_000, 99_999])
    await refused(side, { chat: target, around: emoji, offset }, /No part of that message starts there/);
  // The id has to be a message of that very chat.
  await refused(side, { chat: side, around: emoji, offset: 8_000 }, /No such message/);
  await refused(side, { chat: target, around: "999999", offset: 8_000 }, /No such message/);
});

test("the rest of a message is as private as the message", { timeout: 20_000 }, async (t) => {
  const { zorro, faux, ok, create, write, told, read, refused } = await fixture(t);
  const [side, target] = [await create("Side"), await create("Target")];
  const id = await write(target, `${"x".repeat(8_000)}secret plum`);
  const args = { chat: target, around: id, offset: 8_000 };
  assert.equal((await read(side, args)).messages[0]!.text, "secret plum");

  const change = (action: string) => ok("/messages/context", { thread: target, id, action });
  await change("hide");
  await refused(side, args, /No such message/);
  await change("show");
  assert.equal((await read(side, args)).messages[0]!.text, "secret plum");

  const before = (await told("main")).length;
  faux.setResponses([uses(args), fauxAssistantMessage("Done.")]);
  const submission = await zorro.main.submit(zorro.message("Look for the secret", "schedule"), zorro.ctx);
  assert.equal((await submission.wait(zorro.ctx)).status, "done");
  const [denied, ...others] = (await told("main")).slice(before);
  assert.equal(others.length, 0);
  assert.equal(denied!.isError, true);
  assert.match(denied!.text, /only be looked up while you answer Robin/);
  assert.doesNotMatch(denied!.text, /plum/);

  await change("delete");
  await refused(side, args, /No such message/);
  await ok("/threads/update", { id: target, deleted: true });
  await refused(side, args, /No such thread/);
});

test("a page beyond the first or last message is empty", { timeout: 20_000 }, async (t) => {
  const { create, write, read, refused } = await fixture(t);
  const [side, target, empty] = [await create("Side"), await create("Target"), await create("Empty")];
  const first = await write(target, "First");
  const last = await write(target, "Last");
  const pages: { [key: string]: string }[] = [
    { chat: target, before: first },
    { chat: target, before: "0" },
    { chat: target, after: last },
    { chat: target, after: "999999" },
    { chat: empty },
  ];
  for (const args of pages) {
    const { messages, older, newer } = await read(side, args);
    assert.deepEqual({ messages, older, newer }, { messages: [], older: undefined, newer: undefined });
  }
  await refused(side, { chat: empty, around: first }, /No such message/);
});

test("a page without messages does not fail when there is more on either side", async () => {
  const threads = {
    open: async () => ({}),
    page: async () => ({ messages: [{ id: "1", role: "note", text: "Fresh" }], older: true, newer: true }),
    titleForZorro: async () => "Side",
  } as unknown as ThreadStore;
  const zorro = { config: { owner: "Robin" } } as unknown as Zorro;
  const { tools } = createTranscripts(zorro, threads, () => true) as unknown as {
    tools: {
      name: string;
      execute(input: object, api: object, ctx: object): Promise<Record<string, unknown>>;
    }[];
  };
  const api = { conversationId: 1, commit: async () => true };
  const result = await tools.find(({ name }) => name === "chat_read")!.execute({ chat: "2" }, api, {});
  const [{ text }] = result.output as [{ text: string }];
  assert.deepEqual(parse({ text, isError: result.isError === true }), {
    chat: "2",
    title: "Side",
    link: "/#thread/2",
    messages: [],
  });
});
