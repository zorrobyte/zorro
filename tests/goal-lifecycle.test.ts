/** A goal on its real page, from notes to deleting it. browser-fixture.ts says what is isolated. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { History, Schedule } from "../plugins/schedule/state.ts";
import { fixture, options } from "./browser-fixture.ts";

type Browser = Awaited<ReturnType<typeof fixture>>;

/** Saves something as the owner, without going through the page. */
async function save({ app }: Browser, path: string, body: object) {
  const response = await app.fetch(
    new Request(`http://localhost${path}`, { method: "POST", body: JSON.stringify(body) }),
  );
  assert.equal(response.status, 200, await response.clone().text());
  return ((await response.json()) as { goal: { id: string } }).goal;
}
const read = async ({ app }: Browser, path: string) =>
  (await app.fetch(new Request(`http://localhost${path}`))).json();

async function openGoal(browser: Browser, id: string, title: string) {
  await browser.openChat();
  await browser.page.goto(`${browser.origin}/desk#goals?goal=${id}`);
  const dialog = browser.page.getByRole("dialog", { name: title });
  await dialog.waitFor();
  return dialog;
}

test(
  "the owner corrects and deletes a note, and mutes the goal without completing it",
  options,
  async (t) => {
    const browser = await fixture(t);
    const { id } = await save(browser, "/goals", { title: "Learn to sail", note: "Bought a chart" });
    const dialog = await openGoal(browser, id, "Learn to sail");
    const note = (text: string) =>
      dialog.locator(".activity li", { has: browser.page.locator("p", { hasText: text }) });

    await note("Bought a chart").getByText("Edit note").click();
    await note("Bought a chart").getByLabel("Note text").fill("Bought two charts");
    await note("Bought a chart").getByRole("button", { name: "Save note" }).click();
    await note("Bought two charts").getByText("Edited").waitFor();
    assert.equal(await note("Bought a chart").count(), 0);

    await dialog.getByRole("button", { name: "Mute", exact: true }).click();
    await dialog.getByRole("button", { name: "Unmute", exact: true }).waitFor();
    await dialog.getByText("Active · Muted").waitFor();

    await note("Bought two charts").getByText("Edit note").click();
    await note("Bought two charts").getByRole("button", { name: "Delete note" }).click();
    await note("Bought two charts").waitFor({ state: "detached" });
    const { goals } = (await read(browser, "/goals")) as {
      goals: { muted?: boolean; notes: string[]; status: string }[];
    };
    assert.deepEqual(
      goals.map(({ muted, notes, status }) => [muted, notes, status]),
      [[true, [], "active"]],
    );
    browser.clean();
  },
);

test("the goal shows its dated briefings, and only recorded runs of its tasks", options, async (t) => {
  const browser = await fixture(t);
  const { zorro } = browser.app;
  const at = Date.parse("2027-01-02T12:00Z");
  await zorro.harness.commit(async (tx) => {
    const { jobs } = await tx.doc(Schedule);
    const { runs } = await tx.doc(History);
    for (const [job, title] of [
      ["ran111", "Check the wind"],
      ["new111", "Book a berth"],
    ] as const)
      jobs[job] = { id: job, title, task: title, nextAt: Date.parse("2100-01-01T00:00Z"), paused: true };
    runs.push({
      id: "run",
      jobId: "ran111",
      title: "Check the wind",
      trigger: "manual",
      dueAt: at,
      startedAt: at,
      endedAt: at,
      attempts: 1,
      outcome: "done",
    });
  }, zorro.ctx);
  const { id } = await save(browser, "/goals", { title: "Learn to sail" });
  for (const ref of ["ran111", "new111", "gone11"])
    await save(browser, "/goals/link", { id, kind: "task", ref, title: `Task ${ref}` });
  const briefing = (title: string, text: string) => ({
    kind: "briefing",
    title,
    text,
    at,
    sources: [{ kind: "web", url: "https://example.com/ferries" }],
    previous: [{ text: "Suggestion: look for a school.", at: at - 86_400_000, sources: [] }],
  });
  const items = [
    briefing("Learn to sail", "Suggestion: book the May course."),
    briefing("Learn to fly", "Suggestion: buy a kite."),
  ];
  await browser.context.route("**/intelligence", (route) =>
    route.fulfill({ json: { items, workflows: [{ name: "study", lastRunAt: at }] } }),
  );

  const dialog = await openGoal(browser, id, "Learn to sail");
  await dialog.getByText("Suggestion: book the May course.").waitFor();
  await dialog.getByText("Last goal study on record").waitFor();
  await dialog.getByRole("link", { name: "https://example.com/ferries" }).waitFor();
  await dialog.getByText("Earlier briefings · 1").click();
  await dialog.getByText("Suggestion: look for a school.").waitFor();
  assert.equal(await dialog.getByText("buy a kite").count(), 0);

  const task = (name: string) =>
    dialog.locator("li", { has: browser.page.getByRole("link", { name, exact: true }) });
  await task("Task ran111").getByText("Last run on record: done").waitFor();
  await task("Task new111").getByText("No run on record.").waitFor();
  await task("Task gone11").getByText("No longer among your tasks.").waitFor();
  browser.clean();
});

test("deleting shows what goes and what stays, and waits for a confirmation", options, async (t) => {
  const browser = await fixture(t);
  const { page } = browser;
  const { zorro } = browser.app;
  await zorro.harness.commit(async (tx) => {
    (await tx.doc(Schedule)).jobs.a1b2c3 = {
      id: "a1b2c3",
      title: "Check the wind",
      task: "Check the wind",
      nextAt: Date.parse("2100-01-01T00:00Z"),
      paused: true,
    };
  }, zorro.ctx);
  const { id } = await save(browser, "/goals", { title: "Learn to sail" });
  await save(browser, "/goals", { title: "Find a school", parent: id });
  await save(browser, "/goals/link", { id, kind: "task", ref: "a1b2c3", title: "Check the wind" });
  const titles = async () =>
    ((await read(browser, "/goals")) as { goals: { title: string }[] }).goals.map(({ title }) => title);

  const dialog = await openGoal(browser, id, "Learn to sail");
  const question = dialog.getByRole("heading", { name: "Delete “Learn to sail” for good?" });
  await dialog.getByRole("button", { name: "Delete goal…" }).click();
  await question.waitFor();
  const shown = (await question.locator("..").textContent()) ?? "";
  assert.match(
    shown,
    /Subgoals that are deleted too.*Find a school.*Kept, only the links go.*Check the wind/s,
  );
  assert.doesNotMatch(shown, /Tasks that are deleted too/);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await question.waitFor({ state: "detached" });
  assert.deepEqual(await titles(), ["Learn to sail", "Find a school"]);

  await dialog.getByRole("button", { name: "Delete goal…" }).click();
  await dialog.getByRole("button", { name: "Delete for good" }).click();
  await dialog.waitFor({ state: "detached" });
  await page.getByText("Deleted “Learn to sail”.").waitFor();
  assert.deepEqual(await titles(), []);
  const { tasks } = (await read(browser, "/tasks/data")) as { tasks: { id: string }[] };
  assert.deepEqual(
    tasks.map((task) => task.id),
    ["a1b2c3"],
  );
  browser.clean();
});
