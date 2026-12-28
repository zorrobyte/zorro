/**
 * What the one owner can take out, look at and end, over the real plugins in a temporary home: the chat download, the
 * diagnostics, and decisions that were offered before something changed. Complete backups are in recovery.test.ts.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { runInNewContext } from "node:vm";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { type ConversationId, defineTask, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { createActionsPlugin } from "../plugins/actions/index.ts";
import type { Action } from "../plugins/actions/types.ts";
import { createApprovalsPlugin } from "../plugins/approvals/index.ts";
import type { Item } from "../plugins/approvals/sources.ts";
import { exportRoutes } from "../plugins/chat/export.ts";
import chat from "../plugins/chat/index.ts";
import { createThreads, type ThreadView } from "../plugins/chat/threads.ts";
import type { Diagnostics } from "../plugins/help/diagnostics.ts";
import help from "../plugins/help/index.ts";
import memory from "../plugins/memory/index.ts";
import type { ShownFact } from "../plugins/memory/types.ts";
import status from "../plugins/status/index.ts";
import type { Config } from "../src/config.ts";
import type { ChatMessage, ClientMessage } from "../src/history.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin, PluginParts } from "../src/plugin.ts";

// The page's own module. The address is computed, because plain JavaScript has no types to check against.
const { buildReport, toJson, toMarkdown } = await import(
  new URL("../plugins/help/report.js", import.meta.url).href
);

const HOUR = 3_600_000;
const SETTINGS = readFileSync(join(import.meta.dirname, "../app/public/settings.js"), "utf8");

type ExportedChat = { id: string; title: string; archived: boolean; messages: ChatMessage[] };

const proposal = defineTask({
  name: "test.account-proposal",
  version: 1,
  initial: () => ({ phase: "start" as const }),
  phases: { start: async () => {} },
  abort: async () => {},
});

async function fixture(t: TestContext) {
  const logs: string[] = [];
  t.mock.method(console, "log", (line: unknown) => {
    logs.push(String(line));
  });
  const outside: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    outside.push(input instanceof Request ? input.url : String(input));
    throw new Error("Tests are offline");
  });

  const home = mkdtempSync(join(tmpdir(), "zorro-account-"));
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses(Array.from({ length: 10 }, () => () => fauxAssistantMessage("Noted.")));
  const model = faux.getModel();
  const config: Config = {
    owner: "Rowan Vale",
    timezone: "UTC",
    port: 7800,
    model: `${model.provider}/${model.id}`,
    thinking: "off",
    providers: {},
    plugins: {},
  };

  /** Only for approvals. Everything else goes by the real time. */
  const time = { now: Date.now() };
  const clock = () => time.now;
  const effects: Action[] = [];
  const create = createActionsPlugin(
    {
      available: () => true,
      execute: async (action) => {
        effects.push(action);
        return { status: "succeeded", result: "Simulated action." };
      },
    },
    clock,
  );
  let installed: PluginParts;
  const actions: Plugin = async (...args) => {
    installed = await create(...args);
    return installed;
  };
  const app = await openZorro({
    config,
    home,
    models,
    persona: "test",
    plugins: { chat, memory, status, help, actions, approvals: createApprovalsPlugin({ clock }) },
  }).catch((error) => {
    rmSync(home, { recursive: true, force: true });
    throw error;
  });
  t.after(async () => {
    await app.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });

  const request = (path: string, body?: object) =>
    app.fetch(
      new Request(
        `http://localhost${path}`,
        body && {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
      ),
    );
  const ok = async (path: string, body?: object) => {
    const response = await request(path, body);
    const text = await response.text();
    assert.equal(response.status, 200, `${path}: ${text}`);
    return JSON.parse(text);
  };
  const history = async (thread: string): Promise<ClientMessage[]> =>
    (await ok(`/history?thread=${thread}`)).messages;

  return {
    app,
    home,
    logs,
    outside,
    effects,
    time,
    request,
    ok,
    history,
    createThread: async (title: string): Promise<string> => (await ok("/threads", { title })).id,
    /**
     * Sends a message, waits for the answer to it, and returns the id of the message. `clientId` is the id that a page
     * sends along.
     */
    async say(thread: string, text: string, replyTo?: string, clientId?: string): Promise<string> {
      const { zorro } = app;
      // JSON leaves out what is undefined.
      await ok("/send", { thread, text, replyTo, id: clientId });
      const conversation =
        thread === "main"
          ? zorro.main
          : await zorro.harness.conversation(Number(thread) as ConversationId, zorro.ctx);
      assert.ok(conversation);
      await conversation.waitForIdle(zorro.ctx);
      const sent = (await history(thread)).findLast((message) => message.text === text);
      assert.ok(sent);
      return sent.id;
    },
    async addFact(text: string, requestId: string): Promise<string> {
      const { stored } = await ok("/knowledge/add", { text, requestId });
      return stored[0].id;
    },
    facts: async (): Promise<ShownFact[]> => (await ok("/knowledge/facts")).facts,
    /** Proposes to open an address, as the model does. */
    async propose(url: string) {
      const { main, ctx } = app.zorro;
      const tool = installed.extension?.tools?.find(({ name }) => name === "browser_open");
      assert.ok(tool);
      const taskId = await main.commit(
        (tx) => tx.createTask(proposal, null, { ownership: { kind: "conversation" } }),
        ctx,
      );
      await tool.execute({ url }, { taskId, commit: main.commit.bind(main) } as ToolExecutionApi, ctx);
    },
    waiting: async (): Promise<Item[]> => (await ok("/approvals/data")).items,
    actionStates: async (): Promise<Record<string, string>> =>
      Object.fromEntries(
        (await ok("/actions")).actions.map((action: { id: string; status: string }) => [
          action.id,
          action.status,
        ]),
      ),
    /** The Markdown files in the home, by path. */
    files: () =>
      Object.fromEntries(
        readdirSync(home, { recursive: true, encoding: "utf8" })
          .filter((path) => path.endsWith(".md"))
          .sort()
          .map((path) => [path, readFileSync(join(home, path), "utf8")]),
      ),
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

/**
 * "Download chats" of the settings window: the function as it is shipped, with the server behind it and a browser that
 * follows its link. `leaves` closes the page while the server is asked.
 */
async function downloadChats({ request }: Pick<Fixture, "request">, { leaves = false } = {}) {
  const source = / {2}async function download\([\s\S]*?\n {2}\}\n/.exec(SETTINGS)?.[0];
  const route = /CHAT_EXPORT = "([^"]+)"/.exec(SETTINGS)?.[1];
  assert.ok(source && route, "settings.js has no download");
  const links: string[] = [];
  let here = true;
  const download: (path: string, question: string) => Promise<unknown> = runInNewContext(
    `${source}\ndownload`,
    {
      visit: () => () => here,
      confirm: () => true,
      async call(path: string) {
        const response = await request(path);
        assert.equal(response.status, 200, path);
        await response.body?.cancel();
        if (leaves) here = false;
      },
      el: (_tag: string, { href }: { href: string }) => ({ click: () => void links.push(href) }),
    },
  );
  await download(route, "Download?");
  const saved: string[] = [];
  let text: string | undefined;
  for (const href of links) {
    const response = await request(href);
    assert.equal(response.status, 200, href);
    const disposition = response.headers.get("content-disposition") ?? "";
    const name = /^attachment; filename="([^"]+)"$/.exec(disposition)?.[1];
    assert.ok(name, "The browser would show the answer instead of saving it");
    saved.push(name);
    text = await response.text();
  }
  return { saved, text };
}

test("the chat download has what the owner still sees, and nothing they deleted", {
  timeout: 20_000,
}, async (t) => {
  const f = await fixture(t);
  const errands = await f.createThread("Errands");
  const locker = await f.say(errands, "The locker is behind the orchard.");
  await f.say(errands, "Same place as last year.", locker);
  const stamps = await f.say(errands, "Buy stamps.");
  const old = await f.createThread("Old plans");
  await f.say(old, "Paint the fence.");
  const gone = await f.createThread("Voyage");
  await f.say(gone, "We sail to Zanzibar.");
  const before = await downloadChats(f);
  assert.match(before.text ?? "", /orchard[\s\S]*Zanzibar|Zanzibar[\s\S]*orchard/);

  await f.ok("/messages/context", { thread: errands, id: locker, action: "delete" });
  await f.ok("/messages/context", { thread: errands, id: stamps, action: "hide" });
  await f.ok("/threads/update", { id: old, archived: true });
  await f.ok("/threads/update", { id: gone, deleted: true });

  const { saved, text = "" } = await downloadChats(f);
  assert.equal(saved.length, 1);
  assert.match(saved[0]!, /^zorro-chats-\d{4}-\d{2}-\d{2}\.json$/);
  // The quote in the reply went with the message it was from.
  assert.doesNotMatch(text, /orchard|Zanzibar|Voyage/);
  const { chats } = JSON.parse(text) as { chats: ExportedChat[] };
  assert.deepEqual(chats.map(({ title, archived }) => [title, archived]).sort(), [
    ["Errands", false],
    ["Main chat", false],
    ["Old plans", true],
  ]);
  const own = chats
    .flatMap(({ messages }) => messages)
    .filter(({ role }) => role === "owner")
    .map((message) => [message.text, message.replyTo]);
  // Hiding is about what Zorro may read, so the hidden message is still the owner's to take along.
  assert.deepEqual(own.sort(), [
    ["Buy stamps.", undefined],
    ["Paint the fence.", undefined],
    ["Same place as last year.", undefined],
  ]);
  assert.deepEqual(f.outside, []);
});

test("the chat download leaves out the ids that pages send messages with, and nothing else", {
  timeout: 20_000,
}, async (t) => {
  const f = await fixture(t);
  const errands = await f.createThread("Errands");
  const [first, second] = [randomUUID(), randomUUID()];
  // The word itself is the owner's to keep.
  const words = 'Paint "clientId" on the locker.';
  const locker = await f.say(errands, words, undefined, first);
  await f.say(errands, "In blue.", locker, second);

  const shown = await f.history(errands);
  // The pages do get the ids, so their absence from the file means something.
  assert.deepEqual(
    shown.flatMap(({ clientId }) => clientId ?? []),
    [first, second],
  );
  assert.deepEqual(shown.find(({ text }) => text === "In blue.")?.replyTo, {
    id: locker,
    role: "owner",
    text: words,
  });
  const expected = shown.map(({ clientId: _, ...message }) => message);

  /** The same chats, as if a quote had the id of its message too. The app does not store that today. */
  const threads = createThreads(f.app.zorro);
  const page: typeof threads.page = async (...args) => {
    const found = await threads.page(...args);
    const messages = found.messages.map((item) =>
      item.role !== "note" && item.replyTo
        ? { ...item, replyTo: { ...item.replyTo, clientId: first } }
        : item,
    );
    return { ...found, messages };
  };
  // Without this the id could be missing because nothing put it there.
  const given = JSON.stringify(await page(await threads.open(errands), 50));
  assert.match(given, new RegExp(`"replyTo":[^}]*${first}`));
  const routes = exportRoutes({ ...threads, page });
  const request = async (path: string) => routes[`GET ${path}`]!(new Request(`http://localhost${path}`));
  for (const source of [f, { request }]) {
    const { saved, text = "" } = await downloadChats(source);
    assert.equal(saved.length, 1);
    for (const id of [first, second]) assert.equal(text.includes(id), false);
    const { chats } = JSON.parse(text) as { chats: ExportedChat[] };
    assert.deepEqual(
      chats.find(({ id }) => id === errands),
      { id: errands, title: "Errands", archived: false, messages: expected },
    );
  }
  assert.deepEqual(f.outside, []);
});

test("leaving the page stops the chat download without a file", { timeout: 20_000 }, async (t) => {
  const f = await fixture(t);
  await f.createThread("Errands");
  assert.deepEqual(await downloadChats(f, { leaves: true }), { saved: [], text: undefined });
  assert.equal((await downloadChats(f)).saved.length, 1);
});

test("diagnostics of a home in use say nothing about chats, memory, requests or the owner", {
  timeout: 20_000,
}, async (t) => {
  const f = await fixture(t);
  await f.say(await f.createThread("Bookbinding"), "The locker is behind the orchard.");
  await f.addFact("My sister Ingrid lives in Bergen.", "request-1");
  await f.propose("https://example.com/quince");
  assert.equal((await f.waiting()).length, 1);

  const { fields } = (await f.ok("/help/data")) as Diagnostics;
  // It did look at this home, so its silence means something.
  assert.match(fields.find(({ id }) => id === "memory")?.value ?? "", /^Works\./);
  assert.match(fields.find(({ id }) => id === "storage")?.value ?? "", /^Works\./);
  const report = buildReport({ kind: "problem", description: "It stops.", fields });
  const outputs = {
    report: `${toJson(report)}\n${toMarkdown(report)}`,
    status: JSON.stringify(await f.ok("/status/data")),
    log: f.logs.join("\n"),
  };
  for (const [name, output] of Object.entries(outputs))
    for (const word of ["Bookbinding", "orchard", "Ingrid", "Bergen", "quince", "Rowan"])
      assert.equal(output.toLowerCase().includes(word.toLowerCase()), false, `${word} is in the ${name}`);
  assert.equal(outputs.report.includes(f.home), false);
  assert.equal(outputs.status.includes(f.home), false);
  assert.deepEqual(f.outside, []);
});

test("a plan to forget does not reach a fact that was edited in its file since", {
  timeout: 20_000,
}, async (t) => {
  const f = await fixture(t);
  const said = "I keep bees on the roof.";
  await f.say("main", said);
  const id = await f.addFact(said, "request-1");
  await f.addFact("I prefer trains.", "request-2");
  const stale = await f.ok("/knowledge/forget/plan", { ids: [id] });

  const [path, text] = Object.entries(f.files()).find(([, content]) => content.includes(`- ${said}`)) ?? [];
  assert.ok(path && text);
  writeFileSync(join(f.home, path), text.replace(`- ${said}`, "- I keep bees in the garden."));
  const edited = f.files();
  const refused = await f.request("/knowledge/forget/confirm", { plan: stale.plan, confirm: true });
  assert.equal(refused.status, 409);
  assert.deepEqual(f.files(), edited);

  const fresh = await f.ok("/knowledge/forget/plan", { ids: [id] });
  assert.deepEqual(
    fresh.facts.map((fact: ShownFact) => fact.text),
    ["I keep bees in the garden."],
  );
  assert.deepEqual(f.files(), edited);
  await f.ok("/knowledge/forget/confirm", { plan: fresh.plan, confirm: true });
  assert.doesNotMatch(JSON.stringify(f.files()), /bees/);
  assert.deepEqual(
    (await f.facts()).map((fact) => fact.text),
    ["I prefer trains."],
  );
  // As the plan says, the chat itself stays, and so it is still in a download.
  assert.match(fresh.remains, /original chat messages/);
  assert.match((await downloadChats(f)).text ?? "", /bees on the roof/);
});

test("a decision from an old page neither runs a declined request nor declines an expired one", {
  timeout: 20_000,
}, async (t) => {
  const f = await fixture(t);
  await f.propose("https://example.com/first");
  await f.propose("https://example.com/second");
  // Two pages were open: this is what both of them offer.
  const offered = await f.waiting();
  assert.equal(offered.length, 2);
  const [first, second] = offered as [Item, Item];
  const send = async ({ decisions }: Item, approves: boolean) => {
    const decision = decisions.find((each) => each.approves === approves);
    assert.ok(decision);
    return (await f.request(decision.path, decision.body)).status;
  };

  assert.equal(await send(first, false), 200);
  assert.equal(await send(first, true), 409);
  assert.equal(await send(first, false), 409);
  assert.deepEqual(
    (await f.waiting()).map(({ id }) => id),
    [second.id],
  );

  assert.ok(second.expiresAt);
  f.time.now = second.expiresAt + HOUR;
  assert.equal(await send(second, true), 409);
  assert.equal(await send(second, false), 409);
  assert.deepEqual(await f.waiting(), []);
  assert.deepEqual(await f.actionStates(), { [first.id]: "denied", [second.id]: "expired" });
  assert.deepEqual(f.effects, []);
});

test("looking around changes nothing, and no address alone deletes, decides or resets", {
  timeout: 20_000,
}, async (t) => {
  const f = await fixture(t);
  const thread = await f.createThread("Errands");
  const message = await f.say(thread, "Buy stamps.");
  const fact = await f.addFact("I prefer trains.", "request-1");
  await f.propose("https://example.com/first");
  const [{ id: action }] = (await f.waiting()) as [Item];
  const state = async () => ({
    files: f.files(),
    threads: (await f.ok("/threads")).threads as ThreadView[],
    messages: [await f.history("main"), await f.history(thread)],
    facts: await f.facts(),
    actions: await f.actionStates(),
  });
  const before = await state();
  assert.deepEqual(before.actions, { [action]: "pending" });

  for (const path of [
    "/",
    "/knowledge",
    "/knowledge/facts?q=trains",
    "/memory/status",
    "/memory/pages",
    "/memory/capture",
    "/threads",
    "/threads/export",
    "/knowledge/export",
    `/history?thread=${thread}&around=${message}`,
    "/search?q=stamps",
    "/approvals",
    "/approvals/data",
    "/actions",
    "/actions/history",
    "/status",
    "/status/data",
    "/help",
    "/help/data",
  ])
    for (const method of ["GET", "HEAD"]) {
      const response = await f.app.fetch(new Request(`http://localhost${path}`, { method }));
      assert.equal(response.status, 200, `${method} ${path}`);
      await response.arrayBuffer();
    }

  // What a link, a reload or a prefetch could ask for, with everything that the real request needs.
  for (const path of [
    `/knowledge/forget?ids=${fact}&confirm=true`,
    `/threads/update?id=${thread}&deleted=true`,
    `/messages/context?thread=${thread}&id=${message}&action=delete`,
    `/context?thread=${thread}&action=reset`,
    `/actions/decide?id=${action}&decision=approve`,
  ])
    assert.equal((await f.request(path)).status, 404, path);

  // Opening the dialog to forget something and closing it again.
  await f.ok("/knowledge/forget/plan", { ids: [fact] });
  assert.equal((await f.request("/knowledge/forget", { ids: [fact] })).status, 409);

  assert.deepEqual(await state(), before);
  assert.deepEqual(f.effects, []);
  assert.deepEqual(f.outside, []);
});
