/** Where the browser's questions and reports go: the chat that asked, for as long as it is there. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  type AssistantMessage,
  createModels,
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import type { Conversation, ConversationId, EntryRecord } from "@earendil-works/pi-durable";
import chatPlugin from "../plugins/chat/index.ts";
import type { Browser } from "../plugins/computer/browser.ts";
import { createComputerPlugin } from "../plugins/computer/index.ts";
import { Computer } from "../plugins/computer/state.ts";
import type { Config } from "../src/config.ts";
import { history } from "../src/history.ts";
import { openZorro } from "../src/kernel.ts";

type App = Awaited<ReturnType<typeof openZorro>>;
type Reply = AssistantMessage | ((signal: AbortSignal | undefined) => Promise<AssistantMessage>);

const HOME = "https://shop.example.com/";
const RESULT = "Welcome, it says.";
const TOLD = "The shop says welcome.";
const NUDGE = /May I do this in the browser\?/;

/** A browser that only exists in memory. `done` lists the pages it was sent to. */
function fakeBrowser() {
  const done: string[] = [];
  let url = "about:blank";
  const unexpected = async (): Promise<never> => assert.fail("The test does not use this");
  const browser: Browser = {
    url: () => url,
    title: async () => "Shop",
    navigate: async (to) => {
      done.push(to);
      url = to;
    },
    inspect: async () => ({
      url,
      title: "Shop",
      text: "Welcome",
      targets: [],
      more: false,
      captcha: false,
    }),
    target: async () => undefined,
    click: unexpected,
    type: unexpected,
    download: unexpected,
    screenshot: async () => Buffer.from("picture"),
    input: unexpected,
    importCookies: unexpected,
    notes: () => [],
    save: async () => {},
    close: async () => {},
  };
  return { done, open: async () => browser };
}

/** Zorro with side chats, and a scripted model for the chats and for the conversation that works in the browser. */
function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "zorro-side-computer-"));
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  const chat: Reply[] = [];
  const worker: Reply[] = [];
  const respond: FauxResponseFactory = (context, options) => {
    // Only the working conversation is offered this tool.
    const working = JSON.stringify(context).includes('"browser_navigate"');
    const reply = (working ? worker : chat).shift() ?? fauxAssistantMessage("Nothing more.");
    return typeof reply === "function" ? reply(options?.signal) : reply;
  };
  faux.setResponses(Array.from({ length: 50 }, () => respond));
  const config: Config = {
    owner: "Owner",
    timezone: "UTC",
    port: 7800,
    model: `${model.provider}/${model.id}`,
    thinking: "off",
    providers: {},
    plugins: { computer: { enabled: true, executable: "/opt/chromium/chrome" } },
  };
  const browser = fakeBrowser();
  const apps: App[] = [];
  t.after(async () => {
    for (const app of apps) await app.close();
    rmSync(home, { recursive: true, force: true });
  });
  const open = async () => {
    const plugins = { chat: chatPlugin, computer: createComputerPlugin(browser.open) };
    const app = await openZorro({ config, home, models, persona: "test", plugins });
    apps.push(app);
    return app;
  };
  /** The chat hands over a task that needs one approval, and passes the report on. */
  const script = () => {
    chat.push(call("browser_task", { task: "Read the shop." }), fauxAssistantMessage("On it."));
    worker.push(
      call("browser_navigate", { url: HOME, why: "The owner asked for it" }),
      fauxAssistantMessage(RESULT),
    );
  };
  return { chat, browser, open, script };
}

const call = (name: string, input: Parameters<typeof fauxToolCall>[1]) =>
  fauxAssistantMessage(fauxToolCall(name, input), { stopReason: "toolUse" });

const fetchFrom = (app: App, path: string, body?: object) =>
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
const ok = async (app: App, path: string, body?: object) => {
  const response = await fetchFrom(app, path, body);
  const text = await response.text();
  assert.equal(response.status, 200, `${path}: ${text}`);
  return JSON.parse(text);
};

async function eventually<T>(what: string, look: () => Promise<T | undefined | false>): Promise<T> {
  const end = Date.now() + 5_000;
  while (Date.now() < end) {
    const found = await look();
    if (found) return found;
    await delay(5);
  }
  return assert.fail(`It did not happen: ${what}`);
}

/** A new side chat, with its id for requests. */
async function sideChat(app: App) {
  const { id } = (await ok(app, "/threads", { title: "Shopping" })) as { id: string };
  return { id, side: await conversation(app, Number(id)) };
}
const conversation = async ({ zorro }: App, id: number): Promise<Conversation> => {
  const found = await zorro.harness.conversation(id as ConversationId, zorro.ctx);
  assert.ok(found);
  return found;
};
/** Sends the owner's message and waits until the chat is done with it. */
async function say(app: App, { id, side }: Awaited<ReturnType<typeof sideChat>>, text: string) {
  await ok(app, "/send", { text, thread: id });
  await side.waitForIdle(app.zorro.ctx);
}

const texts = async (app: App, chat: Conversation) =>
  (await history(chat, app.zorro.ctx, 50)).map((message) => message.text);
const nudges = async (app: App, chat: Conversation) =>
  (await texts(app, chat)).filter((text) => NUDGE.test(text)).length;
const isReport = (entry: EntryRecord) => {
  const data = entry.data as { source?: string; text?: string } | undefined;
  return entry.kind === "zorro.message" && data?.source === "computer" && !!data.text?.includes("<report>");
};
const reports = async (app: App, chat: Conversation) =>
  (await chat.entries({}, 200, undefined, app.zorro.ctx)).items.filter(isReport);

const stateOf = async ({ zorro }: App) => {
  const state = await zorro.harness.snapshot(Computer, zorro.ctx);
  assert.ok(state);
  return state;
};
const approval = (app: App) =>
  eventually("the browser asks", async () => {
    const { pending } = (await ok(app, "/computer/state")) as { pending?: { id: string } };
    return pending?.id;
  });
const approve = (app: App, id: string) => ok(app, "/computer/decide", { id, decision: "once" });
const reported = (app: App) =>
  eventually("the task is reported", async () => (await stateOf(app)).tasks[0]?.reported);
const saysLast = (app: App, chat: Conversation, text: string) =>
  eventually(`the chat says ${text}`, async () => (await texts(app, chat)).at(-1) === text);

test("a side chat hears the question and the outcome, and the main chat neither", {
  timeout: 20_000,
}, async (t) => {
  const { chat, browser, open, script } = fixture(t);
  const app = await open();
  const thread = await sideChat(app);
  script();
  await say(app, thread, "What does the shop say?");
  const id = await approval(app);
  await eventually("the nudge", async () => (await nudges(app, thread.side)) === 1);

  // Words in the chat decide nothing.
  chat.push(fauxAssistantMessage("Please approve it at /computer."));
  await say(app, thread, "Yes, go ahead");
  assert.equal(await approval(app), id);
  assert.deepEqual(browser.done, []);

  // An archived chat is still the one that asked.
  await ok(app, "/threads/update", { id: thread.id, archived: true });
  chat.push(fauxAssistantMessage(TOLD));
  await approve(app, id);
  await saysLast(app, thread.side, TOLD);
  assert.deepEqual(browser.done, [HOME]);
  const [report, ...others] = await reports(app, thread.side);
  assert.ok(JSON.stringify(report?.data).includes(RESULT));
  assert.deepEqual(others, []);
  assert.equal(await nudges(app, thread.side), 1);
  assert.deepEqual(await texts(app, app.zorro.main), []);
  assert.deepEqual(await reports(app, app.zorro.main), []);
});

test("nobody is nudged while the page is open", { timeout: 20_000 }, async (t) => {
  const { chat, open, script } = fixture(t);
  const app = await open();
  const thread = await sideChat(app);
  const reader = (await fetchFrom(app, "/computer/live")).body!.getReader();
  await reader.read();
  // Keeps reading, as a page does: a viewer that falls behind is cut off.
  const watching = (async () => {
    while (!(await reader.read()).done);
  })();
  script();
  await say(app, thread, "What does the shop say?");
  chat.push(fauxAssistantMessage(TOLD));
  await approve(app, await approval(app));
  await saysLast(app, thread.side, TOLD);
  assert.equal(await nudges(app, thread.side), 0);
  assert.equal(await nudges(app, app.zorro.main), 0);
  await reader.cancel();
  await watching;
});

test("the main chat gets the report when the chat that asked was deleted", { timeout: 20_000 }, async (t) => {
  const { chat, open, script } = fixture(t);
  const app = await open();
  const { main } = app.zorro;
  const thread = await sideChat(app);
  script();
  await say(app, thread, "What does the shop say?");
  const id = await approval(app);
  await eventually("the nudge", async () => (await nudges(app, thread.side)) === 1);
  await ok(app, "/threads/update", { id: thread.id, deleted: true });
  chat.push(fauxAssistantMessage(TOLD));
  await approve(app, id);
  await saysLast(app, main, TOLD);
  assert.equal((await reports(app, main)).length, 1);
  assert.deepEqual(await reports(app, thread.side), []);
});

test("a background conversation is no chat: the main one hears about its task", {
  timeout: 20_000,
}, async (t) => {
  const { chat, open, script } = fixture(t);
  const app = await open();
  const { main, ctx, message } = app.zorro;
  const { model, thinkingLevel } = await main.agent(ctx);
  const background = await app.zorro.conversation("background", { model, thinkingLevel });
  script();
  const submission = await background.submit(message("Look at the shop", "schedule"), ctx);
  assert.equal((await submission.wait(ctx)).status, "done");
  const id = await approval(app);
  await eventually("the nudge", async () => (await nudges(app, main)) === 1);
  chat.push(fauxAssistantMessage(TOLD));
  await approve(app, id);
  await saysLast(app, main, TOLD);
  assert.equal((await reports(app, main)).length, 1);
  assert.equal(await nudges(app, background), 0);
  assert.deepEqual(await reports(app, background), []);
});

test("Stop leaves a finished report waiting for the next message", { timeout: 20_000 }, async (t) => {
  const { chat, open, script } = fixture(t);
  const app = await open();
  const { harness, ctx } = app.zorro;
  const thread = await sideChat(app);
  script();
  await say(app, thread, "What does the shop say?");
  const id = await approval(app);

  // The chat is in the middle of something else when the report comes.
  const started = Promise.withResolvers<void>();
  chat.push(async (signal) => {
    assert.ok(signal, "the model request can be stopped");
    const aborted = new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    started.resolve();
    await aborted;
    return fauxAssistantMessage("Too late.");
  });
  await ok(app, "/send", { text: "Tell me a long story", thread: thread.id });
  await started.promise;
  await approve(app, id);
  await reported(app);
  const requestId = `computer:report:${(await stateOf(app)).tasks[0]!.id}`;
  const status = async () =>
    (await harness.commit((tx) => tx.submissionByRequest(thread.side.id, requestId), ctx))?.status;
  assert.equal(await status(), "queued");
  await ok(app, "/stop", { thread: thread.id });
  assert.equal(await status(), "queued");
  assert.deepEqual(await reports(app, thread.side), []);

  chat.push(fauxAssistantMessage(TOLD));
  await say(app, thread, "And the shop?");
  await saysLast(app, thread.side, TOLD);
  assert.equal(await status(), "done");
  assert.equal((await reports(app, thread.side)).length, 1);
});

test("a report is stored together with the note that it was told, and never told twice", {
  timeout: 20_000,
}, async (t) => {
  const { chat, open, script } = fixture(t);
  const app = await open();
  const { harness, ctx } = app.zorro;
  const thread = await sideChat(app);
  /** For every commit with a report in it, whether the task was marked in the same one. */
  const together: boolean[] = [];
  const observation = harness.observeCommits({
    advance({ changes }) {
      if (!changes.some((change) => change.type === "entry" && isReport(change.value))) return;
      together.push(
        changes.some(
          (change) =>
            change.type === "document" &&
            change.kind === "change" &&
            change.record.kind === Computer.definition.kind &&
            (change.value as { tasks?: { reported: boolean }[] }).tasks?.[0]?.reported === true,
        ),
      );
    },
    end() {},
  });
  script();
  await say(app, thread, "What does the shop say?");
  chat.push(fauxAssistantMessage(TOLD));
  await approve(app, await approval(app));
  await saysLast(app, thread.side, TOLD);
  observation.detach();
  assert.deepEqual(together, [true]);

  // As an older version left it when it was stopped between the report and the mark.
  await harness.commit(async (tx) => {
    (await tx.doc(Computer)).tasks[0]!.reported = false;
  }, ctx);
  await app.close();
  for (const restart of [1, 2]) {
    const next = await open();
    await reported(next);
    const side = await conversation(next, thread.side.id);
    await side.waitForIdle(next.zorro.ctx);
    assert.equal((await reports(next, side)).length, 1, `restart ${restart}`);
    assert.deepEqual(await reports(next, next.zorro.main), []);
    await next.close();
  }
});
