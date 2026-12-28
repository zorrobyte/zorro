/** Actions, permissions and result reports in the owner's side chats. Every action, voice and model here is simulated. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  createModels,
  type FauxResponseStep,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { type Conversation, type ConversationId, defineTool } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { createActionsPlugin } from "../plugins/actions/index.ts";
import type { ActionRecord, Mode } from "../plugins/actions/state.ts";
import type { Action, ActionKind } from "../plugins/actions/types.ts";
import chat from "../plugins/chat/index.ts";
import { APP } from "../plugins/chat/threads.ts";
import { traceOf } from "../plugins/connections/trace.ts";
import speech from "../plugins/speech/index.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import { type Plugin, say } from "../src/plugin.ts";

const TOKEN_ENV = "ZORRO_TEST_SIDE_SPEECH_TOKEN";

const uses = (name: string, args: Parameters<typeof fauxToolCall>[1] = {}) =>
  fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
const visit = (url: string) => uses("browser_open", { url, why: "It is part of the request." });
const remind = (title: string) =>
  uses("reminder_create", { list: "Personal", title, why: "It is part of the request." });
const done = () => fauxAssistantMessage("Done.");

/** Answers whether a call counts as the owner's, the way the connections plugin decides it. */
const probe: Plugin = (zorro) => ({
  extension: {
    tools: [
      defineTool({
        name: "who",
        description: "Test only",
        parameters: obj({}),
        replay: "safe",
        execute: async (_input, api, ctx) => {
          const trace = await api.commit((tx) => traceOf(tx, api.taskId, zorro.main.id, []), ctx);
          return say(trace.principal);
        },
      }),
    ],
  },
});
/** Refuses every recording, so a request that gets this far is told from one that was not the owner's. */
const library: Plugin = (zorro) => {
  zorro.services.recordings = {
    check: async () => ({ error: "The library is full." }),
    save: async () => assert.fail("Nothing should be saved"),
  };
  return {};
};

async function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "zorro-side-actions-"));
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  process.env[TOKEN_ENV] = "test-token-that-stays-private";
  const config: Config = {
    owner: "Owner",
    timezone: "UTC",
    port: 7800,
    model: `${model.provider}/${model.id}`,
    thinking: "off",
    providers: {},
    plugins: { speech: { url: "http://127.0.0.1:7740", tokenEnv: TOKEN_ENV } },
  };
  const effects: Action[] = [];
  const actions = createActionsPlugin({
    available: () => true,
    execute: async (action) => {
      effects.push(action);
      return { status: "succeeded", result: "Simulated action." };
    },
  });
  let app: Awaited<ReturnType<typeof openZorro>>;
  const open = async () => {
    const plugins = { chat, actions, probe, library, speech };
    app = await openZorro({ home, config, models, persona: "test", plugins });
  };
  await open();
  t.after(async () => {
    await app.close();
    rmSync(home, { recursive: true, force: true });
    delete process.env[TOKEN_ENV];
  });

  const request = async (path: string, body?: object) => {
    const init = body && {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    };
    const response = await app.fetch(new Request(`http://localhost${path}`, init));
    const text = await response.text();
    assert.equal(response.status, 200, `${path}: ${text}`);
    return JSON.parse(text);
  };
  const main = () => app.zorro.main;
  const chatOf = async (id: string): Promise<Conversation> => {
    if (id === "main") return main();
    const found = await app.zorro.harness.conversation(Number(id) as ConversationId, app.zorro.ctx);
    assert.ok(found);
    return found;
  };
  /** What the owner sends from the app, once everything it started has ended. */
  const send = async (thread: string, steps: FauxResponseStep[], text = "Please take care of this.") => {
    faux.setResponses([...steps, done()]);
    await request("/send", { thread, text });
    await (await chatOf(thread)).waitForIdle(app.zorro.ctx);
  };
  /** A message as anything else in the process could store it. */
  const submit = async (
    conversation: Conversation,
    data: { source: string } & Record<string, string>,
    steps: FauxResponseStep[],
  ) => {
    faux.setResponses([...steps, done()]);
    const { ctx, message } = app.zorro;
    const text = "Please take care of this.";
    const entry = { kind: "zorro.message", data: { text, at: Date.now(), ...data } };
    const submission = await conversation.submit({ ...message(text, data.source), entry }, ctx);
    assert.equal((await submission.wait(ctx)).status, "done");
  };
  /** The one action whose URL, title or app is this. */
  const action = async (what: string): Promise<ActionRecord> => {
    const { actions } = (await request("/actions")) as { actions: ActionRecord[] };
    const found = actions.filter(({ args }) => Object.values(args).includes(what));
    assert.equal(found.length, 1, `${what}: ${JSON.stringify(actions)}`);
    return found[0]!;
  };
  const succeeds = async (what: string) => {
    for (let attempt = 0; attempt < 300; attempt++) {
      const found = await action(what);
      if (found.status === "succeeded") return found;
      await delay(10);
    }
    assert.fail(`${what} did not run: ${JSON.stringify(await action(what))}`);
  };
  /** Approves, and scripts the run that hears about it. */
  const approve = async (what: string, steps: FauxResponseStep[] = [], options: object = {}) => {
    faux.setResponses([...steps, done()]);
    await request("/actions/decide", { id: (await action(what)).id, decision: "approve", ...options });
    return succeeds(what);
  };
  const entries = async (conversation: Conversation) =>
    (await conversation.entries({}, 500, undefined, app.zorro.ctx)).items;
  /** How often a conversation was told about an action. */
  const reports = async (conversation: Conversation, { id }: ActionRecord) =>
    (await entries(conversation)).filter(
      ({ data }) => (data as { action?: string } | undefined)?.action === id,
    ).length;
  const toolResults = async (conversation: Conversation) =>
    (await entries(conversation)).flatMap(({ id, model }) => {
      const message = model?.[0];
      if (message?.role !== "toolResult") return [];
      return [{ id, text: message.content.map((part) => (part.type === "text" ? part.text : "")).join("") }];
    });
  return {
    action,
    approve,
    chatOf,
    effects,
    faux,
    main,
    reports,
    request,
    send,
    submit,
    succeeds,
    toolResults,
    zorro: () => app.zorro,
    create: async (title: string) => (await request("/threads", { title })).id as string,
    /** A lasting conversation that is none of the owner's chats. */
    background: () =>
      app.zorro.conversation("job", { model: { provider: model.provider, modelId: model.id } }),
    reopen: async () => {
      await app.close();
      await open();
    },
    rule: (kind: ActionKind, attended: Mode, unattended: Mode) =>
      request("/actions/rule", { kind, connector: "local", attended, unattended }),
    /** How the submission with an action's outcome is doing. */
    async delivery(conversation: Conversation, { id }: ActionRecord) {
      const { harness, ctx } = app.zorro;
      return (await harness.commit((tx) => tx.submissionByRequest(conversation.id, `action:${id}`), ctx))
        ?.status;
    },
  };
}

test("a side chat follows the owner's rules and hears once about what they approved", {
  timeout: 20_000,
}, async (t) => {
  const f = await fixture(t);
  const thread = await f.create("Side");
  await f.rule("browser_open", "allow", "deny");
  await f.send(thread, [visit("https://example.com/allowed")]);
  const allowed = await f.succeeds("https://example.com/allowed");
  assert.equal(allowed.approvedBy, "policy");
  assert.deepEqual([allowed.origin?.attended, allowed.origin?.conversation], [true, Number(thread)]);

  // What asks in the main chat asks here too, and an email always does.
  const mail = { to: "test@example.com", subject: "Hello", body: "Only simulated.", why: "They asked." };
  await f.send(thread, [remind("First"), uses("email_send", mail)]);
  assert.equal((await f.action("First")).status, "pending");
  assert.equal((await f.action(mail.to)).status, "pending");
  assert.equal(f.effects.length, 1);

  // The report continues the same request, so a permission for the task still covers it.
  const first = await f.approve("First", [remind("Second")], { task: true });
  const second = await f.succeeds("Second");
  assert.equal(second.approvedBy, "task");
  assert.equal(second.origin?.attended, true);
  assert.equal(second.origin?.task, first.origin?.task);
  await (await f.chatOf(thread)).waitForIdle(f.zorro().ctx);
  const told = async () => [
    await f.reports(await f.chatOf(thread), first),
    await f.reports(await f.chatOf(thread), second),
    await f.reports(f.main(), first),
  ];
  assert.deepEqual(await told(), [1, 0, 0]);

  await f.reopen();
  await (await f.chatOf(thread)).waitForIdle(f.zorro().ctx);
  assert.deepEqual(await told(), [1, 0, 0]);
  assert.equal(f.effects.length, 3);
});

test("an archived chat still hears of its action, and main takes over for a deleted one", {
  timeout: 20_000,
}, async (t) => {
  const f = await fixture(t);
  const thread = await f.create("Side");
  const [kept, lost, next] = ["kept", "lost", "next"].map((name) => `https://example.com/${name}`);
  await f.send(thread, [visit(kept!), visit(lost!)]);
  await f.rule("browser_open", "allow", "ask");

  await f.request("/threads/update", { id: thread, archived: true });
  const archived = await f.approve(kept!);
  const side = await f.chatOf(thread);
  await side.waitForIdle(f.zorro().ctx);
  assert.deepEqual([await f.reports(side, archived), await f.reports(f.main(), archived)], [1, 0]);

  await f.request("/threads/update", { id: thread, deleted: true });
  const orphan = await f.approve(lost!, [visit(next!)]);
  await f.main().waitForIdle(f.zorro().ctx);
  assert.deepEqual([await f.reports(side, orphan), await f.reports(f.main(), orphan)], [0, 1]);
  // It moved to another chat, so it does not take the owner's standing in the old one along.
  const { status, origin } = await f.action(next!);
  assert.deepEqual([status, origin?.attended, origin?.source], ["pending", false, "actions"]);
});

test("Stop does not lose the report of an action that ran", { timeout: 20_000 }, async (t) => {
  const f = await fixture(t);
  for (const thread of ["main", await f.create("Side")]) {
    const url = `https://example.com/${thread}`;
    const conversation = await f.chatOf(thread);
    await f.send(thread, [visit(url)]);

    const started = Promise.withResolvers<void>();
    f.faux.setResponses([
      async (_context, options) => {
        const signal = options?.signal;
        started.resolve();
        if (signal && !signal.aborted)
          await new Promise<void>((resolve) => {
            signal.addEventListener("abort", () => resolve(), { once: true });
          });
        return fauxAssistantMessage("", { stopReason: "aborted" });
      },
    ]);
    await f.request("/send", { thread, text: "A long job" });
    await started.promise;
    await f.request("/actions/decide", { id: (await f.action(url)).id, decision: "approve" });
    const ran = await f.succeeds(url);
    assert.equal(await f.delivery(conversation, ran), "queued");

    await f.request("/stop", { thread });
    assert.equal(await f.delivery(conversation, ran), "queued", thread);
    assert.equal(await f.reports(conversation, ran), 0);

    await f.send(thread, [done(), done()], "Go on.");
    assert.equal(await f.delivery(conversation, ran), "done");
    assert.equal(await f.reports(conversation, ran), 1);
  }
});

test("only the owner's own messages in their own chats count as attended", { timeout: 20_000 }, async (t) => {
  const f = await fixture(t);
  const side = await f.chatOf(await f.create("Side"));
  const job = await f.background();
  const url = (name: string) => `https://example.com/${name}`;
  await f.send("main", [visit(url("approved")), visit(url("waiting"))]);
  const approved = await f.approve(url("approved"));
  await f.main().waitForIdle(f.zorro().ctx);
  const waiting = await f.action(url("waiting"));
  await f.rule("browser_open", "allow", "ask");

  const cases: [string, Conversation, Parameters<typeof f.submit>[1], boolean][] = [
    ["channel-main", f.main(), { source: "owner" }, true],
    ["report-main", f.main(), { source: "actions", action: approved.id }, true],
    ["app-side", side, { source: "owner", via: APP }, true],
    ["relayed-side", side, { source: "owner" }, false],
    ["channel-side", side, { source: "owner", via: "telegram" }, false],
    ["schedule-side", side, { source: "schedule", via: APP }, false],
    ["other-chat", side, { source: "actions", action: approved.id }, false],
    ["not-approved", f.main(), { source: "actions", action: waiting.id }, false],
    ["unknown-action", side, { source: "actions", action: "none" }, false],
    ["app-job", job, { source: "owner", via: APP }, false],
  ];
  for (const [name, conversation, data, attended] of cases) {
    await f.submit(conversation, data, [visit(url(name))]);
    const found = attended ? await f.succeeds(url(name)) : await f.action(url(name));
    assert.equal(found.origin?.attended, attended, name);
    assert.equal(found.status, attended ? "succeeded" : "pending", name);
  }

  // Other input that joins the owner's run makes all of it unattended, as in the main chat.
  await f.submit(side, { source: "owner", via: APP }, [
    async () => {
      const { ctx, message } = f.zorro();
      await side.submit({ ...message("Also open the page.", "watch"), whenBusy: "steer" }, ctx);
      return uses("action_status", { id: "none" });
    },
    visit(url("mixed")),
  ]);
  const mixed = await f.action(url("mixed"));
  assert.deepEqual([mixed.status, mixed.origin?.source], ["pending", "watch"]);

  // A job is no side chat, so what the owner approves for it runs and is told to nobody.
  const ran = await f.approve(url("app-job"));
  assert.deepEqual([await f.reports(job, ran), await f.reports(f.main(), ran)], [0, 0]);
});

test("connections and narration treat side chats like the main one, and nothing else", {
  timeout: 20_000,
}, async (t) => {
  const f = await fixture(t);
  const side = await f.chatOf(await f.create("Side"));
  const job = await f.background();
  const cases: [Conversation, Parameters<typeof f.submit>[1], boolean][] = [
    [f.main(), { source: "owner" }, true],
    [side, { source: "owner", via: APP }, true],
    [side, { source: "owner" }, false],
    [side, { source: "schedule" }, false],
    [job, { source: "owner" }, false],
    [job, { source: "owner", via: APP }, false],
  ];
  for (const [conversation, data, owners] of cases) {
    const before = new Set((await f.toolResults(conversation)).map(({ id }) => id));
    await f.submit(conversation, data, [
      uses("who"),
      uses("speech_narrate", { title: "Heron", text: "The heron waits." }),
    ]);
    const texts = (await f.toolResults(conversation))
      .filter(({ id }) => !before.has(id))
      .sort((a, b) => a.id - b.id)
      .map(({ text }) => text);
    const what = `${conversation.id} ${JSON.stringify(data)}`;
    assert.equal(texts.length, 2, what);
    assert.equal(texts[0], owners ? "owner" : "background", what);
    assert.match(texts[1]!, owners ? /The library is full/ : /Only a request from Owner/, what);
  }
});
