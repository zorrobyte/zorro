/** What a chat search finds, asked both ways: by the owner at `/search`, and by Zorro with `chat_search`. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { Conversation, ConversationId } from "@earendil-works/pi-durable";
import chat from "../plugins/chat/index.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";

type Hit = { chat: string; id: string; text: string };
type Options = { chat?: string; before?: string };
type Page = { hits: Hit[]; more: boolean };

const FAMILY = "👨‍👩‍👧‍👦";

async function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "zorro-search-"));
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
  const app = await openZorro({ config, home, models, persona: "test", plugins: { chat } });
  t.after(async () => {
    await app.close();
    rmSync(home, { recursive: true, force: true });
  });
  const { zorro } = app;

  const ok = async (path: string, body?: object) => {
    const init = body && { method: "POST", body: JSON.stringify(body) };
    const response = await app.fetch(new Request(`http://localhost${path}`, init));
    const text = await response.text();
    assert.equal(response.status, 200, `${path}: ${text}`);
    return JSON.parse(text);
  };
  const create = async (title: string) => (await ok("/threads", { title })).id as string;
  const conversation = async (id: string): Promise<Conversation> =>
    id === "main" ? zorro.main : (await zorro.harness.conversation(Number(id) as ConversationId, zorro.ctx))!;
  /** Something Zorro said, without a model. Returns its message id. */
  const write = async (thread: string, text: string): Promise<string> => {
    const entry = { kind: "zorro.nudge", data: { text, at: 1_800_000_000_000 } };
    const submission = await (await conversation(thread)).submit({ type: "write", entry }, zorro.ctx);
    await submission.wait(zorro.ctx);
    return (await ok(`/history?thread=${thread}&limit=1`)).messages[0].id;
  };

  const route = async (query: string, { chat: thread, before }: Options = {}): Promise<Page> => {
    const params = new URLSearchParams({ q: query });
    if (thread) params.set("thread", thread);
    if (before) params.set("before", before);
    const { results, more } = await ok(`/search?${params}`);
    const hits = (results as { thread: string; id: string; text: string }[]).map(({ thread, id, text }) => ({
      chat: thread,
      id,
      text,
    }));
    return { hits, more };
  };

  // Zorro asks from a chat of its own, whose messages hold none of the words searched for.
  const desk = await create("Desk");
  const tool = async (query: string, options: Options & { limit?: number } = {}): Promise<Page> => {
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("chat_search", { query, ...options }), { stopReason: "toolUse" }),
      fauxAssistantMessage("Looked."),
    ]);
    await ok("/send", { text: "Please look", thread: desk });
    const asking = await conversation(desk);
    await asking.waitForIdle(zorro.ctx);
    const { items } = await asking.entries({}, 500, undefined, zorro.ctx);
    const answers = items
      .toSorted((a, b) => a.id - b.id)
      .flatMap((entry) => {
        const message = entry.model?.[0];
        return message?.role === "toolResult" ? [message] : [];
      });
    const { content, isError } = answers.at(-1)!;
    const text = content.map((part) => (part.type === "text" ? part.text : "")).join("");
    assert.equal(isError, false, text);
    const { results, older } = JSON.parse(text.slice(text.indexOf("\n") + 1)) as {
      results: { chat: string; id: string; excerpt: string }[];
      older?: { before: string };
    };
    return { hits: results.map(({ chat, id, excerpt }) => ({ chat, id, text: excerpt })), more: !!older };
  };
  /** The texts found, which have to be the same both ways. */
  const found = async (query: string, options: Options = {}): Promise<string[]> => {
    const page = await route(query, options);
    assert.deepEqual(await tool(query, options), page, query);
    return page.hits.map(({ text }) => text);
  };
  return { ok, create, write, route, tool, found };
}

test("words are found whole, and the last one also half typed", { timeout: 20_000 }, async (t) => {
  const { write, found } = await fixture(t);
  const bird = "A bluebill on the lake";
  const paid = "Pay the Bill today";
  const poster = "The billboard by the lake";
  for (const text of [bird, paid, poster]) await write("main", text);
  for (const [query, texts] of [
    ["bill", [poster, paid]],
    ["BIL", [poster, paid]],
    ["ill", []],
    ["bill today", [paid]],
    ["today bil", [paid]],
    ["bil today", []],
    ["bill lake", []],
    ["billboard la", [poster]],
    ["lake", [poster, bird]],
  ] as const)
    assert.deepEqual(await found(query), texts, query);
});

test("quotes ask for the words side by side, and for a whole last word", { timeout: 20_000 }, async (t) => {
  const { write, found } = await fixture(t);
  const apart = "A trip for the weekend";
  const together = "Our weekend\ntrip needs a tent";
  const shown = "Our weekend trip needs a tent";
  for (const text of [apart, together]) await write("main", text);
  for (const [query, texts] of [
    ["weekend trip", [shown, apart]],
    ['"weekend trip"', [shown]],
    ["“weekend trip”", [shown]],
    ['"weekend tri"', []],
    ['"weekend tri', [shown]],
    ['tent "weekend trip"', [shown]],
    ['""', []],
  ] as const)
    assert.deepEqual(await found(query), texts, query);
});

test("emoji, accents and scripts without spaces can be searched", { timeout: 20_000 }, async (t) => {
  const { write, found } = await fixture(t);
  const [party, heart, family] = ["Done🎉", "I \u2764 it", `Us: ${FAMILY}`];
  const [coffee, tokyo, peace, name] = ["Un café noir", "明日東京都へ行く", "Война и мир", "Владимир"];
  for (const text of [party, heart, family, coffee, tokyo, peace, name]) await write("main", text);
  for (const [query, texts] of [
    ["🎉", [party]],
    ["done 🎉", [party]],
    ["🎈", []],
    ["\u2764\uFE0F", [heart]],
    [FAMILY, [family]],
    ["CAFE\u0301", [coffee]],
    ["cafe", []],
    ["京都", [tokyo]],
    ["мир", [peace]],
  ] as const)
    assert.deepEqual(await found(query), texts, query);
});

test("hits of all chats come newest first, however well they match, and page without gaps", {
  timeout: 20_000,
}, async (t) => {
  const { create, write, route, tool, found } = await fixture(t);
  const side = await create("Side");
  const written: Hit[] = [];
  const add = async (thread: string, text: string) =>
    void written.unshift({ chat: thread, id: await write(thread, text), text });
  await add("main", "harbour tour");
  await add(side, "A tour of the harbour");
  await write("main", "The harbours tour");
  await add("main", "Tourists at the harbour");
  await add(side, "harbour tour, again");
  assert.deepEqual((await route("harbour tour")).hits, written);
  assert.deepEqual((await tool("harbour tour")).hits, written);
  assert.deepEqual(
    await found("harbour tour", { chat: side }),
    written.filter((hit) => hit.chat === side).map(({ text }) => text),
  );

  const paged: Hit[] = [];
  let page = await tool("harbour tour", { limit: 3 });
  paged.push(...page.hits);
  assert.deepEqual([page.hits.length, page.more], [3, true]);
  page = await tool("harbour tour", { limit: 3, before: paged.at(-1)!.id });
  paged.push(...page.hits);
  assert.equal(page.more, false);
  assert.deepEqual(paged, written);
  assert.deepEqual((await route("harbour tour", { before: written[1]!.id })).hits, written.slice(2));
});

test("the excerpt shows the whole word that was found, and cuts no emoji", { timeout: 20_000 }, async (t) => {
  const { write, found } = await fixture(t);
  await write("main", `The bluebill flew. ${FAMILY.repeat(40)} Pay the bill ${FAMILY.repeat(40)}`);
  const [text, ...others] = await found("bill");
  assert.deepEqual(others, []);
  assert.match(text!, /^….* Pay the bill .*…$/u);
  assert.doesNotMatch(text!, /bluebill/);
  assert.equal(text!.replaceAll(FAMILY, ""), "… Pay the bill …");
});

test("deleted messages and chats are never found, hidden ones only by the owner", {
  timeout: 20_000,
}, async (t) => {
  const { ok, create, write, route, tool } = await fixture(t);
  const [side, old, gone] = [await create("Side"), await create("Old"), await create("Gone")];
  const kept = await write(side, "Maple syrup");
  const hidden = await write(side, "Maple leaf");
  const deleted = await write(side, "Maple tree");
  const archived = await write(old, "Maple table");
  await write(gone, "Maple chair");
  await ok("/messages/context", { thread: side, id: hidden, action: "hide" });
  await ok("/messages/context", { thread: side, id: deleted, action: "delete" });
  await ok("/threads/update", { id: old, archived: true });
  await ok("/threads/update", { id: gone, deleted: true });

  const ids = ({ hits }: Page) => hits.map(({ id }) => id);
  // A half typed word and a phrase are as strict as a whole word.
  for (const query of ["maple", "map", '"maple"']) {
    assert.deepEqual(ids(await route(query)), [archived, hidden, kept], query);
    assert.deepEqual(ids(await tool(query)), [kept], query);
    assert.deepEqual(ids(await tool(query, { chat: side })), [kept], query);
    assert.deepEqual(ids(await tool(query, { chat: old })), [archived], query);
  }
  await ok("/messages/context", { thread: side, id: hidden, action: "show" });
  assert.deepEqual(ids(await tool("maple")), [hidden, kept]);
});
