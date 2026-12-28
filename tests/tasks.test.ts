import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import {
  createModels,
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { defineDoc } from "@earendil-works/pi-durable";
import schedule from "../plugins/schedule/index.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";

type Run = { outcome: string; trigger: string; attempts: number; reply?: string; error?: string };
type Task = {
  id: string;
  title: string;
  task: string;
  cron?: string;
  at?: string;
  nextAt?: number;
  state: string;
  paused: boolean;
  error?: string;
  runs: Run[];
  changes: { what: string; by: string }[];
};
type Overview = { tasks: Task[]; running: { id: string; title: string }[] };
type Activity = {
  items: { what: string; detail: string; outcome: string; result: string; chat: string }[];
  more: boolean;
};
type Used = { tokens: number; cost: number; unpricedTokens: number };
type Usage = {
  today: Used;
  limit?: number;
  level: string;
  models: (Used & { name: string; input: number; output: number })[];
  complete: boolean;
};

function fixture(t: TestContext, options: Record<string, unknown> = {}, before: Record<string, Plugin> = {}) {
  let now = Date.parse("2027-01-02T12:00Z");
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
  const home = mkdtempSync(join(tmpdir(), "zorro-tasks-"));
  let app: Awaited<ReturnType<typeof openZorro>> | undefined;
  t.after(async () => {
    await app?.close();
    rmSync(home, { recursive: true, force: true });
  });

  const open = async () => {
    app = await openZorro({ config, home, models, persona: "test", plugins: { ...before, schedule } });
  };
  const request = (path: string, init?: RequestInit) =>
    app!.fetch(new Request(`http://localhost${path}`, init)) as Promise<Response>;
  const get = async <T>(path: string) => {
    const response = await request(path);
    assert.equal(response.status, 200);
    return (await response.json()) as T;
  };
  const post = async (path: string, body: unknown) => {
    const response = await request(path, { method: "POST", body: JSON.stringify(body) });
    return { status: response.status, ...((await response.json()) as { ok?: boolean; error?: string }) };
  };
  const overview = () => get<Overview>("/tasks/data");
  const first = async () => (await overview()).tasks[0]!;
  const until = async (check: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 300; i++) {
      if (await check()) return;
      await setTimeout(10);
    }
    assert.fail(`Timed out: ${JSON.stringify(await overview())}`);
  };
  return {
    faux,
    open,
    request,
    get,
    post,
    overview,
    first,
    until,
    wake: () => app!.zorro.harness.wake(),
    zorro: () => app!.zorro,
    /** Restarts Zorro at a later time, as timers follow the real clock and not the mocked one. */
    async reopenAfter(milliseconds: number) {
      await app!.close();
      now += milliseconds;
      await open();
    },
    /** Has the model set a task, as it would when asked in the chat. */
    async add(input: { title: string; task: string; at?: string; cron?: string }) {
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall("schedule_add", input), { stopReason: "toolUse" }),
        fauxAssistantMessage("Set."),
      ]);
      const { main, ctx, message } = app!.zorro;
      const submission = await main.submit(message("Set a task.", "owner"), ctx);
      assert.equal((await submission.wait(ctx)).status, "done");
      const added = (await overview()).tasks.find((task) => task.title === input.title);
      assert.ok(added);
      return added.id;
    },
  };
}

const daily = { title: "Briefing", task: "Write the briefing", cron: "0 8 * * *" };
const failing = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "Test model rejected" });
/** An answer that never comes, until it is stopped. */
const hanging: FauxResponseFactory = async (_context, options) => {
  const signal = options?.signal;
  if (signal && !signal.aborted)
    await new Promise<void>((resolve) => {
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
  return fauxAssistantMessage("", { stopReason: "aborted" });
};

test("the tasks page is self-contained, links to the chat and allows only its own script", async (t) => {
  const zorro = fixture(t);
  await zorro.open();
  const response = await zorro.request("/tasks");
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type")!, /^text\/html/);
  const html = await response.text();
  assert.match(html, /<a href="\/">/);
  assert.match(html, /name="viewport"/);
  assert.doesNotMatch(html, /https?:\/\//);
  assert.doesNotMatch(html, /innerHTML/);
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 1);
  const hash = createHash("sha256").update(scripts[0]![1]!).digest("base64");
  assert.ok(response.headers.get("content-security-policy")!.includes(`'sha256-${hash}'`));
});

test("a task can be edited, paused across a restart and resumed at its next time", async (t) => {
  const zorro = fixture(t);
  await zorro.open();
  const id = await zorro.add(daily);
  assert.equal((await zorro.first()).nextAt, Date.parse("2027-01-03T08:00Z"));

  const { title: _, ...untitled } = { id, ...daily };
  assert.equal((await zorro.post("/tasks/edit", untitled)).status, 400);
  assert.equal((await zorro.post("/tasks/edit", { id, ...daily, at: "2027-01-02T13:00" })).status, 400);
  assert.equal((await zorro.post("/tasks/edit", { id, ...daily, cron: "every day" })).status, 400);
  const past = await zorro.post("/tasks/edit", { id, title: "A", task: "B", at: "2027-01-02T11:00" });
  assert.equal(past.status, 400);
  assert.match(past.error!, /has passed/);
  assert.equal((await zorro.post("/tasks/edit", { ...daily, id: "constructor" })).status, 404);
  assert.equal((await zorro.request("/tasks/pause", { method: "POST", body: "[" })).status, 400);

  assert.equal(
    (await zorro.post("/tasks/edit", { id, title: "Call", task: "Remind me", at: "2027-01-02T12:30" }))
      .status,
    200,
  );
  let task = await zorro.first();
  assert.deepEqual(
    [task.title, task.task, task.cron, task.at, task.nextAt],
    ["Call", "Remind me", undefined, "2027-01-02T12:30", Date.parse("2027-01-02T12:30Z")],
  );
  await zorro.until(() => zorro.wake().at === Date.parse("2027-01-02T12:30Z"));
  assert.equal((await zorro.post("/tasks/edit", { id, ...daily })).status, 200);

  assert.equal((await zorro.post("/tasks/pause", { id })).status, 200);
  assert.equal((await zorro.first()).state, "paused");
  await zorro.until(() => !zorro.wake().active && zorro.wake().at === undefined);
  zorro.faux.setResponses([fauxAssistantMessage("This must not run.")]);
  await zorro.reopenAfter(2 * 86_400_000);
  await zorro.until(() => !zorro.wake().active);
  task = await zorro.first();
  assert.deepEqual([task.state, task.runs.length], ["paused", 0]);
  assert.equal(zorro.faux.getPendingResponseCount(), 1);

  assert.equal((await zorro.post("/tasks/resume", { id })).status, 200);
  task = await zorro.first();
  assert.deepEqual([task.state, task.nextAt], ["scheduled", Date.parse("2027-01-05T08:00Z")]);
  await zorro.until(() => zorro.wake().at === task.nextAt);
  assert.deepEqual(
    task.changes.map(({ what, by }) => `${by} ${what}`),
    ["owner resumed", "owner paused", "owner edited", "owner edited", "zorro created"],
  );
});

test("run now keeps the schedule and leaves the answer in the history and the activity list", async (t) => {
  const zorro = fixture(t, { dailyTokens: 1 });
  await zorro.open();
  const id = await zorro.add(daily);
  zorro.faux.setResponses([fauxAssistantMessage("Three meetings today.")]);
  assert.equal((await zorro.post("/tasks/run", { id })).status, 200);
  await zorro.until(async () => (await zorro.first()).runs[0]?.outcome === "done");
  const task = await zorro.first();
  assert.equal(task.nextAt, Date.parse("2027-01-03T08:00Z"));
  assert.equal(task.state, "scheduled");
  assert.deepEqual(
    [task.runs.length, task.runs[0]!.trigger, task.runs[0]!.attempts, task.runs[0]!.reply],
    [1, "manual", 1, "Three meetings today."],
  );
  const { main, ctx } = zorro.zorro();
  const sent = (await main.entries({}, 50, undefined, ctx)).items
    .map((entry) => entry.data as { source?: string; text?: string } | undefined)
    .filter((data) => data?.source === "schedule");
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.text!, /^Requested now: "Briefing"/);

  // The scheduled time still comes, and moves the schedule on.
  zorro.faux.setResponses([fauxAssistantMessage("Good morning.")]);
  await zorro.reopenAfter(20 * 3_600_000);
  await zorro.until(async () => (await zorro.first()).runs[0]?.reply === "Good morning.");
  const next = await zorro.first();
  assert.equal(next.nextAt, Date.parse("2027-01-04T08:00Z"));
  assert.equal(next.runs[0]!.trigger, "schedule");

  const once = await zorro.add({ title: "Oven", task: "Check the oven", at: "2027-01-03T09:00" });
  zorro.faux.setResponses([fauxAssistantMessage("Check the oven.")]);
  assert.equal((await zorro.post("/tasks/run", { id: once })).status, 200);
  await zorro.until(async () => (await zorro.overview()).tasks.length === 1);
  assert.equal((await zorro.post("/tasks/delete", { id })).status, 200);
  assert.deepEqual((await zorro.overview()).tasks, []);
  assert.equal((await zorro.post("/tasks/delete", { id })).status, 404);

  const { items, more } = await zorro.get<Activity>("/tasks/activity");
  assert.equal(more, false);
  const seen = items.map(({ what, detail, outcome }) => `${what}: ${detail} (${outcome})`);
  for (const line of [
    "Set a reminder or task: Briefing (done)",
    "Ran a task you asked for: Briefing (done)",
    "Ran a scheduled task: Briefing (done)",
    "Ran a task you asked for: Oven (done)",
    "You deleted a task: Briefing (done)",
  ])
    assert.ok(seen.includes(line), `${line} in ${JSON.stringify(seen)}`);
  assert.equal((await zorro.get<Activity>("/tasks/activity?limit=2")).items.length, 2);
  assert.equal((await zorro.get<Activity>("/tasks/activity?limit=2")).more, true);
  assert.equal((await zorro.request("/tasks/activity?limit=0")).status, 400);

  const usage = await zorro.get<Usage>("/tasks/usage");
  assert.ok(usage.today.tokens > 0);
  assert.deepEqual([usage.limit, usage.level, usage.models.length], [1, "over", 1]);
  assert.equal(usage.complete, true);
  // The page formats these as numbers, also when the price is unknown.
  const [model] = usage.models;
  assert.equal(model!.input + model!.output, model!.tokens);
  assert.deepEqual([usage.today.cost, model!.cost], [0, 0]);
  assert.deepEqual([usage.today.unpricedTokens, model!.unpricedTokens], [usage.today.tokens, model!.tokens]);
});

test("a failed run waits for its retry, can be retried at once and stops retrying when paused", async (t) => {
  const zorro = fixture(t);
  await zorro.open();
  const id = await zorro.add(daily);
  zorro.faux.setResponses([failing()]);
  await zorro.post("/tasks/run", { id });
  await zorro.until(async () => (await zorro.first()).state === "retrying");
  await zorro.until(async () => (await zorro.first()).runs[0]?.outcome === "retrying");
  assert.match((await zorro.first()).error!, /Test model rejected/);

  zorro.faux.setResponses([fauxAssistantMessage("It worked.")]);
  assert.equal((await zorro.post("/tasks/run", { id })).status, 200);
  await zorro.until(async () => (await zorro.first()).runs[0]?.outcome === "done");
  let task = await zorro.first();
  assert.deepEqual([task.runs.length, task.runs[0]!.attempts, task.runs[0]!.error], [1, 2, undefined]);

  zorro.faux.setResponses([failing()]);
  await zorro.post("/tasks/run", { id });
  await zorro.until(async () => (await zorro.first()).runs[0]?.outcome === "retrying");
  assert.equal((await zorro.post("/tasks/pause", { id })).status, 200);
  zorro.faux.setResponses([fauxAssistantMessage("This must not run.")]);
  await zorro.reopenAfter(60_000);
  await zorro.until(() => !zorro.wake().active);
  task = await zorro.first();
  assert.deepEqual([task.state, task.runs[0]!.outcome], ["paused", "cancelled"]);
  assert.equal(zorro.faux.getPendingResponseCount(), 1);
});

test("a running task can be stopped, and refuses to be edited or started again meanwhile", async (t) => {
  const zorro = fixture(t);
  await zorro.open();
  const id = await zorro.add(daily);
  const running = async () => (await zorro.overview()).running.find((work) => work.title === "Briefing");
  zorro.faux.setResponses([hanging]);
  await zorro.post("/tasks/run", { id });
  await zorro.until(async () => (await running()) !== undefined);
  assert.equal((await zorro.first()).state, "running");
  assert.equal((await zorro.post("/tasks/edit", { id, ...daily })).status, 409);
  assert.equal((await zorro.post("/tasks/run", { id })).status, 409);

  // Pausing lets the run end by itself, or be stopped.
  assert.equal((await zorro.post("/tasks/pause", { id })).status, 200);
  assert.deepEqual([(await zorro.first()).state, (await zorro.first()).paused], ["running", true]);
  assert.equal((await zorro.post("/tasks/stop", { id })).status, 200);
  await zorro.until(async () => (await zorro.first()).state === "paused");
  await zorro.until(async () => (await zorro.first()).runs[0]?.outcome === "stopped");
  assert.equal((await zorro.post("/tasks/stop", { id })).status, 409);

  await zorro.post("/tasks/resume", { id });
  zorro.faux.setResponses([hanging]);
  await zorro.post("/tasks/run", { id });
  await zorro.until(async () => (await running()) !== undefined);
  const work = (await running())!;
  assert.equal((await zorro.post("/tasks/work/cancel", { id: work.id })).status, 200);
  await zorro.until(async () => (await zorro.first()).runs.every((run) => run.outcome === "stopped"));
  const task = await zorro.first();
  assert.deepEqual([task.runs.length, task.nextAt], [2, Date.parse("2027-01-03T08:00Z")]);
  assert.equal((await zorro.post("/tasks/work/cancel", { id: work.id })).status, 409);
  assert.equal((await zorro.post("/tasks/work/cancel", { id: "zorro.proactive.cycle" })).status, 400);
});

test("jobs saved before pauses and history still run and are recorded", async (t) => {
  type Saved = { id: string; title: string; task: string; cron?: string; nextAt: number };
  const Earlier = defineDoc<{ jobs: Record<string, Saved> }>({
    kind: "zorro.schedule",
    version: 1,
    scope: "session",
    initial: () => ({ jobs: {} }),
    checkpointWhen: () => true,
  });
  const earlier: Plugin = (zorro) => ({
    start: () =>
      zorro.harness.commit(async (tx) => {
        const { jobs } = await tx.doc(Earlier);
        jobs.old1 = { id: "old1", title: "Plants", task: "Water the plants", nextAt: Date.now() - 60_000 };
        jobs.old2 = { id: "old2", ...daily, nextAt: Date.parse("2027-01-03T08:00Z") };
      }, zorro.ctx),
  });
  const zorro = fixture(t, {}, { earlier });
  zorro.faux.setResponses([fauxAssistantMessage("Time to water the plants.")]);
  await zorro.open();
  await zorro.until(async () => (await zorro.overview()).tasks.length === 1);
  const task = await zorro.first();
  assert.deepEqual([task.id, task.state, task.paused, task.runs.length], ["old2", "scheduled", false, 0]);
  const { items } = await zorro.get<Activity>("/tasks/activity");
  assert.deepEqual(
    items.map(({ what, detail, outcome, result }) => [what, detail, outcome, result]),
    [["Ran a scheduled task", "Plants", "done", "Time to water the plants."]],
  );
});

test("options that make no sense stop the start", async (t) => {
  await assert.rejects(fixture(t, { dailyTokens: 0 }).open(), /dailyTokens/);
  await assert.rejects(fixture(t, { maxAttempts: 0 }).open(), /maxAttempts/);
  await assert.rejects(fixture(t, { maxAttempts: 21 }).open(), /maxAttempts/);
  await assert.rejects(fixture(t, { maxFailedRuns: 1.5 }).open(), /maxFailedRuns/);
});
