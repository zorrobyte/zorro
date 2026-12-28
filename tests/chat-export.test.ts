/** The owner's download of their chats, over the real chat plugin in a temporary home: who gets it, and what is in it. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import { gateway } from "../app/gateway.ts";
import { type ExportStore, exportRoutes } from "../plugins/chat/export.ts";
import chat from "../plugins/chat/index.ts";
import { createThreads } from "../plugins/chat/threads.ts";
import type { Config } from "../src/config.ts";
import type { ChatMessage } from "../src/history.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";
import { serve } from "../src/server.ts";

const ROUTE = "/threads/export";
const AT = 1_800_000_000_000;
type Exported = {
  exportedAt: string;
  chats: { id: string; title: string; archived: boolean; messages: ChatMessage[] }[];
};

async function fixture(t: TestContext, plugins: Record<string, Plugin> = { chat }) {
  const home = mkdtempSync(join(tmpdir(), "zorro-chat-export-"));
  const models = createModels();
  const faux = fauxProvider();
  models.setProvider(faux.provider);
  const { provider, id } = faux.getModel();
  const config: Config = {
    owner: "Owner",
    timezone: "UTC",
    port: 7800,
    model: `${provider}/${id}`,
    thinking: "off",
    providers: {},
    plugins: {},
  };
  const app = await openZorro({ config, home, models, persona: "test", plugins }).catch((error) => {
    rmSync(home, { recursive: true, force: true });
    throw error;
  });
  t.after(async () => {
    await app.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const { zorro } = app;
  return {
    app,
    /** The threads as the plugin has them, for routes with a store that a test can disturb. */
    async store() {
      const store = createThreads(zorro);
      await store.start();
      return store;
    },
    /** Something Zorro said, without a model. */
    async write(text: string, thread = "main", at = AT) {
      const target =
        thread === "main"
          ? zorro.main
          : await zorro.harness.conversation(Number(thread) as ConversationId, zorro.ctx);
      assert.ok(target);
      const entry = { kind: "zorro.nudge", data: { text, at } };
      await (await target.submit({ type: "write", entry }, zorro.ctx)).wait(zorro.ctx);
    },
    async ids(): Promise<string[]> {
      const response = await app.fetch(new Request("http://localhost/history?limit=200"));
      return ((await response.json()) as { messages: ChatMessage[] }).messages.map((message) => message.id);
    },
  };
}

const get = async (store: ExportStore, options?: { maxBytes?: number }, signal?: AbortSignal) =>
  exportRoutes(store, options)[`GET ${ROUTE}`]!(new Request(`http://localhost${ROUTE}`, { signal }));
const deletion = { action: "delete", turn: false, stop: false } as const;

/** A refusal is one sentence, and no part of a file. */
async function refused(response: Response, status: number) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get("content-disposition"), null);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const body = (await response.json()) as { error: string };
  assert.deepEqual(Object.keys(body), ["error"]);
  assert.doesNotMatch(body.error, /Tide/);
}

test("the signed-in owner gets every page of a chat in order, and nobody else gets any", {
  timeout: 60_000,
}, async (t) => {
  const f = await fixture(t);
  // More than one page.
  const texts = Array.from({ length: 205 }, (_, index) => `Tide table ${index + 1}`);
  for (const [index, text] of texts.entries()) await f.write(text, "main", AT + index);

  const backend = await serve(0, f.app.fetch);
  t.after(() => {
    backend.close();
    backend.closeAllConnections();
  });
  const address = backend.address();
  assert.ok(address && typeof address === "object");
  const origin = "https://zorro.example";
  const key = "k".repeat(40);
  const front = gateway(address.port, origin, key);
  const call = (path: string, init?: RequestInit) => front(new Request(origin + path, init));

  for (const init of [{}, { headers: { cookie: "__Host-zorro=guess" } }]) {
    const stranger = await call(ROUTE, init);
    assert.equal(stranger.status, 401);
    assert.doesNotMatch(await stranger.text(), /Tide/);
  }
  // The key is no part of an address: there it opens nothing.
  assert.equal((await call(`${ROUTE}?key=${key}`)).status, 401);

  const login = await call("/session", { method: "POST", headers: { origin }, body: `key=${key}` });
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  const response = await call(ROUTE, { headers: { cookie } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/json; charset=utf-8");
  assert.match(
    response.headers.get("content-disposition") ?? "",
    /^attachment; filename="zorro-chats-\d{4}-\d\d-\d\d\.json"$/,
  );
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("cross-origin-resource-policy"), "same-origin");

  const { exportedAt, chats } = (await response.json()) as Exported;
  assert.equal(new Date(exportedAt).toISOString(), exportedAt);
  assert.deepEqual(
    chats.map(({ id, title, archived }) => ({ id, title, archived })),
    [{ id: "main", title: "Main chat", archived: false }],
  );
  assert.deepEqual(
    chats[0]!.messages.map(({ text, at, role }) => [text, at, role]),
    texts.map((text, index) => [text, AT + index, "zorro"]),
  );
});

test("without the chat plugin there is no such download", { timeout: 20_000 }, async (t) => {
  const { app } = await fixture(t, {});
  // The settings ask with HEAD whether to offer it.
  for (const method of ["GET", "HEAD"])
    assert.equal((await app.fetch(new Request(`http://localhost${ROUTE}`, { method }))).status, 404, method);
});

test("a message deleted while the chats are read is not in the file", { timeout: 20_000 }, async (t) => {
  const f = await fixture(t);
  await f.write("Tide one");
  await f.write("Low water");
  const [first] = await f.ids();
  const store = await f.store();
  let reads = 0;
  const page: ExportStore["page"] = async (...args) => {
    const found = await store.page(...args);
    // By now the message has been read.
    if (++reads === 1) await store.changeContext("main", Number(first), deletion);
    return found;
  };
  const response = await get({ ...store, page });
  assert.equal(response.status, 200);
  const { chats } = (await response.json()) as Exported;
  assert.deepEqual(
    chats[0]!.messages.map(({ text }) => text),
    ["Low water"],
  );
  assert.equal(reads, 2);
});

test("a chat deleted after it was listed is left out, and the others are not lost with it", {
  timeout: 20_000,
}, async (t) => {
  const f = await fixture(t);
  await f.write("Low water");
  const store = await f.store();
  const gone = await store.create("Voyage");
  await f.write("Tide one", gone);
  let lists = 0;
  const list: ExportStore["list"] = async () => {
    const found = await store.list();
    if (++lists === 1) await store.update(gone, { deleted: true });
    return found;
  };
  const response = await get({ ...store, list });
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.doesNotMatch(text, /Tide|Voyage/);
  assert.deepEqual(
    (JSON.parse(text) as Exported).chats.map(({ id, messages }) => [id, messages.length]),
    [["main", 1]],
  );
  await store.stop();
});

test("chats that keep changing are refused instead of sent with something deleted in them", {
  timeout: 30_000,
}, async (t) => {
  const f = await fixture(t);
  for (let index = 0; index < 10; index++) await f.write(`Tide ${index}`);
  const ids = await f.ids();
  const store = await f.store();
  const page: ExportStore["page"] = async (...args) => {
    const found = await store.page(...args);
    const id = ids.pop();
    assert.ok(id, "It must give up before everything is deleted");
    await store.changeContext("main", Number(id), deletion);
    return found;
  };
  await refused(await get({ ...store, page }), 503);
  assert.equal((await get(store)).status, 200, "it can be tried again");
});

test("chats over the limit are refused as a whole", { timeout: 20_000 }, async (t) => {
  const f = await fixture(t);
  const store = await f.store();
  await f.write("Low water");
  await f.write(`Tide ${"é".repeat(1000)}`);
  // In bytes: there are fewer characters than this.
  await refused(await get(store, { maxBytes: 1500 }), 413);
  assert.equal((await get(store, { maxBytes: 5000 })).status, 200);
});

test("exports are read one after another, and one that nobody waits for stops", {
  timeout: 60_000,
}, async (t) => {
  const f = await fixture(t);
  for (let index = 0; index < 205; index++) await f.write(`Tide ${index}`);
  const store = await f.store();
  let [reads, active, most] = [0, 0, 0];
  let afterRead = () => {};
  const page: ExportStore["page"] = async (...args) => {
    reads++;
    most = Math.max(most, ++active);
    try {
      return await store.page(...args);
    } finally {
      active--;
      afterRead();
    }
  };
  const route = exportRoutes({ ...store, page })[`GET ${ROUTE}`]!;
  const ask = async (signal?: AbortSignal) => route(new Request(`http://localhost${ROUTE}`, { signal }));

  const both = await Promise.all([ask(), ask()]);
  assert.deepEqual(
    both.map(({ status }) => status),
    [200, 200],
  );
  assert.deepEqual([reads, most], [4, 1]);

  reads = 0;
  const client = new AbortController();
  afterRead = () => client.abort();
  await assert.rejects(ask(client.signal), { name: "AbortError" });
  assert.equal(reads, 1);
  // It does not hold up the next one.
  afterRead = () => {};
  assert.equal((await ask()).status, 200);
});
