/**
 * One question that goes from chat to chat: a side chat finds the answer in the main chat, and a second side chat finds
 * it in the first. The app, its chat_read tool and the browser are real. The model is a server on this computer, which
 * the app reaches the way it reaches any model. It knows an answer only from what the tool returned, and cites the link
 * it got there. Skipped where browser-fixture.ts says so.
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { type TestContext, test } from "node:test";
import { Harness } from "@earendil-works/pi-durable";
import type { Config } from "../src/config.ts";
import { buildModels } from "../src/models.ts";
import { bubble, composer, fixture, heading, options, send, status } from "./browser-fixture.ts";
import { DESKTOP } from "./fixtures/ui-smoke.ts";

const KEY = "ZORRO_MAIN_SIDE_JOURNEY_TEST_KEY";
const FACT = "Our ferry leaves from pier Marigold";
const FIRST = "Where does our ferry leave from?";
const SECOND = "What did the other chat find out?";

type Content = string | { text?: string }[] | null;
type Body = {
  messages: { role: string; content: Content }[];
  tools?: { function: { name: string } }[];
};
type Read = { chat: string; title: string; messages: { id: string; link: string; text: string }[] };
type History = { messages: { id: string; role: string; text: string }[] };

const textOf = (content: Content) =>
  typeof content === "string" ? content : (content ?? []).map(({ text = "" }) => text).join("");

/** What the model says once it has read a chat. Without the pier in there it has no answer and no link. */
function answerFrom(result: string): string {
  // The first line says that the rest is quoted data. A refusal is one line only.
  const start = result.indexOf("\n{");
  if (start < 0) return `The tool refused: ${result}`;
  const { title, messages } = JSON.parse(result.slice(start)) as Read;
  for (const { link, text } of messages) {
    const pier = /from pier (\w+)/.exec(text)?.[1];
    if (pier) return `It leaves from pier ${pier}, says [${title}](${link}).`;
  }
  return "That chat does not say.";
}

/** An OpenAI-compatible server. To a question in `lookups` it reads that chat first, and to anything else says "Noted." */
async function modelServer(t: TestContext) {
  /** The chat to read for a question. */
  const lookups = new Map<string, string>();
  /** Every request about a question in `lookups`, with what the tool had returned by then. */
  const seen: { question: string; body: string; tools: string[]; result?: string }[] = [];

  const reply = (body: string) => {
    const { messages, tools = [] } = JSON.parse(body) as Body;
    const asked = messages.findLastIndex(({ role }) => role === "user");
    const words = textOf(messages[asked]?.content ?? null);
    const [question, chat] = [...lookups].find(([text]) => words.includes(text)) ?? [];
    if (!question) return { content: "Noted." };
    const told = messages.slice(asked + 1).findLast(({ role }) => role === "tool");
    const result = told && textOf(told.content);
    seen.push({
      question,
      body,
      tools: tools.map((tool) => tool.function.name),
      ...(result === undefined ? {} : { result }),
    });
    if (result !== undefined) return { content: answerFrom(result) };
    const call = { name: "chat_read", arguments: JSON.stringify({ chat }) };
    return { tool_calls: [{ index: 0, id: `call_${seen.length}`, type: "function", function: call }] };
  };

  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const delta = reply(body);
    const chunk = {
      id: "mock",
      object: "chat.completion.chunk",
      created: 1,
      model: "plain",
      choices: [
        {
          index: 0,
          delta: { role: "assistant", ...delta },
          finish_reason: "tool_calls" in delta ? "tool_calls" : "stop",
        },
      ],
    };
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return { lookups, seen, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` };
}

/**
 * The scripts of browser-fixture.ts can only answer with text. So the app gets its own client for OpenAI-compatible
 * servers instead, under the name of the fixture's model. Everything else of the fixture stays.
 */
function useServer(t: TestContext, baseUrl: string) {
  const previous = process.env[KEY];
  process.env[KEY] = "synthetic";
  t.after(() => {
    if (previous === undefined) delete process.env[KEY];
    else process.env[KEY] = previous;
  });
  const config: Config = {
    owner: "Owner",
    timezone: "UTC",
    port: 7800,
    model: "faux/plain",
    thinking: "off",
    providers: {
      faux: { baseUrl, key: KEY, models: [{ id: "plain", context: 128_000, reasoning: false }] },
    },
    plugins: {},
  };
  const models = buildModels(config);
  const open = Harness.open;
  t.mock.method(Harness, "open", ((storage, given, ctx) =>
    open(storage, { ...given, models }, ctx)) as typeof open);
}

test("a side chat cites the main chat, and a second side chat cites the first", options, async (t) => {
  const { baseUrl, lookups, seen } = await modelServer(t);
  useServer(t, baseUrl);
  const { app, clean, context, openChat, origin, page, requests } = await fixture(t);

  const history = async (thread: string) => {
    const response = await app.fetch(new Request(`http://localhost/history?thread=${thread}`));
    assert.equal(response.status, 200);
    return (await response.json()) as History;
  };
  const draft = () => composer(page).inputValue();
  const found = (text: string) => page.locator("#log .found", { hasText: text }).waitFor();
  /** Opens a new side chat with the button. Returns its id. */
  const newChat = async () => {
    const before = new URL(page.url()).hash;
    await page.getByRole("button", { name: "New chat", exact: true }).click();
    await page.waitForURL(({ hash }) => hash !== before && /^#thread\/\d+$/.test(hash));
    await heading(page, "New chat");
    return new URL(page.url()).hash.slice("#thread/".length);
  };
  /** Asks in the open chat. Returns the link in the answer, once Zorro is done. */
  const ask = async (question: string, title: string) => {
    await send(page, question);
    const link = bubble(page, "zorro", "It leaves from pier Marigold").getByRole("link", {
      name: title,
      exact: true,
    });
    await link.waitFor();
    await status(page, "Idle");
    return link;
  };
  /** The question was asked without the answer, the tool was on offer, and it returned the messages of that chat. */
  const lookedUp = (question: string, chat: string, title: string, { messages }: History) => {
    const steps = seen.filter((request) => request.question === question);
    assert.equal(steps.length, 2, "one request to call the tool, and one with its result");
    const [first, second] = steps;
    assert.ok(first!.tools.includes("chat_read"), "the app offers the tool");
    assert.equal(first!.result, undefined);
    assert.doesNotMatch(first!.body, /Marigold/, "the model cannot know the answer before it looks");
    const read = JSON.parse(second!.result!.slice(second!.result!.indexOf("\n{"))) as Read;
    assert.deepEqual([read.chat, read.title], [chat, title]);
    assert.deepEqual(
      read.messages.map(({ id, link, text }) => ({ id, link, text })),
      messages.map(({ id, text }) => ({ id, link: `/#thread/${chat}/message/${id}`, text })),
    );
  };

  await page.setViewportSize(DESKTOP);
  await openChat();
  await page.evaluate("window.stayed = true");
  await send(page, FACT);
  await bubble(page, "zorro", "Noted.").waitFor();
  await status(page, "Idle");
  const main = await history("main");
  assert.deepEqual(
    main.messages.map(({ role, text }) => [role, text]),
    [
      ["owner", FACT],
      ["zorro", "Noted."],
    ],
  );

  // The first side chat reads the main chat.
  const side = await newChat();
  lookups.set(FIRST, "main");
  const toMain = await ask(FIRST, "Main chat");
  lookedUp(FIRST, "main", "Main chat", main);
  const cited = `/#thread/main/message/${main.messages[0]!.id}`;
  assert.equal(await toMain.getAttribute("href"), cited);

  // Its citation opens the message, and Back returns to what was being written.
  await composer(page).fill("Half a thought");
  await toMain.click();
  await page.waitForURL(origin + cited);
  await heading(page, "Main chat");
  await found(FACT);
  assert.equal(await draft(), "", "the draft stays in its own chat");
  await page.goBack();
  await heading(page, FIRST);
  await toMain.waitFor();
  assert.equal(await draft(), "Half a thought");
  assert.deepEqual(await history("main"), main, "reading and opening the main chat leaves it as it was");

  // The second side chat reads the first one.
  const before = await history(side);
  assert.deepEqual(
    before.messages.map(({ role, text }) => [role, text]),
    [
      ["owner", FIRST],
      ["zorro", `It leaves from pier Marigold, says [Main chat](${cited}).`],
    ],
  );
  const other = await newChat();
  assert.notEqual(other, side);
  assert.equal(await draft(), "");
  lookups.set(SECOND, side);
  const toSide = await ask(SECOND, FIRST);
  lookedUp(SECOND, side, FIRST, before);
  const citedSide = `/#thread/${side}/message/${before.messages[1]!.id}`;
  assert.equal(await toSide.getAttribute("href"), citedSide);
  await toSide.click();
  await page.waitForURL(origin + citedSide);
  await heading(page, FIRST);
  await found("It leaves from pier Marigold");
  assert.equal(await draft(), "Half a thought", "the draft is still there");

  assert.deepEqual(await history(side), before, "the first side chat is as it was");
  assert.deepEqual(await history("main"), main, "and so is the main chat");
  assert.equal(requests.length, 0, "no answer came from the fixture's own model");
  assert.equal(await page.evaluate("window.stayed"), true, "the page was not loaded again");
  assert.equal(context.pages().length, 1, "no other tab was opened");
  clean();
});
