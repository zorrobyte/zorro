/** Goals in the real kernel, each test in a home of its own: notes, muting, briefings and deleting for good. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { contentText, createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { defineDoc } from "@earendil-works/pi-durable";
import type { Plan } from "../plugins/goals/deletion.ts";
import goalsPlugin, { Goals } from "../plugins/goals/index.ts";
import { describeGoals, type GoalView } from "../plugins/goals/model.ts";
import intelligence from "../plugins/intelligence/index.ts";
import schedule from "../plugins/schedule/index.ts";
import { Schedule } from "../plugins/schedule/state.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";

const options = { timeout: 30_000 };

async function fixture(t: TestContext, plugins: Record<string, Plugin> = {}) {
  const home = mkdtempSync(join(tmpdir(), "zorro-goals-"));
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
    plugins: { intelligence: { studyMinutes: 1 } },
  };
  const open = () =>
    openZorro({ config, home, models, persona: "test", plugins: { goals: goalsPlugin, ...plugins } });
  let app = await open();
  t.after(async () => {
    await app.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });

  const send = async (path: string, body: object) =>
    app.fetch(new Request(`http://localhost${path}`, { method: "POST", body: JSON.stringify(body) }));
  const read = async (path: string) => (await app.fetch(new Request(`http://localhost${path}`))).json();
  const ok = async (path: string, body: object) => {
    const response = await send(path, body);
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  return {
    app: () => app,
    faux,
    send,
    read,
    list: async () => ((await read("/goals")) as { goals: GoalView[] }).goals,
    /** Changes something as the owner does and gives the goal back. */
    save: async (body: object, path = "/goals") => ((await ok(path, body)) as { goal: GoalView }).goal,
    refused: async (path: string, body: object) => {
      const response = await send(path, body);
      return [response.status, ((await response.json()) as { error?: string }).error ?? ""] as const;
    },
    preview: async (id: string) => (await ok("/goals/delete/preview", { id })) as Plan,
    erase: async (id: string, confirm: string) =>
      ((await ok("/goals/delete", { id, confirm })) as { deleted: Plan }).deleted,
    reopen: async () => {
      await app.close();
      app = await open();
    },
  };
}

const TestJobs = defineDoc<{ titles: Record<string, string> }>({
  kind: "test.goal-jobs",
  version: 1,
  scope: "session",
  initial: () => ({ titles: {} }),
  checkpointWhen: () => true,
});

/** Keeps tasks in the same database and offers them as the schedule is to do. */
function keeper() {
  const state = { failing: false };
  const plugin: Plugin = (zorro) => {
    zorro.services.goalJobs = {
      find: async (tx, ids) => {
        const { titles } = await tx.doc(TestJobs);
        return ids.filter((id) => Object.hasOwn(titles, id)).map((id) => ({ id, title: titles[id]! }));
      },
      remove: async (tx, ids) => {
        const { titles } = await tx.doc(TestJobs);
        for (const id of ids) delete titles[id];
        if (state.failing) throw new Error("The tasks could not be deleted.");
      },
    };
    return {};
  };
  return { plugin, state };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const keep = (f: Fixture, titles: Record<string, string>) =>
  f.app().zorro.harness.commit(async (tx) => {
    Object.assign((await tx.doc(TestJobs)).titles, titles);
  }, f.app().zorro.ctx);
const keptJobs = async (f: Fixture) =>
  Object.keys((await f.app().zorro.harness.snapshot(TestJobs, f.app().zorro.ctx))?.titles ?? {}).sort();

const notesOf = (goal: GoalView) => goal.updates.filter(({ kind }) => kind === "note");

test("a note can be changed and deleted, and keeps its id and date", options, async (t) => {
  const f = await fixture(t);
  const { id } = await f.save({ title: "Learn to sail", note: "Bought a chart" });
  const before = await f.save({ id, note: "Found a school" });
  const [chart, school] = notesOf(before);
  assert.ok(chart && school);
  const date = before.notes[0]!.replace("Bought a chart", "");

  const changed = await f.save({ id, note: chart.id, text: " Bought two charts " }, "/goals/note");
  const [edited] = notesOf(changed);
  assert.deepEqual([edited!.id, edited!.at, edited!.text], [chart.id, chart.at, "Bought two charts"]);
  assert.ok(edited!.editedAt);
  assert.equal(changed.notes[0], `${date}Bought two charts`);
  assert.equal(changed.notes[1], before.notes[1]);

  const shorter = await f.save({ id, note: school.id }, "/goals/note/delete");
  assert.deepEqual(
    notesOf(shorter).map((note) => note.id),
    [chart.id],
  );
  assert.equal(shorter.notes.length, 1);
  assert.doesNotMatch(JSON.stringify(shorter), /Found a school/);

  const third = await f.save({ id, note: "Passed the exam" });
  assert.equal(new Set([chart.id, school.id, notesOf(third)[1]!.id]).size, 3);
  await f.reopen();
  assert.deepEqual(await f.list(), [third]);
});

test("only notes can be changed, and a refusal changes nothing", options, async (t) => {
  const f = await fixture(t);
  const goal = await f.save({ title: "Learn to sail", note: "Bought a chart" });
  const { id } = goal;
  const note = notesOf(goal)[0]!.id;
  const created = goal.updates.find(({ kind }) => kind === "created")!.id;
  for (const [body, status] of [
    [{ id, note: created, text: "Never" }, 400],
    [{ id, note, text: "  " }, 400],
    [{ id, note, text: "x".repeat(4001) }, 400],
    [{ id, note, text: 5 }, 400],
    [{ id, note: "nowhere", text: "Hello" }, 404],
    [{ id: "nowhere", note, text: "Hello" }, 404],
  ] as const)
    assert.equal((await f.refused("/goals/note", body))[0], status, JSON.stringify(body).slice(0, 80));
  assert.equal((await f.refused("/goals/note/delete", { id, note: created }))[0], 400);
  assert.deepEqual(await f.list(), [goal]);
});

test("notes from before updates were recorded can be changed too", options, async (t) => {
  const f = await fixture(t);
  const { harness, ctx } = f.app().zorro;
  await harness.commit(async (tx) => {
    (await tx.doc(Goals)).goals["Learn Spanish"] = {
      title: "Learn Spanish",
      status: "active",
      notes: ["Mon: Found a tutor", "Tue: First lesson", "Wed: Homework"],
    };
  }, ctx);
  const [old] = await f.list();
  const [first, second, third] = notesOf(old!);
  const { id } = old!;
  await f.save({ id, note: first!.id }, "/goals/note/delete");
  const goal = await f.save({ id, note: second!.id, text: "Tue: Second lesson" }, "/goals/note");
  assert.equal(goal.id, id);
  assert.deepEqual(goal.notes, ["Tue: Second lesson", "Wed: Homework"]);
  assert.deepEqual(
    notesOf(goal).map((note) => [note.id, note.text]),
    [
      [second!.id, "Tue: Second lesson"],
      [third!.id, "Wed: Homework"],
    ],
  );
});

test("muting is apart from completing, and leaves only the name in the prompt", options, async (t) => {
  const f = await fixture(t);
  const { id } = await f.save({ title: "Move house", why: "More room" });
  await f.save({ title: "Sell the flat", next: "Call an agent", parent: id });
  await f.save({ title: "Read more", why: "For fun" });

  const muted = await f.save({ id, muted: true }, "/goals/mute");
  assert.deepEqual([muted.muted, muted.status], [true, "active"]);
  const prompt = describeGoals(await f.list());
  assert.match(prompt, /- Move house \(id \w+, muted\)\n {2}- Sell the flat \(id \w+, muted\)\n- Read more/);
  assert.doesNotMatch(prompt, /More room|Call an agent/);
  assert.match(prompt, /why: For fun/);

  await f.save({ id, status: "done" });
  const reopened = await f.save({ id, status: "active" });
  assert.equal(reopened.muted, true);
  // Saving, which Zorro does too, leaves it as it is.
  assert.equal((await f.save({ id, muted: false })).muted, true);

  await f.save({ id, muted: true }, "/goals/mute");
  const heard = await f.save({ id, muted: false }, "/goals/mute");
  assert.equal(heard.muted, undefined);
  assert.deepEqual(
    heard.updates.map(({ kind }) => kind),
    ["created", "muted", "completed", "reopened", "unmuted"],
  );
  assert.equal((await f.refused("/goals/mute", { id, muted: "yes" }))[0], 400);
  assert.equal((await f.refused("/goals/mute", { id: "nowhere", muted: true }))[0], 404);
});

test("a briefing shows only while it fits the goal", options, async (t) => {
  let now = Date.parse("2027-01-02T12:00Z");
  t.mock.method(Date, "now", () => now);
  const f = await fixture(t, { intelligence });
  const { harness } = f.app().zorro;
  const settle = async () => {
    for (let i = 0; harness.wake().active && i < 300; i++) await setTimeout(10);
    assert.equal(harness.wake().active, false);
  };
  const briefings = async () => {
    const { items } = (await f.read("/intelligence")) as { items: { kind: string; title: string }[] };
    return items.map(({ kind, title }) => [kind, title]);
  };
  await settle();
  const { id } = await f.save({ title: "Learn Spanish", next: "Find a tutor" });
  f.faux.setResponses([
    (context) => {
      const { evidence } = JSON.parse(contentText(context.messages.at(-1)!.content)) as {
        evidence: { ref: string }[];
      };
      const sources = [{ ref: evidence[0]!.ref, quote: "Find a tutor" }];
      const text = "Suggestion: ask a friend.";
      return fauxAssistantMessage(
        JSON.stringify([{ kind: "briefing", title: "Learn Spanish", text, sources }]),
      );
    },
    fauxAssistantMessage("[0]"),
  ]);
  now += 60_000;
  harness.resume();
  await settle();
  const shown = [["briefing", "Learn Spanish"]];
  assert.deepEqual(await briefings(), shown);

  await f.save({ id, muted: true }, "/goals/mute");
  assert.deepEqual(await briefings(), shown);
  const goal = await f.save({ id, note: "Found one" });
  assert.deepEqual(await briefings(), []);
  // Without the note the goal is again what the briefing was written for.
  await f.save({ id, note: notesOf(goal)[0]!.id }, "/goals/note/delete");
  assert.deepEqual(await briefings(), shown);
  await f.erase(id, (await f.preview(id)).token);
  assert.deepEqual(await briefings(), []);
});

test("deleting takes the subgoals and the goal's own tasks, and nothing else", options, async (t) => {
  const jobs = keeper();
  const f = await fixture(t, { jobs: jobs.plugin });
  await keep(f, { own1: "Daily drill", own2: "Weekly plan", linked: "Water plants", shared: "Backup" });
  const { id } = await f.save({ title: "Move house" });
  const part = await f.save({ title: "Sell the flat", parent: id });
  const other = await f.save({ title: "Read more" });
  const link = (goal: string, ref: string, owned?: boolean, kind = "task") =>
    f.save({ id: goal, kind, ref, title: `Link ${ref}`, owned }, "/goals/link");
  await link(id, "own1", true);
  await link(part.id, "own2", true);
  await link(id, "finished", true);
  await link(id, "linked");
  await link(id, "0123456789ab", undefined, "doc");
  await link(id, "shared", true);
  await link(other.id, "shared");
  const taken = await f.refused("/goals/link", { id: other.id, kind: "task", ref: "own1", owned: true });
  assert.deepEqual(taken, [409, "This task belongs to another goal."]);
  assert.equal((await f.refused("/goals/link", { id, kind: "doc", ref: "x", owned: true }))[0], 400);

  const before = await f.list();
  const plan = await f.preview(id);
  assert.deepEqual(plan.goals, [
    { id, title: "Move house" },
    { id: part.id, title: "Sell the flat" },
  ]);
  assert.deepEqual(plan.jobs, [
    { id: "own1", title: "Daily drill" },
    { id: "own2", title: "Weekly plan" },
  ]);
  assert.deepEqual(plan.gone, [{ id: "finished", title: "Link finished" }]);
  assert.deepEqual(plan.blocked, []);
  assert.deepEqual(
    plan.kept.map(({ kind, ref }) => [kind, ref]),
    [
      ["task", "linked"],
      ["doc", "0123456789ab"],
      ["task", "shared"],
    ],
  );
  assert.deepEqual(await f.list(), before, "looking changes nothing");

  jobs.state.failing = true;
  await assert.rejects(f.send("/goals/delete", { id, confirm: plan.token }), /could not be deleted/);
  assert.deepEqual(await f.list(), before, "a failure undoes everything");
  assert.deepEqual(await keptJobs(f), ["linked", "own1", "own2", "shared"]);

  jobs.state.failing = false;
  await f.erase(id, plan.token);
  await f.reopen();
  assert.deepEqual(await f.list(), before.slice(2));
  assert.deepEqual(await keptJobs(f), ["linked", "shared"]);
  assert.equal((await f.refused("/goals/delete", { id, confirm: plan.token }))[0], 404);
});

test("deleting needs a confirmation of what is there now", options, async (t) => {
  const f = await fixture(t);
  const { id } = await f.save({ title: "Move house" });
  assert.equal((await f.refused("/goals/delete", { id }))[0], 400);
  assert.equal((await f.refused("/goals/delete", { id, confirm: "yes" }))[0], 409);
  assert.equal((await f.refused("/goals/delete/preview", { id: "nowhere" }))[0], 404);

  const { token } = await f.preview(id);
  await f.save({ title: "Sell the flat", parent: id });
  assert.match((await f.refused("/goals/delete", { id, confirm: token }))[1], /Something changed/);
  assert.equal((await f.list()).length, 2);
  const deleted = await f.erase(id, (await f.preview(id)).token);
  assert.equal(deleted.goals.length, 2);
  assert.deepEqual(await f.list(), []);
});

test("deleting a subgoal leaves its main goal", options, async (t) => {
  const f = await fixture(t);
  const main = await f.save({ title: "Move house" });
  const part = await f.save({ title: "Sell the flat", parent: main.id });
  await f.erase(part.id, (await f.preview(part.id)).token);
  assert.deepEqual(await f.list(), [main]);
  // It has no subgoals any more, so it can become one.
  const other = await f.save({ title: "New life" });
  assert.equal((await f.save({ id: main.id, parent: other.id })).parent, other.id);
});

test("when its own tasks cannot be deleted, the goal stays until they are unlinked", options, async (t) => {
  const f = await fixture(t);
  const { id } = await f.save({ title: "Move house" });
  await f.save({ id, kind: "task", ref: "a1", title: "Call movers", owned: true }, "/goals/link");
  const plan = await f.preview(id);
  assert.deepEqual(plan.blocked, [{ id: "a1", title: "Call movers" }]);
  assert.match((await f.refused("/goals/delete", { id, confirm: plan.token }))[1], /Unlink them first/);
  assert.equal((await f.list()).length, 1);

  await f.save({ id, kind: "task", ref: "a1" }, "/goals/unlink");
  await f.erase(id, (await f.preview(id)).token);
  assert.deepEqual(await f.list(), []);
});

test("a scheduled task that is only linked outlives the goal", options, async (t) => {
  const f = await fixture(t, { schedule });
  const { harness, ctx } = f.app().zorro;
  await harness.commit(async (tx) => {
    (await tx.doc(Schedule)).jobs.a1 = {
      id: "a1",
      title: "Call movers",
      task: "Remind me",
      nextAt: Date.parse("2100-01-01T00:00Z"),
      paused: true,
    };
  }, ctx);
  const { id } = await f.save({ title: "Move house" });
  // The owner can take back that a task belongs to the goal.
  await f.save({ id, kind: "task", ref: "a1", owned: true }, "/goals/link");
  const goal = await f.save({ id, kind: "task", ref: "a1", owned: false }, "/goals/link");
  assert.equal(goal.links[0]!.owned, undefined);
  await f.erase(id, (await f.preview(id)).token);
  assert.deepEqual(await f.list(), []);
  const { tasks } = (await f.read("/tasks/data")) as { tasks: { id: string }[] };
  assert.deepEqual(
    tasks.map((task) => task.id),
    ["a1"],
  );
});
