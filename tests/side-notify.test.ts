import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import type { Conversation, ConversationId } from "@earendil-works/pi-durable";
import chat from "../plugins/chat/index.ts";
import notify from "../plugins/notify/index.ts";
import { Notify, Outbox } from "../plugins/notify/outbox.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";

type App = Awaited<ReturnType<typeof openZorro>>;

const TOPIC = "https://ntfy.example.com/my-topic";
const TEXT = "Zorro has a new message for you.";

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "zorro-side-notify-"));
  const apps: App[] = [];
  t.after(async () => {
    for (const app of apps) await app.close();
    rmSync(home, { recursive: true, force: true });
  });
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const { provider, id: modelId } = faux.getModel();

  const sent: { url: string; init: RequestInit }[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init: RequestInit = {}) => {
    sent.push({ url: String(input), init });
    return new Response("{}");
  });
  const logged: string[] = [];
  t.mock.method(console, "log", (...parts: unknown[]) => void logged.push(parts.join(" ")));

  return {
    sent,
    logged,
    model: { provider, modelId },
    answer: (...replies: string[]) => faux.setResponses(replies.map((reply) => fauxAssistantMessage(reply))),
    async open(options: Record<string, unknown> = { url: TOPIC }) {
      const config: Config = {
        owner: "Owner",
        timezone: "UTC",
        port: 7800,
        model: `${provider}/${modelId}`,
        thinking: "off",
        providers: {},
        plugins: { notify: options },
      };
      const app = await openZorro({ config, home, models, persona: "test", plugins: { chat, notify } });
      apps.push(app);
      return app;
    },
  };
}

const post = async (app: App, path: string, body: object) => {
  const response = await app.fetch(
    new Request(`http://localhost${path}`, { method: "POST", body: JSON.stringify(body) }),
  );
  assert.equal(response.status, 200, path);
  return response.json();
};
const enable = (app: App, enabled = true) => post(app, "/notify", { enabled });
const create = async (app: App, title: string): Promise<string> =>
  (await post(app, "/threads", { title })).id;
const conversation = async ({ zorro }: App, id: string) =>
  (await zorro.harness.conversation(Number(id) as ConversationId, zorro.ctx))!;

/** Sends the owner's message to a chat and waits until Zorro has answered it. */
async function ask(app: App, thread?: string) {
  await post(app, "/send", { text: "private question", thread });
  await (thread ? await conversation(app, thread) : app.zorro.main).waitForIdle(app.zorro.ctx);
}

async function nudge({ zorro: { ctx } }: App, to: Conversation) {
  const entry = { kind: "zorro.nudge", data: { text: "private words", at: Date.now() } };
  await (await to.submit({ type: "write", entry }, ctx)).wait(ctx);
}

async function until(condition: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 300; i++) {
    if (await condition()) return;
    await sleep(10);
  }
  assert.fail("Timed out waiting");
}

/** Waits until this many alerts were accepted, and long enough after for a wrong extra one to show up. */
async function delivered({ zorro: { harness, ctx } }: App, count: number, sent: unknown[]) {
  await until(async () => {
    const { deliveries } = (await harness.snapshot(Outbox, ctx)) ?? { deliveries: [] };
    return deliveries.filter(({ status }) => status === "sent").length === count;
  });
  await sleep(100);
  assert.equal(sent.length, count);
}

test("a reply in a side chat sends the fixed text and nothing about the chat", {
  timeout: 15_000,
}, async (t) => {
  const { open, answer, sent, logged } = fixture(t);
  const app = await open();
  await enable(app);
  const thread = await create(app, "private title");
  answer("private answer", "private answer", "private answer");
  await ask(app, thread);
  await delivered(app, 1, sent);
  await ask(app);
  await delivered(app, 2, sent);
  await ask(app, thread);
  await delivered(app, 3, sent);

  for (const { url, init } of sent) {
    const { signal: _, ...request } = init;
    assert.equal(url, TOPIC);
    assert.deepEqual(request, {
      method: "POST",
      headers: { "content-type": "text/plain; charset=utf-8" },
      body: TEXT,
      redirect: "manual",
    });
  }
  const { harness, ctx } = app.zorro;
  const kept = [
    JSON.stringify(await harness.snapshot(Outbox, ctx)),
    JSON.stringify(await harness.snapshot(Notify, ctx)),
    ...logged.filter((line) => line.includes(" notify: ")),
  ];
  for (const text of kept) assert.doesNotMatch(text, /private/);
});

test("background conversations and deleted chats send nothing", { timeout: 15_000 }, async (t) => {
  const { open, answer, sent, model } = fixture(t);
  const app = await open();
  const { zorro } = app;
  await enable(app);
  const [side, gone] = [await create(app, "Side"), await create(app, "Gone")];
  await post(app, "/threads/update", { id: gone, deleted: true });

  const background = await zorro.conversation("work", { model });
  answer("Work done.");
  const work = await background.submit(zorro.message("Do the work.", "owner"), zorro.ctx);
  assert.equal((await work.wait(zorro.ctx)).status, "done");
  await nudge(app, background);
  await nudge(app, await conversation(app, gone));
  await delivered(app, 0, sent);

  // The same message in a side chat does count, so it is the conversation that keeps the others quiet.
  await nudge(app, await conversation(app, side));
  await delivered(app, 1, sent);
});

test("only what comes while alerts are on counts", { timeout: 15_000 }, async (t) => {
  const { open, answer, sent } = fixture(t);
  const app = await open();
  const thread = await create(app, "Side");
  answer("one", "two", "three");
  await ask(app, thread);
  await delivered(app, 0, sent);
  await enable(app);
  await delivered(app, 0, sent);
  await ask(app, thread);
  await delivered(app, 1, sent);
  await enable(app, false);
  await ask(app, thread);
  await delivered(app, 1, sent);
});

test("neither an upgrade nor a restart alerts for old replies", { timeout: 20_000 }, async (t) => {
  const { open, answer, sent } = fixture(t);
  answer("one", "two", "three", "four");
  // As an earlier version left it: alerts are on, and side chats have replies that it never looked at.
  let app = await open({});
  const thread = await create(app, "Side");
  await ask(app, thread);
  await app.zorro.harness.commit(async (tx) => {
    (await tx.doc(Notify)).enabled = true;
  }, app.zorro.ctx);
  await app.close();

  app = await open();
  await delivered(app, 0, sent);
  await ask(app, thread);
  await delivered(app, 1, sent);
  await app.close();

  app = await open();
  await delivered(app, 1, sent);
  await app.close();

  // Written while the plugin is not configured: history by the time it is back.
  app = await open({});
  await ask(app, thread);
  await app.close();
  app = await open();
  await delivered(app, 1, sent);
  await ask(app, thread);
  await delivered(app, 2, sent);
});
