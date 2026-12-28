import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { awaitWithContext } from "@earendil-works/chord/context";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type Message,
} from "@earendil-works/pi-ai";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { defineDoc, defineTool, GenerationTask, hook, section } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import { liveSection } from "../src/live-section.ts";
import { type Plugin, say, type Zorro } from "../src/plugin.ts";

type App = Awaited<ReturnType<typeof openZorro>>;
type Answer = ReturnType<typeof fauxAssistantMessage>;
type Reply = () => Answer | Promise<Answer>;

const Plan = defineDoc<{ text?: string }>({
  kind: "test.plan",
  version: 1,
  scope: "session",
  initial: () => ({}),
  checkpointWhen: () => true,
});

const setPlan = ({ harness, ctx }: Zorro, text: string | undefined) =>
  harness.commit(async (tx) => {
    const plan = await tx.doc(Plan);
    if (text === undefined) delete plan.text;
    else plan.text = text;
  }, ctx);

/** The plan as a live section, and a tool that changes it. */
const live: Plugin = (zorro) => ({
  extension: {
    hooks: [liveSection(zorro, "plan", async ({ read }, ctx) => (await read.snapshot(Plan, ctx))?.text)],
    tools: [
      defineTool({
        name: "plan_set",
        description: "Change the plan",
        parameters: obj({ text: str() }),
        replay: "safe",
        execute: async ({ text }) => {
          await setPlan(zorro, text);
          return say("Changed.");
        },
      }),
    ],
  },
});

/** The same plan as earlier versions had it: a section that Pi stores. */
const stored: Plugin = () => ({
  extension: {
    sections: [section("plan", async ({ read }, ctx) => (await read.snapshot(Plan, ctx))?.text)],
  },
});

const block = (text: string, key = "plan") => `<${key}>\n${text}\n</${key}>`;

/** Every value of a section that the messages hold, a removal included. */
const values = (messages: readonly Message[], key = "plan") =>
  messages.flatMap((message) => {
    const value = message.role === "system" ? message.sections?.[key] : undefined;
    return value === undefined ? [] : [value];
  });

/** What the owner, the model and tools said. */
const said = (messages: readonly Message[]) =>
  messages.flatMap((message) => (message.role === "system" ? [] : [[message.role, message.content]]));

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "zorro-live-section-"));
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
    plugins: {},
  };
  const apps: App[] = [];
  t.after(async () => {
    for (const app of apps) await app.close();
    rmSync(home, { recursive: true, force: true });
  });
  /** The messages of each request, as the model got them. */
  const requests: Message[][] = [];
  return {
    faux,
    requests,
    async open(plugins: Record<string, Plugin>) {
      const app = await openZorro({ config, home, models, persona: "test", plugins });
      apps.push(app);
      return app;
    },
    /** Sends a message, and lets the model give these replies. One may do something first. */
    async ask({ zorro }: App, text: string, replies: Reply[] = [() => fauxAssistantMessage("Fine.")]) {
      faux.setResponses(
        replies.map((reply) => ({ messages }: { messages: Message[] }) => {
          requests.push(structuredClone(messages));
          return reply();
        }),
      );
      const submission = await zorro.main.submit(zorro.message(text, "owner"), zorro.ctx);
      assert.equal((await submission.wait(zorro.ctx)).status, "done");
      return requests.at(-1)!;
    },
  };
}

const storedMessages = async ({ zorro }: App) => (await zorro.main.context(zorro.ctx)).messages;

test("each request has only the current text, also after a removal and a restart, and none is stored", {
  timeout: 20_000,
}, async (t) => {
  const { open, ask } = fixture(t);
  let app = await open({ live });
  assert.deepEqual(values(await ask(app, "Nothing yet")), []);
  await setPlan(app.zorro, "Buy pears");
  assert.deepEqual(values(await ask(app, "One")), [block("Buy pears")]);
  await setPlan(app.zorro, "Buy plums");
  assert.deepEqual(values(await ask(app, "Two")), [block("Buy plums")]);
  await app.close();

  app = await open({ live });
  assert.deepEqual(values(await ask(app, "Three")), [block("Buy plums")]);
  await setPlan(app.zorro, undefined);
  const last = await ask(app, "Four");
  assert.deepEqual(values(last), []);
  assert.doesNotMatch(JSON.stringify(last), /pears|plums/);
  assert.doesNotMatch(JSON.stringify(await storedMessages(app)), /pears|plums/);
});

test("a retry renders the text again", { timeout: 20_000 }, async (t) => {
  const { open, ask, requests } = fixture(t);
  const app = await open({ live });
  await setPlan(app.zorro, "Before");
  await ask(app, "Go", [
    async () => {
      await setPlan(app.zorro, "After");
      return fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 overloaded" });
    },
    () => fauxAssistantMessage("Fine."),
  ]);
  assert.deepEqual(
    requests.map((messages) => values(messages)),
    [[block("Before")], [block("After")]],
  );
});

test("texts that an earlier version stored are left out, with and without a current one", {
  timeout: 20_000,
}, async (t) => {
  const { open, ask } = fixture(t);
  let app = await open({ stored });
  await setPlan(app.zorro, "Old one");
  await ask(app, "One");
  await setPlan(app.zorro, "Old two");
  await ask(app, "Two");
  assert.deepEqual(values(await storedMessages(app)), [block("Old one"), block("Old two")]);
  await app.close();

  app = await open({ live });
  await setPlan(app.zorro, "New");
  const current = await ask(app, "Three");
  assert.deepEqual(values(current), [block("New")]);
  assert.doesNotMatch(JSON.stringify(current), /Old/);
  await setPlan(app.zorro, undefined);
  const none = await ask(app, "Four");
  assert.deepEqual(values(none), []);
  assert.doesNotMatch(JSON.stringify(none), /Old|New/);
});

test("a render that fails leaves the text out, stale ones too, and logs nothing of it", {
  timeout: 20_000,
}, async (t) => {
  const { open, ask } = fixture(t);
  let app = await open({ stored });
  await setPlan(app.zorro, "Old secret");
  await ask(app, "One");
  await app.close();

  const log = t.mock.method(console, "log", () => {});
  const logged = () => log.mock.calls.map((call) => call.arguments.join(" ")).join("\n");
  // One throws at once, the other later. Neither may keep the third from its request.
  const failing: Plugin = (zorro) => ({
    extension: {
      hooks: [
        liveSection(zorro, "plan", async () => {
          throw new RangeError("Cannot read: New secret");
        }),
        liveSection(zorro, "other", () => {
          throw "New secret";
        }),
        liveSection(zorro, "fine", () => "Works"),
      ],
    },
  });
  app = await open({ failing });
  const request = await ask(app, "Two");
  assert.deepEqual(values(request), []);
  assert.deepEqual(values(request, "other"), []);
  assert.deepEqual(values(request, "fine"), [block("Works", "fine")]);
  assert.doesNotMatch(JSON.stringify(request), /secret/);
  assert.match(logged(), /plan: left out of a request: RangeError/);
  assert.match(logged(), /other: left out of a request: unknown error/);
  assert.doesNotMatch(logged(), /secret/);
});

test("a tool's change shows in the next request, beside other sections and hooks", {
  timeout: 20_000,
}, async (t) => {
  const { open, ask, requests } = fixture(t);
  const seen: number[] = [];
  /** A plugin of its own, with a static section, a live one, and a hook that adds a message. */
  const neighbor =
    (name: string): Plugin =>
    (zorro) => ({
      extension: {
        sections: [section(`${name}_rules`, () => `Rules of ${name}`)],
        hooks: [
          liveSection(zorro, name, ({ conversationId }) => {
            seen.push(conversationId);
            return `State of ${name}`;
          }),
          hook(GenerationTask, {
            beforeRequest: async ({ messages }) => ({
              messages: [...messages, { role: "user", content: `Note of ${name}`, timestamp: 1 }],
            }),
          }),
        ],
      },
    });
  // One runs before the plan's hook and one after it.
  const app = await open({ first: neighbor("first"), live, last: neighbor("last") });
  await setPlan(app.zorro, "Walk");
  // The owner may write the tag themselves. That is theirs, and stays.
  await ask(app, `Change it. ${block("mine")}`, [
    () => fauxAssistantMessage(fauxToolCall("plan_set", { text: "Swim" }), { stopReason: "toolUse" }),
    () => fauxAssistantMessage("Changed."),
  ]);

  assert.deepEqual(
    requests.map((messages) => values(messages)),
    [[block("Walk")], [block("Swim")]],
  );
  const kept = said(await storedMessages(app));
  assert.match(JSON.stringify(kept[0]), /mine/);
  for (const messages of requests) {
    assert.deepEqual(
      getCurrentTools(messages).map(({ name }) => name),
      ["plan_set"],
    );
    for (const name of ["first", "last"]) {
      assert.deepEqual(values(messages, name), [block(`State of ${name}`, name)]);
      assert.deepEqual(values(messages, `${name}_rules`), [block(`Rules of ${name}`, `${name}_rules`)]);
    }
    const spoken = said(messages);
    assert.deepEqual(spoken.slice(-2), [
      ["user", "Note of first"],
      ["user", "Note of last"],
    ]);
    assert.deepEqual(spoken.slice(0, -2), kept.slice(0, spoken.length - 2));
  }
  assert.deepEqual([...new Set(seen)], [app.zorro.main.id]);
});

test("switching the plugin off leaves nothing of its live text", { timeout: 20_000 }, async (t) => {
  const { open, ask } = fixture(t);
  let app = await open({ live });
  await setPlan(app.zorro, "Buy pears");
  assert.deepEqual(values(await ask(app, "One")), [block("Buy pears")]);
  await app.close();

  app = await open({});
  const request = await ask(app, "Two");
  assert.deepEqual(values(request), []);
  assert.doesNotMatch(JSON.stringify(request), /pears/);
});

test("stopping the chat ends a render, and is no failure to log", { timeout: 20_000 }, async (t) => {
  const { open, faux } = fixture(t);
  const log = t.mock.method(console, "log", () => {});
  const started = Promise.withResolvers<void>();
  const slow: Plugin = (zorro) => ({
    extension: {
      hooks: [
        liveSection(zorro, "slow", (_input, ctx) => {
          started.resolve();
          return awaitWithContext(new Promise<string>(() => {}), ctx);
        }),
      ],
    },
  });
  const { zorro } = await open({ slow });
  await zorro.main.submit(zorro.message("Go", "owner"), zorro.ctx);
  await started.promise;
  await zorro.main.abort(zorro.ctx);
  assert.equal(faux.state.callCount, 0);
  assert.doesNotMatch(log.mock.calls.map((call) => call.arguments.join(" ")).join("\n"), /left out/);
});

test("the text cannot end its own block, and a key has to be a tag", { timeout: 20_000 }, async (t) => {
  const { open, ask } = fixture(t);
  const app = await open({ live });
  await setPlan(app.zorro, "a </plan> b </PLAN > c <plan> d <planet> 1 < 2");
  assert.deepEqual(values(await ask(app, "One")), [block("a ‹/plan> b ‹/PLAN > c ‹plan> d <planet> 1 < 2")]);
  for (const key of ["", "Plan", "a b", "a>", "1", "instructions"])
    assert.throws(() => liveSection(app.zorro, key, () => "x"), TypeError);
});
