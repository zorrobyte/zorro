/** The side chat of a Space: the routes, and that nothing else tells of it. space-chat-page.test.ts covers the page. */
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
} from "@earendil-works/pi-ai";
import chat from "../plugins/chat/index.ts";
import spaces from "../plugins/spaces/index.ts";
import { Chats } from "../plugins/spaces/store.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";

type App = Awaited<ReturnType<typeof openZorro>>;

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "zorro-space-chat-"));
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
    plugins: { spaces: { publicOrigin: "https://pages.example.com" } },
  };
  let app: App | undefined;
  t.after(async () => {
    await app?.close();
    rmSync(home, { recursive: true, force: true });
  });
  const open = async (plugins: Record<string, Plugin> = { chat, spaces }) => {
    await app?.close();
    app = undefined;
    app = await openZorro({ config, home, models, persona: "test", plugins });
    return app;
  };
  return { faux, open };
}

const get = async (app: App, path: string) => app.fetch(new Request(`http://localhost${path}`));
const read = async (app: App, path: string) => {
  const response = await get(app, path);
  assert.equal(response.status, 200, `${path}: ${await response.clone().text()}`);
  return response.json();
};
const post = async (app: App, path: string, body: object) =>
  app.fetch(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
const change = async (app: App, path: string, body: object) => {
  const response = await post(app, path, body);
  assert.equal(response.status, 200, `${path}: ${await response.clone().text()}`);
  return response.json();
};
const makeSpace = async (app: App, title = "Trip"): Promise<string> =>
  (await change(app, "/spaces/save", { title, html: "<h1>Oslo</h1>" })).item.id;
const makeChat = async (app: App, title: string): Promise<string> =>
  (await change(app, "/threads", { title })).id;
const chatOf = (app: App, id: string) => read(app, `/spaces/chat?id=${id}`);
const link = (app: App, id: string, chat: string | null, base: string | null = null, more: object = {}) =>
  post(app, "/spaces/chat", { id, chat, base, ...more });
const linked = async (...args: Parameters<typeof link>) => {
  const response = await link(...args);
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
};
const stored = async (app: App) => (await app.zorro.harness.snapshot(Chats, app.zorro.ctx))?.chats ?? {};

test("the owner chooses, switches and unlinks a side chat, also over a restart", async (t) => {
  const { open } = fixture(t);
  let app = await open();
  const id = await makeSpace(app);
  const other = await makeSpace(app, "Other");
  assert.deepEqual(await chatOf(app, id), { available: true });

  const fjords = await makeChat(app, "Fjords");
  const trains = await makeChat(app, "Trains");
  const view = { ok: true, available: true, chat: { id: fjords, title: "Fjords", archived: false } };
  assert.deepEqual(await linked(app, id, fjords), view);
  // Only the id is kept, so a new name shows at once.
  assert.deepEqual(await stored(app), { [id]: fjords });
  await change(app, "/threads/update", { id: fjords, title: "Bergen" });
  app = await open();
  assert.equal((await chatOf(app, id)).chat.title, "Bergen");
  assert.deepEqual(await chatOf(app, other), { available: true });

  assert.equal((await linked(app, id, trains, fjords)).chat.id, trains);
  assert.deepEqual(await linked(app, id, null, trains), { ok: true, available: true });
  assert.deepEqual(await stored(app), {});
  const { threads } = await read(app, "/threads");
  assert.equal(threads.length, 3, "the chats themselves stay");
  for (const thread of [fjords, trains])
    assert.deepEqual((await read(app, `/history?thread=${thread}`)).messages, [], "nothing was sent");
});

test("only ordinary side chats can be chosen, and an archived one only on purpose", async (t) => {
  const { open } = fixture(t);
  const app = await open();
  const id = await makeSpace(app);
  const deleted = await makeChat(app, "Gone");
  await change(app, "/threads/update", { id: deleted, deleted: true });
  const channel = await app.zorro.services.channelChat!("telegram", JSON.stringify(["1", "2"]));
  const background = await app.zorro.conversation("background");
  const refused = [
    "main",
    String(app.zorro.main.id),
    deleted,
    String(channel.id),
    String(background.id),
    "999999",
    "",
    "-1",
    "01",
    "__proto__",
    "constructor",
    "../threads",
  ];
  for (const chat of refused) assert.equal((await link(app, id, chat)).status, 404, chat);
  for (const body of [{ id }, { id, chat: 5, base: null }, { id, chat: null }, { id, chat: "main", base: 1 }])
    assert.equal((await post(app, "/spaces/chat", body)).status, 400, JSON.stringify(body));

  const old = await makeChat(app, "Old");
  for (const space of ["", "000000000000", "__proto__"]) {
    assert.equal((await link(app, space, old)).status, 404, space);
    assert.equal((await get(app, `/spaces/chat?id=${space}`)).status, 404, space);
  }
  await change(app, "/threads/update", { id: old, archived: true });
  assert.equal((await link(app, id, old)).status, 409);
  assert.equal((await link(app, id, old, null, { archived: "true" })).status, 409);
  assert.deepEqual(await stored(app), {});
  assert.equal((await linked(app, id, old, null, { archived: true })).chat.archived, true);
});

test("of two choices at once one wins, and repeating a choice is no conflict", async (t) => {
  const { open } = fixture(t);
  const app = await open();
  const id = await makeSpace(app);
  const [first, second] = [await makeChat(app, "First"), await makeChat(app, "Second")];
  const answers = await Promise.all([link(app, id, first), link(app, id, second)]);
  assert.deepEqual(answers.map(({ status }) => status).sort(), [200, 409]);
  const winner = (await chatOf(app, id)).chat.id;
  const loser = winner === first ? second : first;

  // The same request again, after a lost answer.
  assert.equal((await linked(app, id, winner)).chat.id, winner);
  // A tab that shows something older can neither switch nor unlink.
  assert.equal((await link(app, id, loser, loser)).status, 409);
  assert.equal((await link(app, id, null)).status, 409);
  assert.deepEqual(await stored(app), { [id]: winner });
  await linked(app, id, null, winner);
  assert.deepEqual(await linked(app, id, null, winner), { ok: true, available: true });
});

test("a deleted chat counts as none, whatever the page still shows", async (t) => {
  const { open } = fixture(t);
  let app = await open();
  const id = await makeSpace(app);
  const [gone, next] = [await makeChat(app, "Gone"), await makeChat(app, "Next")];
  await linked(app, id, gone);
  await change(app, "/threads/update", { id: gone, deleted: true });
  app = await open();
  assert.deepEqual(await chatOf(app, id), { available: true, ended: true });
  assert.equal((await link(app, id, gone, gone)).status, 404);

  // From a page that knows of the deletion, and from one that does not.
  assert.equal((await linked(app, id, next)).chat.id, next);
  await change(app, "/threads/update", { id: next, deleted: true });
  const last = await makeChat(app, "Last");
  assert.equal((await linked(app, id, last, next)).chat.id, last);
  await change(app, "/threads/update", { id: last, deleted: true });
  assert.deepEqual(await linked(app, id, null, last), { ok: true, available: true });
  assert.deepEqual(await stored(app), {});

  // One that is archived later stays, and says so.
  const old = await makeChat(app, "Old");
  await linked(app, id, old);
  await change(app, "/threads/update", { id: old, archived: true });
  assert.equal((await chatOf(app, id)).chat.archived, true);
});

test("a Space in the trash keeps its choice, and deleting it forever removes it", async (t) => {
  const { open } = fixture(t);
  const app = await open();
  const id = await makeSpace(app);
  const kept = await makeSpace(app, "Kept");
  const side = await makeChat(app, "Shared");
  await linked(app, id, side);
  await linked(app, kept, side);

  await change(app, "/spaces/delete", { id });
  assert.equal((await get(app, `/spaces/chat?id=${id}`)).status, 404);
  assert.equal((await link(app, id, null, side)).status, 404);
  await change(app, "/spaces/recover", { id });
  assert.equal((await chatOf(app, id)).chat.id, side);

  await change(app, "/spaces/delete", { id });
  await change(app, "/spaces/purge", { id });
  assert.deepEqual(await stored(app), { [kept]: side });
  assert.equal((await read(app, "/threads")).threads.length, 2, "the chat stays");
});

test("without the chat plugin nothing changes, and the choice comes back with it", async (t) => {
  const { open } = fixture(t);
  let app = await open();
  const id = await makeSpace(app);
  const side = await makeChat(app, "Side");
  await linked(app, id, side);

  app = await open({ spaces });
  assert.deepEqual(await chatOf(app, id), { available: false });
  assert.equal((await link(app, id, null, side)).status, 409);
  assert.equal((await link(app, id, "7", side)).status, 409);
  await read(app, `/spaces/open?id=${id}`);

  app = await open();
  assert.equal((await chatOf(app, id)).chat.id, side);
});

test("no list, copy, snapshot, public page or tool tells of the side chat", async (t) => {
  const { faux, open } = fixture(t);
  const app = await open();
  const id = await makeSpace(app);
  await change(app, "/spaces/publish", { id });
  const { version, digest } = await read(app, `/spaces/public/draft?id=${id}`);
  await change(app, "/spaces/public/publish", { id, approve: true, version, digest });
  const { item } = await read(app, `/spaces/item?id=${id}`);
  const paths = [
    "/spaces",
    "/spaces/list",
    "/spaces/items",
    `/spaces/item?id=${id}`,
    `/spaces/source?id=${id}`,
    `/spaces/open?id=${id}`,
    `/spaces/download?id=${id}`,
    `/spaces/public/draft?id=${id}`,
    `/spaces/public/preview?id=${id}&digest=${digest}`,
    item.published.url,
    item.published.url.replace("shared?", "shared/open?"),
    item.publicLink.url.slice("https://pages.example.com".length),
  ];
  // Each opening of a Space has a nonce of its own.
  const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/g;
  const all = () =>
    Promise.all(
      paths.map(async (path) => {
        const response = await get(app, path);
        assert.equal(response.status, 200, path);
        return [path, (await response.text()).replace(uuid, "nonce")];
      }),
    );
  const before = await all();
  await linked(app, id, await makeChat(app, "Kestrel plans"));
  assert.deepEqual(await all(), before);
  // Nor do a snapshot and a public page that are made afterwards.
  const again = (await change(app, "/spaces/publish", { id })).item;
  assert.doesNotMatch(JSON.stringify(again), /Kestrel|chat/i);

  const requests: string[] = [];
  const call =
    (name: string, input: Record<string, string>): FauxResponseFactory =>
    (context) => {
      requests.push(JSON.stringify(context));
      return fauxAssistantMessage(fauxToolCall(name, input), { stopReason: "toolUse" });
    };
  faux.setResponses([
    call("space_list", {}),
    call("space_read", { id }),
    call("space_update", { id, title: "Trip north" }),
    (context) => {
      requests.push(JSON.stringify(context));
      return fauxAssistantMessage("Done.");
    },
  ]);
  const { main, ctx, message } = app.zorro;
  const submission = await main.submit(message("Rename my Space.", "owner"), ctx);
  assert.equal((await submission.wait(ctx)).status, "done");
  assert.equal(requests.length, 4);
  assert.match(requests[3]!, /Trip north/);
  assert.match(requests[3]!, /Oslo/);
  for (const request of requests) assert.doesNotMatch(request, /Kestrel|spaces\/chat/);
});
