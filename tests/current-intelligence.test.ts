/** Background notes and the browser's task reach the model as they are now, never as an earlier request had them. */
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
import { section } from "@earendil-works/pi-durable";
import chat from "../plugins/chat/index.ts";
import type { Browser } from "../plugins/computer/browser.ts";
import { createComputerPlugin } from "../plugins/computer/index.ts";
import { type Item, itemId } from "../plugins/intelligence/evidence.ts";
import intelligence, { Library } from "../plugins/intelligence/index.ts";
import skills from "../plugins/skills/index.ts";
import type { Config } from "../src/config.ts";
import type { ChatItem } from "../src/history.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";

type App = Awaited<ReturnType<typeof openZorro>>;

const options = { timeout: 20_000 };

/** A browser that only exists in memory. The tests stop before it is sent anywhere. */
const openFake = async (): Promise<Browser> => {
  const unexpected = async (): Promise<never> => assert.fail("The test does not use this");
  return {
    url: () => "about:blank",
    title: async () => "",
    navigate: unexpected,
    inspect: async () => ({
      url: "about:blank",
      title: "",
      text: "",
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
};
const computer = createComputerPlugin(openFake);

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "zorro-current-intelligence-"));
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  /** What the model was sent, one text per request: by the chats, and by the conversation that has the browser. */
  const requests: string[] = [];
  const workerRequests: string[] = [];
  const replies: AssistantMessage[] = [];
  const workerReplies: AssistantMessage[] = [];
  const respond: FauxResponseFactory = (context) => {
    const request = JSON.stringify(context);
    const working = request.includes('"browser_navigate"');
    (working ? workerRequests : requests).push(request);
    return (working ? workerReplies : replies).shift() ?? fauxAssistantMessage("Noted.");
  };
  faux.setResponses(Array.from({ length: 50 }, () => respond));
  const config: Config = {
    owner: "Owner",
    timezone: "UTC",
    port: 7800,
    model: `${model.provider}/${model.id}`,
    thinking: "off",
    providers: {},
    plugins: {
      // Half a day away, so that no review asks the model meanwhile.
      intelligence: { nightHour: (new Date().getUTCHours() + 12) % 24 },
      computer: { enabled: true, executable: "/opt/chromium/chrome" },
    },
  };
  const apps: App[] = [];
  t.after(async () => {
    for (const app of apps) await app.close();
    rmSync(home, { recursive: true, force: true });
  });
  return {
    requests,
    workerRequests,
    replies,
    workerReplies,
    async open(plugins: Record<string, Plugin>) {
      const app = await openZorro({ config, home, models, persona: "test", plugins });
      apps.push(app);
      return app;
    },
    /** The owner says this in the app. Returns the id of their message, and the last request it led to. */
    async say(app: App, text: string, thread = "main") {
      await call(app, "/send", { thread, text });
      const conversation = (await app.zorro.services.threads!()).find(
        ({ id }) => id === (thread === "main" ? app.zorro.main.id : Number(thread)),
      )!;
      await conversation.waitForIdle(app.zorro.ctx);
      const { messages } = (await call(app, `/history?thread=${thread}`)) as { messages: ChatItem[] };
      const { id } = messages.findLast((message) => message.role === "owner" && message.text === text)!;
      return { id, request: requests.at(-1)! };
    },
  };
}

async function call(app: App, path: string, body?: object): Promise<unknown> {
  const init = body && {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
  const response = await app.fetch(new Request(`http://localhost${path}`, init));
  const text = await response.text();
  assert.equal(response.status, 200, `${path}: ${text}`);
  return JSON.parse(text);
}

const copies = (request: string, key: string) => request.split(`<${key}>`).length - 1;

/** A note as a review stores it, resting on one message. */
function note(kind: "reflection" | "skill", title: string, text: string, message: string): Item {
  const source = { kind: "chat", id: message, speaker: "owner", quote: "please" } as const;
  return { id: itemId({ kind, title }), kind, title, text, at: 1, source, sources: [source] };
}

test("a request has only the notes that still stand, also after a restart", options, async (t) => {
  const f = fixture(t);
  let app = await f.open({ chat, intelligence });
  const ask = async (text: string) => (await f.say(app, text)).request;
  const restart = async () => {
    await app.close();
    app = await f.open({ chat, intelligence });
  };
  const change = (id: string, action: "hide" | "show" | "delete") =>
    call(app, "/messages/context", { thread: "main", id, action, turn: false });

  const first = await f.say(app, "Shorter answers, please.");
  const second = await f.say(app, "Check the numbers twice, please.");
  assert.equal(copies(second.request, "intelligence"), 0);

  const reflection = note("reflection", "Answer length", "Keep to three amber lines.", first.id);
  const skill = note("skill", "Checking numbers", "Add up the cobalt column again.", second.id);
  await app.zorro.main.commit(async (tx) => {
    const { items } = await tx.doc(Library);
    for (const item of [reflection, skill]) items[item.id] = item;
  }, app.zorro.ctx);
  const both = /<intelligence>.*background reviews.*(amber.*cobalt|cobalt.*amber).*<\/intelligence>/;
  const onlySkill = (request: string) => {
    assert.equal(copies(request, "intelligence"), 1);
    assert.match(request, /<intelligence>.*cobalt.*<\/intelligence>/);
    assert.doesNotMatch(request, /amber|Answer length/);
  };
  const seen = await ask("What do you know?");
  assert.equal(copies(seen, "intelligence"), 1);
  assert.match(seen, both);

  // The notes are private to the main chat.
  const { id: thread } = (await call(app, "/threads", {})) as { id: string };
  const aside = await f.say(app, "Hello from the side.", thread);
  assert.match(aside.request, /Hello from the side/);
  assert.doesNotMatch(aside.request, /<intelligence>|amber|cobalt/);

  await change(first.id, "hide");
  onlySkill(await ask("And with that hidden?"));
  await restart();
  onlySkill(await ask("And after a restart?"));

  await change(first.id, "show");
  const shown = await ask("And shown again?");
  assert.equal(copies(shown, "intelligence"), 1);
  assert.match(shown, both);

  await change(first.id, "delete");
  onlySkill(await ask("And deleted?"));

  await call(app, "/intelligence/remove", { id: skill.id });
  const nothing = (request: string) => {
    assert.doesNotMatch(request, /<intelligence>|amber|cobalt/);
    // The transcript itself is kept.
    assert.match(request, /Check the numbers twice, please\./);
    assert.match(request, /<chat_format>/, "other sections stay");
  };
  nothing(await ask("Is anything left?"));
  await restart();
  nothing(await ask("Still nothing?"));
});

test("a request names the browser task only while it runs, also after a restart", options, async (t) => {
  const f = fixture(t);
  let app = await f.open({ chat, computer });
  const free = (request: string) => {
    assert.equal(copies(request, "computer"), 1);
    assert.match(request, /<computer>.*web browser of your own.*It is free\..*<\/computer>/);
    assert.doesNotMatch(request, /Now working on|waiting for Owner/);
  };
  free((await f.say(app, "Hello.")).request);

  const toolUse = { stopReason: "toolUse" } as const;
  f.replies.push(
    fauxAssistantMessage(fauxToolCall("browser_task", { task: "Read the shop." }), toolUse),
    fauxAssistantMessage("On it."),
  );
  // It waits for an approval that never comes.
  const step = { url: "https://shop.example.com/", why: "The owner asked for it" };
  f.workerReplies.push(fauxAssistantMessage(fauxToolCall("browser_navigate", step), toolUse));
  await f.say(app, "What does the shop say?");
  const end = Date.now() + 5_000;
  while (!((await call(app, "/computer/state")) as { pending?: object }).pending) {
    assert.ok(Date.now() < end, "the browser asks");
    await delay(5);
  }

  const { request } = await f.say(app, "How is it going?");
  assert.equal(copies(request, "computer"), 1);
  assert.match(request, /<computer>.*Now working on: .*Read the shop\..*\(waiting for Owner\).*<\/computer>/);
  assert.doesNotMatch(request, /It is free\./);
  assert.ok(f.workerRequests.length);
  for (const own of f.workerRequests) assert.equal(copies(own, "computer"), 0, "the worker is not told");

  await call(app, "/computer/stop", {});
  free((await f.say(app, "And now?")).request);
  await app.close();
  app = await f.open({ chat, computer });
  free((await f.say(app, "And after a restart?")).request);
});

test("notes and tasks that an earlier version stored are not sent again", options, async (t) => {
  const f = fixture(t);
  let version = "first";
  /** The plugin as it was, with a section that Pi stores. */
  const storing =
    (plugin: Plugin, key: string, text: () => string): Plugin =>
    async (zorro, settings) => {
      const { extension, ...parts } = await plugin(zorro, settings);
      return { ...parts, extension: { ...extension, hooks: [], sections: [section(key, text)] } };
    };
  const before = await f.open({
    chat,
    intelligence: storing(intelligence, "intelligence", () => `Stale note, ${version}`),
    computer: storing(computer, "computer", () => `Now working on: the stale task, ${version}`),
  });
  await f.say(before, "Hello.");
  version = "second";
  const { request: old } = await f.say(before, "Hello again.");
  // Pi sends the first text along with the second.
  for (const key of ["intelligence", "computer"]) assert.equal(copies(old, key), 2);
  await before.close();

  const app = await f.open({ chat, intelligence, computer });
  for (const text of ["Good morning.", "Good evening."]) {
    const { request } = await f.say(app, text);
    assert.doesNotMatch(request, /stale|<intelligence>|Now working on/i);
    assert.equal(copies(request, "computer"), 1);
    assert.match(request, /<computer>.*It is free\..*<\/computer>/);
    assert.match(request, /Hello again\./, "the messages stay");
    assert.match(request, /<chat_format>/, "other sections stay");
  }
});

test(
  "hiding cited owner chat evidence purges learned skills and showing it does not resurrect them",
  options,
  async (t) => {
    const f = fixture(t);
    const app = await f.open({ chat, intelligence, skills });
    const first = await f.say(app, "Sorting tickets worked well.");
    const second = await f.say(app, "We used the same ticket review successfully.");
    const a = {
      kind: "chat",
      id: first.id,
      speaker: "owner",
      quote: "Sorting tickets worked well.",
    } as const;
    const b = {
      kind: "chat",
      id: second.id,
      speaker: "owner",
      quote: "same ticket review successfully",
    } as const;
    const item: Item = {
      kind: "skill",
      title: "Ticket review",
      id: itemId({ kind: "skill", title: "Ticket review" }),
      text: "Sort tickets and summarize the top priorities.",
      at: 1,
      source: a,
      sources: [a, b],
    };
    await app.zorro.main.commit(async (tx) => {
      (await tx.doc(Library)).items[item.id] = item;
    }, app.zorro.ctx);
    const view = async () => await (await app.fetch(new Request("http://localhost/skills/state"))).json();
    const proposal = (await view()).proposals[0];
    await call(app, "/skills/update", {
      action: "approve",
      token: proposal.token,
      expected: proposal.expected,
    });
    assert.equal((await view()).skills.length, 1);
    const next = await f.say(app, "What notes are current?");
    assert.doesNotMatch(
      next.request,
      /Sort tickets and summarize the top priorities/,
      "learned content is not injected as standing notes",
    );
    await call(app, "/messages/context", { thread: "main", id: first.id, action: "hide", turn: false });
    assert.deepEqual(await view(), { skills: [], proposals: [] });
    await call(app, "/messages/context", { thread: "main", id: first.id, action: "show", turn: false });
    assert.deepEqual(await view(), { skills: [], proposals: [] });
  },
);
