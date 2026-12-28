/**
 * A task set in an ordinary side chat runs in that chat, and nowhere else. Real scheduler and chats in a temporary home,
 * with a scripted model and a tool that only counts.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  createModels,
  type FauxResponseFactory,
  type FauxResponseStep,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { type Conversation, type ConversationId, defineTool, LiveDoc } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import chat from "../plugins/chat/index.ts";
import { Threads, type ThreadView } from "../plugins/chat/threads.ts";
import { type Trace, traceOf } from "../plugins/connections/trace.ts";
import schedule from "../plugins/schedule/index.ts";
import { History, type Job, Schedule } from "../plugins/schedule/state.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import { type Plugin, say } from "../src/plugin.ts";

const START = Date.parse("2027-01-02T12:00Z");
const DAY = 86_400_000;
const options = { timeout: 30_000 };
/** The name of every side chat. Permission records never have it. */
const SECRET = "Surprise party for Ada";
const ONCE = { title: "Oven", task: "Check the oven", at: "2027-01-02T12:01" };
const DAILY = { title: "Plants", task: "Water the plants", cron: "0 8 * * *" };

const says = (text: string) => fauxAssistantMessage(text);
const failing = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "Test model rejected" });
const uses = (name: string, args: Record<string, string> = {}) =>
  fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });

/** An answer that comes when it is released, or ends when its run is stopped. */
function held(text: string) {
  const asked = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const step: FauxResponseFactory = async (_context, request) => {
    asked.resolve();
    const signal = request?.signal;
    const aborted = new Promise<void>((resolve) => {
      if (signal?.aborted) resolve();
      signal?.addEventListener("abort", () => resolve(), { once: true });
    });
    await Promise.race([gate.promise, aborted]);
    return signal?.aborted ? fauxAssistantMessage("", { stopReason: "aborted" }) : says(text);
  };
  return { asked: asked.promise, release: () => gate.resolve(), step };
}

async function fixture(t: TestContext) {
  let now = START;
  t.mock.method(Date, "now", () => now);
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
  const home = mkdtempSync(join(tmpdir(), "zorro-schedule-side-"));
  const outbox = { sent: 0, traces: [] as Trace[] };
  const effects: Plugin = (zorro) => ({
    extension: {
      tools: [
        defineTool({
          name: "outbox_send",
          description: "Send something.",
          parameters: obj({}),
          execute: async (_args, api, context) => {
            outbox.traces.push(await api.commit((tx) => traceOf(tx, api.taskId, zorro.main.id, []), context));
            outbox.sent++;
            return say("Sent.");
          },
        }),
      ],
    },
  });
  const all: Record<string, Plugin> = { chat, effects, schedule };

  let app: Awaited<ReturnType<typeof openZorro>> | undefined;
  t.after(async () => {
    await app?.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const open = async (plugins = all) => {
    app = await openZorro({ config, home, models, persona: "test", plugins });
  };
  await open();
  const zorro = () => app!.zorro;

  const post = async (path: string, body: object) =>
    app!.fetch(
      new Request(`http://localhost${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  const must = async (path: string, body: object) => {
    const response = await post(path, body);
    const text = await response.text();
    assert.equal(response.status, 200, `${path}: ${text}`);
    return JSON.parse(text);
  };
  const get = async (path: string) => (await app!.fetch(new Request(`http://localhost${path}`))).json();
  const jobs = async (): Promise<Readonly<Job>[]> =>
    Object.values((await zorro().harness.snapshot(Schedule, zorro().ctx))?.jobs ?? {});
  const runs = async () => (await zorro().harness.snapshot(History, zorro().ctx))?.runs ?? [];
  const until = async (what: string, check: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 500; i++) {
      if (await check()) return;
      await delay(10);
    }
    assert.fail(`Timed out waiting for ${what}: ${JSON.stringify([await jobs(), await runs()])}`);
  };
  const conversation = async (id: ConversationId): Promise<Conversation> => {
    const found = await zorro().harness.conversation(id, zorro().ctx);
    assert.ok(found);
    return found;
  };
  const ask = async (id: ConversationId, steps: FauxResponseStep[]) => {
    faux.setResponses(steps);
    const { ctx, message } = zorro();
    const submission = await (await conversation(id)).submit(message("Set a task.", "owner"), ctx);
    assert.equal((await submission.wait(ctx)).status, "done");
  };
  return {
    faux,
    jobs,
    must,
    outbox,
    post,
    runs,
    until,
    zorro,
    ask,
    model: { provider: model.provider, modelId: model.id },
    side: async () => Number((await must("/threads", { title: SECRET })).id) as ConversationId,
    update: (id: ConversationId, change: object) => must("/threads/update", { id: String(id), ...change }),
    threads: async () => (await get("/threads")).threads as ThreadView[],
    task: async () => (await get("/tasks/data")).tasks[0] as { state: string; held: boolean; error?: string },
    async add(id: ConversationId, input: Record<string, string>) {
      await ask(id, [uses("schedule_add", input), says("Set.")]);
      return (await jobs()).find(({ title }) => title === input.title)!;
    },
    async run(id: string, steps: FauxResponseStep[]) {
      faux.setResponses(steps);
      await must("/tasks/run", { id });
    },
    /** Waits until the newest run ended like this. */
    reaches: (outcome: string) => until(outcome, async () => (await runs()).at(-1)?.outcome === outcome),
    settled: () => until("everything to settle", () => !zorro().harness.wake().active),
    /** Restarts Zorro at a later time, as timers follow the real clock and not the mocked one. */
    async reopenAfter(milliseconds: number, plugins?: Record<string, Plugin>) {
      await app!.close();
      now += milliseconds;
      await open(plugins);
    },
    /** What the scheduler wrote to a chat. */
    async prompts(id: ConversationId) {
      const { items } = await (await conversation(id)).entries({}, 200, undefined, zorro().ctx);
      return items.flatMap(({ data }) => {
        const message = data as { source?: string; text?: string } | undefined;
        return message?.source === "schedule" ? [message.text!] : [];
      });
    },
  };
}

test(
  "a reminder comes back to the side chat it was set in, also when that is archived",
  options,
  async (t) => {
    const f = await fixture(t);
    const [side, other] = [await f.side(), await f.side()];
    assert.equal((await f.add(side, ONCE)).conversationId, side);
    await f.update(side, { archived: true });

    f.faux.setResponses([says("Check the oven.")]);
    await f.reopenAfter(60_000);
    await f.until("the reminder", async () => (await f.jobs()).length === 0);
    const [prompt, ...more] = await f.prompts(side);
    assert.match(prompt!, /^Scheduled now: "Oven"/);
    assert.equal(more.length, 0);
    for (const id of [f.zorro().main.id, other]) assert.deepEqual(await f.prompts(id), []);
    const [run] = await f.runs();
    assert.deepEqual([run!.conversationId, run!.outcome, run!.reply], [side, "done", "Check the oven."]);
    assert.equal((await f.threads()).find(({ id }) => id === String(side))!.archived, true);
  },
);

test("the page, the main chat and jobs from before all use the main chat", options, async (t) => {
  const f = await fixture(t);
  const side = await f.side();
  const { main } = f.zorro();
  assert.ok(!("conversationId" in (await f.add(main.id, DAILY))));

  // The page cannot name a chat either.
  f.faux.setResponses([says("Good morning.")]);
  const body = { title: "Page", task: "Say hello", cron: "0 9 * * *", runNow: true, conversationId: side };
  await f.must("/tasks/create", { ...body, requestId: "request-1" });
  await f.reaches("done");
  assert.ok((await f.jobs()).every((job) => !("conversationId" in job)));
  assert.ok((await f.runs()).every((run) => !("conversationId" in run)));
  assert.equal((await f.prompts(main.id)).length, 1);
  assert.deepEqual(await f.prompts(side), []);
});

test(
  "calls at the same time from Telegram, private work and chats each get their own target",
  options,
  async (t) => {
    const f = await fixture(t);
    const { main, services, ctx, message } = f.zorro();
    const side = await f.side();
    const channel = await services.channelChat!("telegram", JSON.stringify(["account", "owner"]));
    const hidden = await f.zorro().conversation("work", { model: f.model, thinkingLevel: "off" });

    const setting: FauxResponseFactory = ({ messages }) => {
      const last = messages.findLast(({ role }) => role === "user" || role === "toolResult");
      if (last?.role === "toolResult") return says("Set.");
      const title = /Set (\w+) for chat \d+/.exec(JSON.stringify(last))![1]!;
      return uses("schedule_add", { ...DAILY, title });
    };
    f.faux.setResponses(Array.from({ length: 8 }, () => setting));
    // Each one asks for the side chat by its number, which decides nothing.
    const asked = Object.entries({ Main: main.id, Side: side, Telegram: channel.id, Hidden: hidden.id });
    await Promise.all(
      asked.map(async ([title, id]) => {
        const conversation = await f.zorro().harness.conversation(id, ctx);
        const text = `Set ${title} for chat ${side}`;
        const submission = await conversation!.submit(message(text, "owner"), ctx);
        assert.equal((await submission.wait(ctx)).status, "done");
      }),
    );
    const jobs = await f.jobs();
    const targets = Object.fromEntries(jobs.map(({ title, conversationId }) => [title, conversationId]));
    assert.deepEqual(targets, { Main: undefined, Side: side, Telegram: undefined, Hidden: undefined });

    for (const title of ["Telegram", "Hidden", "Side"]) {
      await f.run(jobs.find((job) => job.title === title)!.id, [says(`Done for ${title}.`)]);
      await f.until(title, async () => (await f.runs()).at(-1)?.reply === `Done for ${title}.`);
    }
    assert.equal((await f.prompts(main.id)).length, 2);
    assert.equal((await f.prompts(side)).length, 1);
    for (const { id } of [channel, hidden]) assert.deepEqual(await f.prompts(id), []);
  },
);

test("nothing is set from a side chat that was deleted meanwhile", options, async (t) => {
  const f = await fixture(t);
  const side = await f.side();
  const { harness, ctx } = f.zorro();
  await f.ask(side, [
    async () => {
      await harness.commit(async (tx) => {
        (await tx.doc(Threads)).threads[side]!.deleted = true;
      }, ctx);
      return uses("schedule_add", DAILY);
    },
    says("I could not."),
  ]);
  assert.deepEqual(await f.jobs(), []);
});

test("retries and repeats stay in the chat, and permissions trace the same task", options, async (t) => {
  const f = await fixture(t);
  const side = await f.side();
  const { id } = await f.add(side, DAILY);
  await f.run(id, [uses("outbox_send"), failing()]);
  await f.reaches("retrying");

  f.faux.setResponses([says("It is sent.")]);
  await f.reopenAfter(5_000);
  await f.reaches("done");
  assert.equal(f.outbox.sent, 1, "the retry goes on instead of starting again");
  assert.equal((await f.prompts(side)).length, 1);
  const [first] = await f.runs();
  assert.deepEqual([first!.attempts, first!.calls, first!.conversationId], [2, 1, side]);

  const [trace] = f.outbox.traces;
  assert.deepEqual([trace!.principal, trace!.source, trace!.untraced], ["background", "schedule", false]);
  assert.deepEqual(trace!.tasks, [{ id, title: DAILY.title }]);
  assert.deepEqual([trace!.current?.id, trace!.current?.run], [id, first!.id]);
  assert.ok(!JSON.stringify(trace).includes(SECRET));

  f.faux.setResponses([says("Watered.")]);
  await f.reopenAfter(DAY);
  await f.until("the next occurrence", async () => (await f.runs()).at(-1)?.reply === "Watered.");
  assert.deepEqual(
    (await f.runs()).map(({ trigger, conversationId }) => [trigger, conversationId]),
    [
      ["manual", side],
      ["schedule", side],
    ],
  );
  assert.equal((await f.prompts(side)).length, 2);
  assert.deepEqual(await f.prompts(f.zorro().main.id), []);
});

test("a due task waits until its busy chat is free", options, async (t) => {
  const f = await fixture(t);
  const side = await f.side();
  const { id } = await f.add(side, DAILY);
  const { ctx, harness, message, main } = f.zorro();
  const answer = held("Here you are.");
  f.faux.setResponses([answer.step, says("Watered.")]);
  const conversation = (await harness.conversation(side, ctx))!;
  const question = await conversation.submit(message("A long question", "owner"), ctx);
  await answer.asked;
  await f.must("/tasks/run", { id });
  // Its delivery parks on the answer under way.
  await f.until("the task to wait", async () => {
    const [job] = await f.jobs();
    return (await harness.getTask(job!.timer!, ctx))?.state.status === "waiting";
  });
  assert.deepEqual(await f.prompts(side), []);
  answer.release();
  assert.equal((await question.wait(ctx)).status, "done");
  await f.reaches("done");
  assert.equal((await f.runs()).at(-1)!.reply, "Watered.");
  assert.equal((await f.prompts(side)).length, 1);
  assert.deepEqual(await f.prompts(main.id), []);
});

test("Stop ends the run in the side chat only, and a pause keeps the target", options, async (t) => {
  const f = await fixture(t);
  const side = await f.side();
  const { id } = await f.add(side, DAILY);
  const { ctx, harness, main, message } = f.zorro();
  const [inMain, inSide] = [held("Main"), held("Side")];
  f.faux.setResponses([inMain.step, inSide.step]);
  await main.submit(message("A long question", "owner"), ctx);
  await inMain.asked;
  await f.must("/tasks/run", { id });
  await inSide.asked;
  await f.must("/tasks/stop", { id });
  await f.reaches("stopped");
  assert.equal((await f.runs()).at(-1)!.conversationId, side);
  assert.ok((await harness.snapshot(LiveDoc, main.id, ctx))?.run, "the main chat works on");
  assert.equal((await f.post("/tasks/stop", { id })).status, 409);
  inMain.release();
  await main.waitForIdle(ctx);

  await f.must("/tasks/pause", { id });
  f.faux.setResponses([says("Watered.")]);
  await f.reopenAfter(DAY);
  await f.settled();
  assert.equal(f.faux.getPendingResponseCount(), 1, "nothing runs while it is paused");
  await f.must("/tasks/resume", { id });
  await f.must("/tasks/run", { id });
  await f.reaches("done");
  assert.equal((await f.jobs())[0]!.conversationId, side);
  assert.equal((await f.prompts(side)).length, 2);
  assert.deepEqual(await f.prompts(f.zorro().main.id), []);
});

test(
  "a task whose chat was deleted before it was due is held, and never moves to the main chat",
  options,
  async (t) => {
    const f = await fixture(t);
    const side = await f.side();
    const { id } = await f.add(side, ONCE);
    await f.update(side, { deleted: true });
    f.faux.setResponses([says("This must not run.")]);
    await f.reopenAfter(60_000);
    await f.reaches("failed");

    const check = async () => {
      await f.settled();
      const [job] = await f.jobs();
      assert.deepEqual([job!.held, job!.conversationId, job!.sent], [true, side, undefined]);
      const { state, held: waits, error } = await f.task();
      assert.deepEqual([state, waits], ["failed", true]);
      assert.match(error!, /no longer available/);
      const [run, ...more] = await f.runs();
      assert.deepEqual([run!.conversationId, run!.attempts, more.length], [side, 0, 0]);
      for (const chatId of [side, f.zorro().main.id]) assert.deepEqual(await f.prompts(chatId), []);
      assert.equal(f.faux.getPendingResponseCount(), 1);
    };
    await check();
    assert.equal((await f.post("/tasks/run", { id })).status, 409);
    assert.equal((await f.post("/tasks/resume", { id })).status, 409);
    assert.equal((await f.post("/tasks/edit", { ...ONCE, id, at: "2027-01-05T12:00" })).status, 409);
    await f.reopenAfter(DAY);
    await check();
    await f.must("/tasks/delete", { id });
    assert.deepEqual(await f.jobs(), []);
  },
);

test("deleting the chat during a run holds the task, and what it did is not repeated", options, async (t) => {
  const f = await fixture(t);
  const side = await f.side();
  const { id } = await f.add(side, DAILY);
  const answer = held("Too late.");
  await f.run(id, [uses("outbox_send"), answer.step]);
  await answer.asked;
  await f.update(side, { deleted: true });
  await f.reaches("uncertain");
  const [job] = await f.jobs();
  assert.deepEqual([job!.held, job!.problem!.outcome, job!.conversationId], [true, "uncertain", side]);
  const [run] = await f.runs();
  assert.deepEqual([run!.conversationId, run!.calls], [side, 1]);
  assert.match(run!.error!, /no longer available.*not repeated/);

  f.faux.setResponses([says("This must not run.")]);
  await f.reopenAfter(2 * DAY);
  await f.settled();
  assert.equal(f.faux.getPendingResponseCount(), 1);
  assert.equal(f.outbox.sent, 1);
  assert.equal((await f.runs()).length, 1);
  assert.deepEqual(await f.prompts(f.zorro().main.id), []);
});

test("deleting the chat between two attempts ends the run", options, async (t) => {
  for (const acted of [false, true])
    await t.test(acted ? "after an action" : "before any action", async (t) => {
      const f = await fixture(t);
      const side = await f.side();
      const { id } = await f.add(side, DAILY);
      await f.run(id, [...(acted ? [uses("outbox_send")] : []), failing()]);
      await f.reaches("retrying");
      await f.update(side, { deleted: true });
      f.faux.setResponses([says("This must not run.")]);
      await f.reopenAfter(5_000);
      await f.reaches(acted ? "uncertain" : "failed");
      await f.settled();
      const [job] = await f.jobs();
      assert.deepEqual([job!.held, job!.sent], [true, undefined]);
      const [run] = await f.runs();
      assert.deepEqual([run!.attempts, run!.conversationId], [1, side]);
      assert.equal(f.faux.getPendingResponseCount(), 1);
      assert.equal(f.outbox.sent, acted ? 1 : 0);
      assert.deepEqual(await f.prompts(f.zorro().main.id), []);
    });
});

test(
  "without the chat plugin a side chat's task is held, and it can run there once that is back",
  options,
  async (t) => {
    const f = await fixture(t);
    const side = await f.side();
    const { id } = await f.add(side, ONCE);
    f.faux.setResponses([says("Check the oven.")]);
    await f.reopenAfter(60_000, { schedule });
    await f.reaches("failed");
    await f.settled();
    assert.equal((await f.jobs())[0]!.held, true);
    assert.equal(f.faux.getPendingResponseCount(), 1);
    assert.deepEqual(await f.prompts(f.zorro().main.id), []);

    await f.reopenAfter(1_000);
    await f.must("/tasks/resume", { id });
    await f.until("the reminder", async () => (await f.jobs()).length === 0);
    assert.equal((await f.prompts(side)).length, 1);
    assert.deepEqual(await f.prompts(f.zorro().main.id), []);
  },
);
