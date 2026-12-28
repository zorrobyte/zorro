/** Goals and the real schedule together: a goal's own tasks go with it, in one commit, and nothing else does. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import {
  createModels,
  type FauxResponseFactory,
  type FauxResponseStep,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { createActionsPlugin } from "../plugins/actions/index.ts";
import type { ActionRecord } from "../plugins/actions/state.ts";
import type { Action } from "../plugins/actions/types.ts";
import type { Plan } from "../plugins/goals/deletion.ts";
import { DEFAULT_CRON } from "../plugins/goals/execution.ts";
import goals from "../plugins/goals/index.ts";
import schedule from "../plugins/schedule/index.ts";
import { History, type Run, Schedule } from "../plugins/schedule/state.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import { type Plugin, say } from "../src/plugin.ts";

const options = { timeout: 30_000 };
const START = Date.parse("2027-01-02T12:00Z");
const daily = { title: "Briefing", task: "Write the briefing", cron: "0 8 * * *" };
const movers = { title: "Call movers", task: "Remind me to call the movers", at: "2027-01-02T12:30" };
const plants = { title: "Water plants", task: "Water the plants", at: "2027-01-05T09:00" };
const backup = { title: "Backup", task: "Check the backup", at: "2027-01-06T09:00" };
const execution = {
  action: "save",
  task: "Find a quiet meeting room and draft a booking request.",
  cron: DEFAULT_CRON,
};

type Execution = {
  task?: { id: string; task: string; cron: string; nextAt: number; paused?: true; busy: boolean };
  runs: Run[];
  suspended: boolean;
};

type Task = { id: string; title: string; state: string; runs: { outcome: string }[] };

const failing = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "Test model rejected" });
const uses = (name: string, args: Record<string, string> = {}) =>
  fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
/** An answer that never comes, until it is stopped. */
const hanging: FauxResponseFactory = async (_context, request) => {
  const signal = request?.signal;
  if (signal && !signal.aborted)
    await new Promise<void>((resolve) => {
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
  return fauxAssistantMessage("", { stopReason: "aborted" });
};

/** A real harness in a home of its own, with a scripted model, a clock the test moves and a tool that only counts. */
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
  const outbox = { sent: 0 };
  const effects: Plugin = () => ({
    extension: {
      tools: [
        defineTool({
          name: "outbox_send",
          description: "Send something.",
          parameters: obj({}),
          execute: async () => {
            outbox.sent++;
            return { ...say("The connection was lost."), isError: true };
          },
        }),
      ],
    },
  });
  const acted: Action[] = [];
  const actions = createActionsPlugin({
    available: () => true,
    execute: async (action) => {
      acted.push(action);
      return { status: "succeeded", result: "Simulated action." };
    },
  });
  const home = mkdtempSync(join(tmpdir(), "zorro-goal-jobs-"));
  const everything: Record<string, Plugin> = { goals, effects, schedule, actions };
  const open = (plugins: Record<string, Plugin>) =>
    openZorro({ config, home, models, persona: "test", plugins });
  let app: Awaited<ReturnType<typeof openZorro>> | undefined;
  t.after(async () => {
    await app?.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  app = await open(everything);

  const send = async (path: string, body: object) =>
    app!.fetch(
      new Request(`http://localhost${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  const ok = async (path: string, body: object) => {
    const response = await send(path, body);
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  const read = async (path: string) => {
    const response = await app!.fetch(new Request(`http://localhost${path}`));
    assert.equal(response.status, 200);
    return response.json();
  };
  const tasks = async () => ((await read("/tasks/data")) as { tasks: Task[] }).tasks;
  const until = async (check: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 500; i++) {
      if (await check()) return;
      await setTimeout(10);
    }
    assert.fail("Timed out");
  };
  return {
    acted,
    outbox,
    ok,
    read,
    send,
    tasks,
    until,
    zorro: () => app!.zorro,
    goalTitles: async () =>
      ((await read("/goals")) as { goals: { title: string }[] }).goals.map(({ title }) => title),
    taskIds: async () => (await tasks()).map(({ id }) => id).sort(),
    task: async (id: string) => (await tasks()).find((task) => task.id === id),
    execution: async (id: string) => (await read(`/goals/execution?id=${id}`)) as Execution,
    history: async () => {
      const log = await app!.zorro.harness.snapshot(History, app!.zorro.ctx);
      return { runs: log?.runs ?? [], changes: log?.changes ?? [] };
    },
    /** Has the model set a task, as it would when asked in the chat. */
    async add(input: { title: string; task: string; at?: string; cron?: string }) {
      faux.setResponses([uses("schedule_add", input), fauxAssistantMessage("Set.")]);
      const { main, ctx, message } = app!.zorro;
      const submission = await main.submit(message("Set a task.", "owner"), ctx);
      assert.equal((await submission.wait(ctx)).status, "done");
      const added = (await tasks()).find((task) => task.title === input.title);
      assert.ok(added);
      return added.id;
    },
    async run(id: string, steps: FauxResponseStep[]) {
      faux.setResponses(steps);
      await ok("/tasks/run", { id });
    },
    responses: (steps: FauxResponseStep[]) => faux.setResponses(steps),
    goal: async (title: string, parent?: string) =>
      ((await ok("/goals", { title, parent })) as { goal: { id: string } }).goal.id,
    link: (id: string, ref: string, owned?: boolean) =>
      ok("/goals/link", { id, kind: "task", ref, title: `Link ${ref}`, owned }),
    preview: async (id: string) => (await ok("/goals/delete/preview", { id })) as Plan,
    erase: (id: string, confirm: string) => ok("/goals/delete", { id, confirm }),
    async refused(id: string, confirm?: string) {
      const response = await send("/goals/delete", { id, confirm });
      return [response.status, ((await response.json()) as { error?: string }).error ?? ""] as const;
    },
    /** Waits until nothing is under way and the next alarm is at this time, or there is none. */
    alarmAt: (at: number | undefined) =>
      until(() => {
        const wake = app!.zorro.harness.wake();
        return !wake.active && wake.at === at;
      }),
    /** Restarts Zorro at a later time, as timers follow the real clock and not the mocked one. */
    async reopenAfter(milliseconds: number, plugins = everything) {
      await app!.close();
      now += milliseconds;
      app = await open(plugins);
    },
  };
}

test("a goal takes all its own tasks and their alarms, and leaves every other task", options, async (t) => {
  const f = await fixture(t);
  const own1 = await f.add(movers);
  const own2 = await f.add(daily);
  const linked = await f.add(plants);
  const shared = await f.add(backup);
  await f.run(own2, [fauxAssistantMessage("Three meetings today.")]);
  await f.until(async () => (await f.task(own2))?.runs[0]?.outcome === "done");

  const id = await f.goal("Move house");
  const part = await f.goal("Sell the flat", id);
  const other = await f.goal("Read more");
  await f.link(id, own1, true);
  await f.link(part, own2, true);
  await f.link(id, linked);
  await f.link(id, shared, true);
  await f.link(other, shared);
  await f.alarmAt(Date.parse("2027-01-02T12:30Z"));

  const before = await f.history();
  const plan = await f.preview(id);
  assert.deepEqual(plan.jobs, [
    { id: own1, title: "Call movers" },
    { id: own2, title: "Briefing" },
  ]);
  assert.deepEqual(plan.kept.map(({ ref }) => ref).sort(), [linked, shared].sort());
  assert.deepEqual([plan.gone, plan.blocked], [[], []]);
  assert.equal((await f.tasks()).length, 4, "looking changes nothing");
  assert.deepEqual(await f.history(), before);

  await f.erase(id, plan.token);
  assert.deepEqual(await f.goalTitles(), ["Read more"]);
  assert.deepEqual(await f.taskIds(), [linked, shared].sort());
  // Only the alarms of the tasks that stay are left.
  await f.alarmAt(Date.parse("2027-01-05T09:00Z"));

  // The history keeps what was there, and has one deletion by the owner for each task.
  const after = await f.history();
  assert.deepEqual(after.runs, before.runs);
  assert.deepEqual(after.changes.slice(0, before.changes.length), before.changes);
  assert.deepEqual(
    after.changes.slice(before.changes.length).map(({ jobId, by, what }) => [jobId, by, what]),
    [
      [own1, "owner", "deleted"],
      [own2, "owner", "deleted"],
    ],
  );

  await f.reopenAfter(60_000);
  assert.deepEqual(await f.goalTitles(), ["Read more"]);
  assert.deepEqual(await f.taskIds(), [linked, shared].sort());
  await f.alarmAt(Date.parse("2027-01-05T09:00Z"));
  assert.deepEqual(await f.history(), after);
  assert.equal((await f.refused(id, plan.token))[0], 404);
});

test("a confirmation fits only the tasks as they were shown, also after a restart", options, async (t) => {
  const f = await fixture(t);
  const own = await f.add(daily);
  const id = await f.goal("Move house");
  await f.link(id, own, true);
  assert.equal((await f.refused(id))[0], 400);
  assert.equal((await f.refused(id, "yes"))[0], 409);

  const changes = [
    // The title stays the same, so only the task itself tells.
    () => f.ok("/tasks/edit", { id: own, ...daily, task: "Write a longer briefing" }),
    () => f.ok("/tasks/edit", { id: own, ...daily, cron: "0 9 * * *" }),
    () => f.ok("/tasks/pause", { id: own }),
    () => f.ok("/tasks/resume", { id: own }),
    async () => {
      await f.run(own, [failing()]);
      await f.until(async () => (await f.task(own))?.runs[0]?.outcome === "retrying");
    },
  ];
  for (const change of changes) {
    const { token } = await f.preview(id);
    await change();
    assert.deepEqual(await f.refused(id, token), [
      409,
      "Something changed meanwhile. Look again at what is deleted.",
    ]);
    assert.deepEqual(await f.taskIds(), [own]);
  }

  // A run that waits for its retry ends with the task, and the retry does not come.
  const { token, blocked } = await f.preview(id);
  assert.deepEqual(blocked, []);
  await f.reopenAfter(1_000);
  await f.erase(id, token);
  assert.deepEqual([await f.goalTitles(), await f.taskIds()], [[], []]);
  await f.alarmAt(undefined);
  assert.equal((await f.history()).runs.at(-1)!.outcome, "cancelled");
  await f.reopenAfter(86_400_000);
  await f.alarmAt(undefined);
  assert.equal((await f.history()).runs.length, 1);
});

test("a goal stays while one of its tasks runs, and so do its other tasks", options, async (t) => {
  const f = await fixture(t);
  const busy = await f.add(daily);
  const idle = await f.add(movers);
  const id = await f.goal("Move house");
  await f.link(id, busy, true);
  await f.link(id, idle, true);
  const { token } = await f.preview(id);

  await f.run(busy, [hanging]);
  await f.until(async () => (await f.task(busy))?.state === "running");
  const plan = await f.preview(id);
  assert.deepEqual(plan.jobs, [{ id: idle, title: "Call movers" }]);
  assert.deepEqual(plan.blocked, [
    { id: busy, title: "Briefing (running now, and may already have changed something)" },
  ]);
  for (const confirm of [token, plan.token]) {
    const [status, error] = await f.refused(id, confirm);
    assert.equal(status, 409);
    assert.match(error, /Briefing \(running now, and may already have changed something\)/);
  }

  // The schedule looks for itself too, before it deletes the first one.
  const { harness, services, ctx } = f.zorro();
  const remove = (ids: string[]) => harness.commit((tx) => services.goalJobs!.remove(tx, ids), ctx);
  const saved = await f.history();
  await assert.rejects(remove([idle, busy]), /running now/);
  await assert.rejects(remove([idle, "gone00"]), /is gone/);
  assert.deepEqual(await f.taskIds(), [busy, idle].sort());
  assert.deepEqual(await f.history(), saved);
  assert.deepEqual(await f.goalTitles(), ["Move house"]);

  await f.ok("/tasks/stop", { id: busy });
  await f.until(async () => (await f.task(busy))?.runs[0]?.outcome === "stopped");
  assert.equal((await f.refused(id, plan.token))[0], 409);
  await f.erase(id, (await f.preview(id)).token);
  assert.deepEqual([await f.goalTitles(), await f.taskIds()], [[], []]);
  await f.alarmAt(undefined);
  assert.equal((await f.history()).runs[0]!.outcome, "stopped");
});

test("the owner is told when a task may already have done something", options, async (t) => {
  const f = await fixture(t);
  const own = await f.add(daily);
  const id = await f.goal("Move house");
  await f.link(id, own, true);
  await f.run(own, [uses("outbox_send"), failing()]);
  await f.until(async () => (await f.task(own))?.runs[0]?.outcome === "uncertain");

  const plan = await f.preview(id);
  assert.deepEqual(plan.jobs, [
    { id: own, title: "Briefing (an earlier run may already have changed something)" },
  ]);
  assert.deepEqual(plan.blocked, []);
  await f.erase(id, plan.token);
  assert.deepEqual(await f.taskIds(), []);
  assert.equal(f.outbox.sent, 1);
  assert.equal((await f.history()).runs[0]!.outcome, "uncertain");
});

test("a one-time task that is done counts as gone and keeps its history", options, async (t) => {
  const f = await fixture(t);
  const own = await f.add(movers);
  const id = await f.goal("Move house");
  await f.link(id, own, true);
  const { token, jobs } = await f.preview(id);
  assert.deepEqual(jobs, [{ id: own, title: "Call movers" }]);

  await f.run(own, [fauxAssistantMessage("Call the movers.")]);
  await f.until(async () => (await f.tasks()).length === 0);
  assert.match((await f.refused(id, token))[1], /Something changed/);
  const plan = await f.preview(id);
  assert.deepEqual([plan.jobs, plan.gone], [[], [{ id: own, title: `Link ${own}` }]]);
  const before = await f.history();
  await f.erase(id, plan.token);
  assert.deepEqual(await f.goalTitles(), []);
  assert.deepEqual(await f.history(), before);
  assert.deepEqual(
    before.runs.map(({ jobId, outcome }) => [jobId, outcome]),
    [[own, "done"]],
  );
});

test("without the schedule a goal keeps its own tasks until they are unlinked", options, async (t) => {
  const f = await fixture(t);
  const own = await f.add(plants);
  const kept = await f.add(backup);
  const id = await f.goal("Move house");
  const other = await f.goal("Read more");
  await f.link(id, own, true);
  await f.link(other, kept, true);

  await f.reopenAfter(1_000, { goals });
  const plan = await f.preview(id);
  assert.deepEqual([plan.jobs, plan.blocked], [[], [{ id: own, title: `Link ${own}` }]]);
  assert.match((await f.refused(id, plan.token))[1], /Unlink them first/);
  await f.ok("/goals/unlink", { id: other, kind: "task", ref: kept });
  await f.erase(other, (await f.preview(other)).token);
  assert.deepEqual(await f.goalTitles(), ["Move house"]);
  const saved = await f.zorro().harness.snapshot(Schedule, f.zorro().ctx);
  assert.deepEqual(Object.keys(saved!.jobs).sort(), [own, kept].sort());

  // Once it is back on, the goal takes its own task, and the unlinked one still comes.
  await f.reopenAfter(1_000);
  await f.erase(id, (await f.preview(id)).token);
  assert.deepEqual(await f.taskIds(), [kept]);
  await f.alarmAt(Date.parse("2027-01-06T09:00Z"));
});

test(
  "explicit opt-in creates one owned schedule that wakes after restart and keeps approval and run evidence",
  options,
  async (t) => {
    const f = await fixture(t);
    const id = await f.goal("Organize a workshop");
    assert.deepEqual(await f.taskIds(), []);
    for (const invalid of [
      { ...execution, task: " " },
      { ...execution, cron: "invalid" },
    ])
      assert.equal((await f.send("/goals/execution", { id, ...invalid })).status, 400);
    assert.deepEqual(await f.taskIds(), []);
    await Promise.all([
      f.ok("/goals/execution", { id, ...execution }),
      f.ok("/goals/execution", { id, ...execution }),
    ]);
    const { task } = await f.execution(id);
    assert.ok(task);
    assert.deepEqual(await f.taskIds(), [task.id]);
    assert.deepEqual(
      (await f.preview(id)).jobs.map((job) => job.id),
      [task.id],
    );
    assert.equal(task.task, execution.task);
    assert.equal(task.nextAt, Date.parse("2027-01-04T09:00Z"));
    assert.deepEqual(
      (await f.history()).changes.map(({ what }) => what),
      ["created"],
    );
    await f.alarmAt(task.nextAt);

    f.responses([
      (context) => {
        assert.match(JSON.stringify(context), /Find a quiet meeting room and draft a booking request/);
        return uses("browser_open", { url: "https://example.test/meeting", why: "Check the room listing." });
      },
      fauxAssistantMessage("The room listing is awaiting approval."),
    ]);
    await f.reopenAfter(task.nextAt - START + 1);
    await f.until(async () => (await f.execution(id)).runs[0]?.outcome === "submitted");
    const [run] = (await f.execution(id)).runs;
    const [proposal] = ((await f.read("/actions")) as { actions: ActionRecord[] }).actions;
    assert.ok(proposal);
    assert.equal(proposal.status, "pending");
    assert.deepEqual([proposal.origin?.source, proposal.origin?.attended], ["schedule", false]);
    assert.deepEqual(f.acted, []);
    assert.deepEqual(
      [run?.trigger, run?.requests],
      ["schedule", [{ href: "/desk#actions", id: proposal.id }]],
    );
    const { goals: saved } = (await f.read("/goals")) as {
      goals: { status: string; links: { owned?: true }[] }[];
    };
    assert.equal(saved[0]?.status, "active");
    assert.equal(saved[0]?.links[0]?.owned, true);

    f.responses([fauxAssistantMessage("The approved listing was opened.")]);
    await f.ok("/actions/decide", { id: proposal.id, decision: "approve" });
    await f.until(() => f.acted.length === 1);
    assert.equal((await f.execution(id)).runs[0]?.outcome, "submitted");
  },
);

test(
  "an inactive goal stops scheduling work, preserves its live run and requires explicit resumption",
  options,
  async (t) => {
    const f = await fixture(t);
    const id = await f.goal("Build a portfolio");
    await f.ok("/goals/execution", { id, ...execution });
    const { task } = await f.execution(id);
    assert.ok(task);
    f.responses([hanging]);
    await f.ok("/goals/execution", { id, action: "run" });
    await f.until(async () => (await f.execution(id)).task?.busy === true);
    assert.equal((await f.send("/tasks/delete", { id: task.id })).status, 409);
    await f.ok("/goals", { id, status: "done" });
    assert.equal((await f.execution(id)).suspended, true);
    assert.equal((await f.execution(id)).task?.paused, true);
    assert.equal((await f.execution(id)).runs[0]?.outcome, "running");
    await f.ok("/tasks/stop", { id: task.id });
    await f.until(async () => (await f.execution(id)).runs[0]?.outcome === "stopped");
    await f.alarmAt(undefined);
    for (const action of ["run", "resume"])
      assert.equal((await f.send(`/tasks/${action}`, { id: task.id })).status, 409);
    assert.equal((await f.send("/goals/execution", { id, ...execution })).status, 409);
    await f.reopenAfter(14 * 86_400_000);
    await f.alarmAt(undefined);
    await f.ok("/goals", { id, status: "active" });
    assert.equal((await f.send("/goals/execution", { id, action: "run" })).status, 409);
    await f.ok("/goals/execution", { id, action: "resume" });
    const resumed = await f.execution(id);
    assert.deepEqual(
      [resumed.task?.id, resumed.task?.nextAt, resumed.suspended],
      [task.id, Date.parse("2027-01-18T09:00Z"), false],
    );
    await f.alarmAt(resumed.task!.nextAt);
    await f.erase(id, (await f.preview(id)).token);
    await f.alarmAt(undefined);
    assert.deepEqual(await f.taskIds(), []);
    assert.equal((await f.history()).runs[0]!.outcome, "stopped");
  },
);

test(
  "lifecycle suspension is durable when the scheduler is off, and a deleted task can be replaced",
  options,
  async (t) => {
    const f = await fixture(t);
    const main = await f.goal("Learn engraving");
    const id = await f.goal("Practice with wood", main);
    await f.ok("/goals/execution", { id, ...execution });
    const { task } = await f.execution(id);
    assert.ok(task);
    assert.equal((await f.send("/goals/unlink", { id, kind: "task", ref: task.id })).status, 409);
    await f.run(task.id, [fauxAssistantMessage("Draft saved.")]);
    await f.until(async () => (await f.execution(id)).runs[0]?.outcome === "done");

    await f.reopenAfter(1_000, { goals });
    await f.ok("/goals/mute", { id: main, muted: true });
    await f.ok("/goals/mute", { id: main, muted: false });
    await f.reopenAfter(14 * 86_400_000);
    await f.alarmAt(undefined);
    assert.equal((await f.execution(id)).task?.paused, true);
    await f.ok("/tasks/delete", { id: task.id });
    assert.equal((await f.execution(id)).runs[0]?.outcome, "done");

    await f.ok("/goals/execution", { id, ...execution });
    const replacement = await f.execution(id);
    assert.ok(replacement.task);
    assert.notEqual(replacement.task.id, task.id);
    assert.equal(replacement.runs[0]?.jobId, task.id);
    assert.deepEqual(
      (await f.preview(id)).jobs.map((job) => job.id),
      [replacement.task.id],
    );
  },
);
