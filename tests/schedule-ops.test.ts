import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import {
  createModels,
  type FauxResponseStep,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { createActionsPlugin } from "../plugins/actions/index.ts";
import schedule from "../plugins/schedule/index.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import { type Plugin, say } from "../src/plugin.ts";

type Run = {
  outcome: string;
  trigger: string;
  reason?: string;
  attempts: number;
  dueAt: number;
  reply?: string;
  error?: string;
  missed?: number;
  calls?: number;
  failedCalls?: number;
  requests?: { href: string; id?: string }[];
};
type Task = {
  id: string;
  title: string;
  state: string;
  held: boolean;
  nextAt?: number;
  retryAt?: number;
  error?: string;
  attempts: number;
  maxAttempts: number;
  overdue: boolean;
  dueAt?: number;
  missed: number;
  runs: Run[];
};

const START = Date.parse("2027-01-02T12:00Z");
const DAY = 86_400_000;
const daily = { title: "Briefing", task: "Write the briefing", cron: "0 8 * * *" };

const failing = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "Test model rejected" });
const uses = (name: string, args: Record<string, string> = {}) =>
  fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });

/** A real harness with a scripted model, a clock the test moves, and tools that only take notes. */
function fixture(t: TestContext, options: Record<string, unknown> = {}) {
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
    plugins: { schedule: options },
  };
  const home = mkdtempSync(join(tmpdir(), "zorro-schedule-ops-"));

  /** What reached the world outside. `mode` decides what the tool says about it. */
  const outbox = { sent: 0, mode: "ok" as "ok" | "lost" };
  const effects: Plugin = () => ({
    extension: {
      tools: [
        defineTool({
          name: "outbox_send",
          description: "Send something.",
          parameters: obj({}),
          execute: async () => {
            outbox.sent++;
            return outbox.mode === "ok"
              ? say("Sent.")
              : { ...say("The connection was lost."), isError: true };
          },
        }),
      ],
    },
  });
  const actions = createActionsPlugin({
    available: () => true,
    execute: async () => ({ status: "succeeded", result: "Simulated action." }),
  });

  let app: Awaited<ReturnType<typeof openZorro>> | undefined;
  t.after(async () => {
    await app?.close();
    rmSync(home, { recursive: true, force: true });
  });
  const open = async () => {
    app = await openZorro({ config, home, models, persona: "test", plugins: { actions, effects, schedule } });
  };
  const get = async <T>(path: string) => {
    const response = (await app!.fetch(new Request(`http://localhost${path}`))) as Response;
    assert.equal(response.status, 200);
    return (await response.json()) as T;
  };
  const post = async (path: string, body: unknown) =>
    (await app!.fetch(
      new Request(`http://localhost${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    )) as Response;
  const tasks = async () => (await get<{ tasks: Task[] }>("/tasks/data")).tasks;
  const until = async (check: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 300; i++) {
      if (await check()) return;
      await setTimeout(10);
    }
    assert.fail(`Timed out: ${JSON.stringify(await tasks())}`);
  };
  const ask = async (text: string, steps: FauxResponseStep[]) => {
    faux.setResponses(steps);
    const { main, ctx, message } = app!.zorro;
    const submission = await main.submit(message(text, "owner"), ctx);
    assert.equal((await submission.wait(ctx)).status, "done");
  };
  return {
    faux,
    config,
    outbox,
    open,
    get,
    post,
    tasks,
    until,
    ask,
    first: async () => (await tasks())[0]!,
    /** Waits until the newest run of the first task has this outcome. */
    reaches: (outcome: string) => until(async () => (await tasks())[0]?.runs[0]?.outcome === outcome),
    settled: () => until(() => !app!.zorro.harness.wake().active),
    wakeAt: () => app!.zorro.harness.wake().at,
    /** Restarts Zorro at a later time, as timers follow the real clock and not the mocked one. */
    async reopenAfter(milliseconds: number) {
      await app!.close();
      now += milliseconds;
      await open();
    },
    async add(input: { title: string; task: string; at?: string; cron?: string }) {
      await ask("Set a task.", [uses("schedule_add", input), fauxAssistantMessage("Set.")]);
      return (await tasks()).find((task) => task.title === input.title)!.id;
    },
    async run(id: string, steps: FauxResponseStep[]) {
      faux.setResponses(steps);
      assert.equal((await post("/tasks/run", { id })).status, 200);
    },
    /** The messages the scheduler wrote to the chat, newest first. */
    async prompts() {
      const { main, ctx } = app!.zorro;
      return (await main.entries({}, 200, undefined, ctx)).items.flatMap((entry) => {
        const data = entry.data as { source?: string; text?: string } | undefined;
        return data?.source === "schedule" ? [data.text!] : [];
      });
    },
  };
}

test("a reminder stops after its last attempt, keeps the chat usable and can be retried by hand", async (t) => {
  const zorro = fixture(t, { maxAttempts: 2 });
  await zorro.open();
  const id = await zorro.add({ title: "Oven", task: "Check the oven", at: "2027-01-02T12:01" });
  zorro.faux.setResponses([failing()]);
  await zorro.reopenAfter(60_000);
  await zorro.reaches("retrying");
  let task = await zorro.first();
  assert.deepEqual(
    [task.state, task.attempts, task.maxAttempts, task.retryAt, task.overdue],
    ["retrying", 1, 2, START + 65_000, true],
  );

  zorro.faux.setResponses([failing(), fauxAssistantMessage("This must not be used by the task.")]);
  await zorro.reopenAfter(5_000);
  await zorro.reaches("exhausted");
  await zorro.settled();
  task = await zorro.first();
  assert.deepEqual([task.state, task.held, task.attempts, task.retryAt], ["exhausted", true, 2, undefined]);
  assert.match(task.error!, /Test model rejected/);
  assert.equal(zorro.wakeAt(), undefined);
  assert.equal(zorro.faux.getPendingResponseCount(), 1);

  // Neither time nor a restart starts it again, and the owner can still talk to Zorro.
  await zorro.reopenAfter(DAY);
  await zorro.settled();
  assert.equal(zorro.faux.getPendingResponseCount(), 1);
  await zorro.ask("Hello?", [fauxAssistantMessage("Hello!")]);
  assert.equal((await zorro.first()).state, "exhausted");

  await zorro.run(id, [fauxAssistantMessage("Check the oven.")]);
  await zorro.until(async () => (await zorro.tasks()).length === 0);
  const { items } = await zorro.get<{ items: { id: string; outcome: string }[] }>("/tasks/activity");
  assert.deepEqual(
    items.filter((item) => item.id.startsWith("run:")).map((item) => item.outcome),
    ["done", "exhausted"],
  );
});

test("a repeating task that keeps failing waits for the owner and counts what it missed", async (t) => {
  const zorro = fixture(t, { maxAttempts: 1, maxFailedRuns: 2 });
  await zorro.open();
  const id = await zorro.add(daily);
  await zorro.run(id, [failing()]);
  await zorro.reaches("exhausted");
  let task = await zorro.first();
  assert.deepEqual([task.state, task.held, task.nextAt], ["exhausted", false, START + 20 * 3_600_000]);

  await zorro.run(id, [failing()]);
  await zorro.until(async () => (await zorro.first()).held);
  await zorro.settled();
  assert.equal((await zorro.first()).nextAt, undefined);
  assert.equal(zorro.wakeAt(), undefined);

  zorro.faux.setResponses([fauxAssistantMessage("This must not run.")]);
  await zorro.reopenAfter(3 * DAY);
  await zorro.settled();
  assert.equal(zorro.faux.getPendingResponseCount(), 1);
  assert.equal((await zorro.first()).missed, 3);

  assert.equal((await zorro.post("/tasks/resume", { id })).status, 200);
  task = await zorro.first();
  assert.deepEqual([task.held, task.missed, task.nextAt], [false, 3, Date.parse("2027-01-06T08:00Z")]);
  await zorro.until(() => zorro.wakeAt() === task.nextAt);
  await zorro.run(id, [fauxAssistantMessage("Here it is.")]);
  await zorro.reaches("done");
  assert.equal((await zorro.first()).state, "scheduled");
});

test("a retry continues after an action with a clear result instead of asking for it again", async (t) => {
  const zorro = fixture(t);
  await zorro.open();
  const id = await zorro.add(daily);
  await zorro.run(id, [uses("outbox_send"), failing()]);
  await zorro.reaches("retrying");
  zorro.faux.setResponses([fauxAssistantMessage("It is sent.")]);
  await zorro.reopenAfter(5_000);
  await zorro.reaches("done");
  const [run] = (await zorro.first()).runs;
  assert.deepEqual([run!.attempts, run!.calls, run!.failedCalls], [2, 1, undefined]);
  assert.equal(zorro.outbox.sent, 1);
  assert.equal((await zorro.prompts()).length, 1);
});

test("an unanswered attempt keeps its refusal when the retry finishes after restart", async (t) => {
  const zorro = fixture(t);
  await zorro.open();
  const id = await zorro.add(daily);
  const rule = { kind: "browser_open", connector: "local", attended: "ask", unattended: "deny" };
  assert.equal((await zorro.post("/actions/rule", rule)).status, 200);
  await zorro.run(id, [
    uses("browser_open", { url: "https://example.com/page", why: "Requested by task." }),
    failing(),
  ]);
  await zorro.reaches("retrying");
  zorro.faux.setResponses([fauxAssistantMessage("Finished.")]);
  await zorro.reopenAfter(5_000);
  await zorro.reaches("blocked");
  const [run] = (await zorro.first()).runs;
  assert.equal(run!.attempts, 2);
  assert.match(run!.error!, /was refused/);
});

test("an attempt that may have done something is not repeated without the owner", async (t) => {
  const zorro = fixture(t);
  await zorro.open();
  const id = await zorro.add({ title: "Invoice", task: "Send the invoice", at: "2027-01-02T12:01" });
  zorro.outbox.mode = "lost";
  zorro.faux.setResponses([uses("outbox_send"), failing()]);
  await zorro.reopenAfter(60_000);
  await zorro.reaches("uncertain");
  zorro.faux.setResponses([fauxAssistantMessage("This must not run.")]);
  await zorro.reopenAfter(DAY);
  await zorro.settled();
  assert.equal(zorro.faux.getPendingResponseCount(), 1);
  const task = await zorro.first();
  assert.deepEqual([task.state, task.held, task.runs[0]!.failedCalls], ["uncertain", true, 1]);
  assert.match(task.error!, /not repeated/);
  assert.equal(zorro.outbox.sent, 1);

  await zorro.run(id, [fauxAssistantMessage("It had arrived already.")]);
  await zorro.until(async () => (await zorro.tasks()).length === 0);
  const [prompt] = await zorro.prompts();
  assert.match(prompt!, /^Requested now: "Invoice"/);
  assert.match(prompt!, /Check what was done before you repeat anything/);
  assert.equal(zorro.outbox.sent, 1);
});

test("an answer is not called done when its action waits, was refused or failed", async (t) => {
  const zorro = fixture(t);
  await zorro.open();
  const id = await zorro.add(daily);
  const visit = () => uses("browser_open", { url: "https://example.com/page", why: "The task asks for it." });

  await zorro.run(id, [visit(), fauxAssistantMessage("I opened it.")]);
  await zorro.reaches("submitted");
  const { actions } = await zorro.get<{ actions: { id: string; status: string }[] }>("/actions");
  assert.equal(actions[0]!.status, "pending");
  let [run] = (await zorro.first()).runs;
  assert.deepEqual(run!.requests, [{ href: "/desk#actions", id: actions[0]!.id }]);
  assert.equal(run!.reply, "I opened it.");
  assert.equal((await zorro.first()).state, "scheduled");

  const rule = { kind: "browser_open", connector: "local", attended: "ask", unattended: "deny" };
  assert.equal((await zorro.post("/actions/rule", rule)).status, 200);
  await zorro.run(id, [visit(), fauxAssistantMessage("I opened it.")]);
  await zorro.reaches("blocked");
  [run] = (await zorro.first()).runs;
  assert.match(run!.error!, /was refused/);
  assert.equal((await zorro.first()).state, "blocked");

  zorro.outbox.mode = "lost";
  await zorro.run(id, [uses("outbox_send"), fauxAssistantMessage("All sent.")]);
  await zorro.reaches("failed");
  [run] = (await zorro.first()).runs;
  assert.deepEqual([run!.reply, run!.error], ["All sent.", "The connection was lost."]);
});

test("one late run stands for the times that passed while Zorro was off", async (t) => {
  const zorro = fixture(t);
  await zorro.open();
  await zorro.add(daily);
  zorro.faux.setResponses([failing()]);
  await zorro.reopenAfter(3 * DAY);
  await zorro.reaches("retrying");
  const due = Date.parse("2027-01-03T08:00Z");
  let task = await zorro.first();
  assert.deepEqual([task.overdue, task.dueAt, task.missed], [true, due, 2]);
  assert.match((await zorro.prompts())[0]!, /It was due Jan 3, 2027.*2 later times that passed/s);

  zorro.faux.setResponses([fauxAssistantMessage("Good afternoon.")]);
  await zorro.reopenAfter(5_000);
  await zorro.reaches("done");
  task = await zorro.first();
  assert.deepEqual(
    [task.overdue, task.missed, task.runs.length, task.nextAt],
    [false, 2, 1, Date.parse("2027-01-06T08:00Z")],
  );
  const [run] = task.runs;
  assert.deepEqual([run!.trigger, run!.dueAt, run!.missed, run!.attempts], ["schedule", due, 2, 2]);
  assert.match(run!.reason!, /started late/);
});

test("a repeating task follows the owner's clock to another timezone", async (t) => {
  const zorro = fixture(t);
  await zorro.open();
  await zorro.add(daily);
  assert.equal((await zorro.first()).nextAt, Date.parse("2027-01-03T08:00Z"));
  zorro.config.timezone = "America/Indiana/Indianapolis";
  await zorro.reopenAfter(1_000);
  // It is 7:00 on January 2 there, so 8:00 is still to come that day and nothing was missed.
  const { nextAt, missed, overdue } = await zorro.first();
  const due = Date.parse("2027-01-02T13:00Z");
  assert.deepEqual([nextAt, missed, overdue], [due, 0, false]);
  await zorro.until(() => zorro.wakeAt() === due);

  // Two days later it is 7:00 again: January 2 is run late, January 3 was missed, and January 4 is next.
  zorro.faux.setResponses([fauxAssistantMessage("Good morning.")]);
  await zorro.reopenAfter(2 * DAY);
  await zorro.reaches("done");
  const task = await zorro.first();
  assert.deepEqual(
    [task.runs.length, task.runs[0]!.dueAt, task.runs[0]!.missed, task.missed, task.nextAt],
    [1, due, 1, 1, Date.parse("2027-01-04T13:00Z")],
  );
});

test("a job that is too large or has no fixed rule is not set", async (t) => {
  const zorro = fixture(t);
  await zorro.open();
  const refused = [
    { ...daily, title: "x".repeat(201) },
    { ...daily, title: " " },
    { ...daily, task: "x".repeat(20_001) },
    { ...daily, cron: "* * * * * *" },
    { ...daily, cron: "H 8 * * *" },
    { ...daily, cron: `${"0,".repeat(100)}0 8 * * *` },
  ];
  for (const input of refused)
    await zorro.ask("Set it.", [uses("schedule_add", input), fauxAssistantMessage("I could not.")]);
  assert.deepEqual(await zorro.tasks(), []);
  const { items } = await zorro.get<{ items: { outcome: string }[] }>("/tasks/activity");
  assert.deepEqual(
    items.map((item) => item.outcome),
    refused.map(() => "failed"),
  );
  await zorro.add({ ...daily, cron: "0 8 * MAR THU" });
});
