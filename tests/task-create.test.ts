/** Making a task: the routine that the tool and POST /tasks/create share, and the editor on the real page. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import schedule from "../plugins/schedule/index.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import { options as inBrowser, fixture as openBrowser } from "./browser-fixture.ts";

type Task = {
  id: string;
  title: string;
  task: string;
  cron?: string;
  at?: string;
  nextAt?: number;
  state: string;
  runs: { outcome: string; trigger: string }[];
  changes: { what: string; by: string }[];
};
type Input = { title: string; task: string; at?: string; cron?: string };
type Answer = { status: number; id?: string; title?: string; nextAt?: number; error?: string };

const daily = { title: "Briefing", task: "Write the briefing", cron: "0 8 * * *" };
const NEXT = Date.parse("2027-01-03T08:00Z");

function fixture(t: TestContext) {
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
    plugins: {},
  };
  const home = mkdtempSync(join(tmpdir(), "zorro-create-"));
  let app: Awaited<ReturnType<typeof openZorro>> | undefined;
  t.after(async () => {
    await app?.close();
    rmSync(home, { recursive: true, force: true });
  });
  const open = async () => {
    app = await openZorro({ config, home, models, persona: "test", plugins: { schedule } });
  };
  const request = (path: string, init?: RequestInit) =>
    app!.fetch(new Request(`http://localhost${path}`, init)) as Promise<Response>;
  const post = async (path: string, body: unknown): Promise<Answer> => {
    const response = await request(path, { method: "POST", body: JSON.stringify(body) });
    return { ...((await response.json()) as Omit<Answer, "status">), status: response.status };
  };
  const tasks = async () => ((await (await request("/tasks/data")).json()) as { tasks: Task[] }).tasks;
  return {
    faux,
    open,
    tasks,
    post,
    create: (body: unknown) => post("/tasks/create", body),
    async until(check: () => Promise<boolean>) {
      for (let i = 0; i < 300; i++) {
        if (await check()) return;
        await setTimeout(10);
      }
      assert.fail(`Timed out: ${JSON.stringify(await tasks())}`);
    },
    async reopenAfter(milliseconds: number) {
      await app!.close();
      now += milliseconds;
      await open();
    },
    /** Has the model call schedule_add, and gives what the tool answered. */
    async tool(input: Input): Promise<string> {
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall("schedule_add", input), { stopReason: "toolUse" }),
        fauxAssistantMessage("All right."),
      ]);
      const { main, ctx, message } = app!.zorro;
      const submission = await main.submit(message("Set a task.", "owner"), ctx);
      assert.equal((await submission.wait(ctx)).status, "done");
      // Newest first.
      for (const entry of (await main.entries({}, 20, undefined, ctx)).items) {
        const result = entry.model?.[0];
        if (result?.role === "toolResult")
          return result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
      }
      return assert.fail("The tool gave no result.");
    },
  };
}

test("the tool and the page make the same task and refuse the same input", async (t) => {
  const zorro = fixture(t);
  await zorro.open();
  const text = { title: "A", task: "B" };
  const bad: [Input, RegExp][] = [
    [{ ...text, title: " " }, /title/],
    [{ ...text, title: "x".repeat(201) }, /at most 200/],
    [{ ...text, task: "", cron: "0 8 * * *" }, /Say what to do/],
    [text, /either at or cron/],
    [{ ...text, at: "2027-01-03T09:00", cron: "0 8 * * *" }, /either at or cron/],
    [{ ...text, at: "2027-01-02T11:00" }, /has passed/],
    [{ ...text, at: "2027-01-02T11:00:00Z" }, /has passed/],
    [{ ...text, at: "2027-02-30T09:00" }, /Not a date/],
    [{ ...text, at: "2027-02-30T09:00Z" }, /Not a date/],
    [{ ...text, at: "tomorrow" }, /Not a date/],
    [{ ...text, cron: "every day" }, /five-field/],
    [{ ...text, cron: "0 0 8 * * *" }, /five-field/],
  ];
  for (const [index, [input, why]] of bad.entries()) {
    const refused = await zorro.create({ ...input, requestId: `bad-input-${index}` });
    assert.equal(refused.status, 400, JSON.stringify(input));
    assert.match(refused.error!, why);
    const told = await zorro.tool(input);
    assert.ok(told.includes(refused.error!), `${told} says ${refused.error}`);
  }
  assert.deepEqual(await zorro.tasks(), []);

  assert.match(await zorro.tool({ ...daily, cron: " 0 8 * * * " }), /^Set \(\w+\)\. First: /);
  assert.equal((await zorro.create({ ...daily, cron: " 0 8 * * * ", requestId: "from-page" })).status, 200);
  const made = await zorro.tasks();
  assert.deepEqual(
    made.map(({ title, task, cron, nextAt, state }) => ({ title, task, cron, nextAt, state })),
    Array.from({ length: 2 }, () => ({ ...daily, nextAt: NEXT, state: "scheduled" })),
  );
  assert.deepEqual(made.map(({ changes }) => changes.map(({ by, what }) => `${by} ${what}`)).sort(), [
    ["owner created"],
    ["zorro created"],
  ]);
});

test("the request itself is checked, and a refused one leaves its id free", async (t) => {
  const zorro = fixture(t);
  await zorro.open();
  for (const requestId of [undefined, "", "short", "x".repeat(101), "with space", 12345678])
    assert.equal((await zorro.create({ ...daily, requestId })).status, 400, String(requestId));
  for (const wrong of [{ runNow: "yes" }, { cron: 5 }, { cron: undefined, at: 5 }, { title: 5 }])
    assert.equal((await zorro.create({ ...daily, requestId: "request-1", ...wrong })).status, 400);

  // It would run now and be gone, and its time would never come.
  const once = { title: "Oven", task: "Check the oven", at: "2027-01-02T13:00" };
  const used = await zorro.create({ ...once, requestId: "request-1", runNow: true });
  assert.equal(used.status, 400);
  assert.match(used.error!, /one-time/);
  assert.deepEqual(await zorro.tasks(), []);

  const { status, ...made } = await zorro.create({ ...once, requestId: "request-1" });
  assert.equal(status, 200);
  assert.deepEqual(Object.keys(made).sort(), ["id", "nextAt", "title"]);
  assert.equal(made.nextAt, Date.parse("2027-01-02T13:00Z"));
  const offset = await zorro.create({ ...once, at: "2027-01-02T09:30:00-05:00", requestId: "request-2" });
  assert.equal(offset.nextAt, Date.parse("2027-01-02T14:30Z"));
  assert.equal((await zorro.tasks()).length, 2);
});

test("a request makes one task, also when repeated at once, after deletion and a restart", async (t) => {
  const zorro = fixture(t);
  await zorro.open();
  const body = { requestId: "request-1", title: "Oven", task: "Check the oven", at: "2027-01-02T13:00" };
  const answers = await Promise.all([zorro.create(body), zorro.create(body), zorro.create(body)]);
  const [first] = answers;
  assert.equal(first!.status, 200);
  assert.deepEqual(answers, [first, first, first]);
  assert.deepEqual(
    (await zorro.tasks()).map(({ id, changes }) => [id, changes.length]),
    [[first!.id, 1]],
  );

  for (const other of [{ title: "Stove" }, { task: "Clean it" }, { at: "2027-01-02T14:00" }]) {
    const conflict = await zorro.create({ ...body, ...other });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.id, undefined);
  }
  assert.equal((await zorro.tasks()).length, 1);

  assert.equal((await zorro.post("/tasks/delete", { id: first!.id })).status, 200);
  assert.deepEqual(await zorro.create(body), first);
  assert.deepEqual(await zorro.tasks(), []);

  // By now its time has passed too, which a new request would be refused for.
  zorro.faux.setResponses([fauxAssistantMessage("This must not run.")]);
  await zorro.reopenAfter(2 * 86_400_000);
  assert.deepEqual(await zorro.create(body), first);
  assert.equal((await zorro.create({ ...body, title: "Stove" })).status, 409);
  assert.equal((await zorro.create({ ...body, requestId: "request-2" })).status, 400);
  assert.deepEqual(await zorro.tasks(), []);
  assert.equal(zorro.faux.getPendingResponseCount(), 1);
});

test("a task runs at once only when asked, and keeps its next time", async (t) => {
  const zorro = fixture(t);
  await zorro.open();
  zorro.faux.setResponses([fauxAssistantMessage("Here it is."), fauxAssistantMessage("Not twice.")]);
  assert.equal((await zorro.create({ ...daily, title: "Quiet", requestId: "request-1" })).status, 200);
  const body = { ...daily, requestId: "request-2", runNow: true };
  const made = await zorro.create(body);
  assert.deepEqual([made.status, made.nextAt], [200, NEXT]);
  const find = async (title: string) => (await zorro.tasks()).find((task) => task.title === title)!;
  await zorro.until(async () => (await find("Briefing")).runs[0]?.outcome === "done");

  assert.deepEqual(await zorro.create(body), made);
  assert.equal((await zorro.create({ ...body, runNow: false })).status, 409);
  await zorro.reopenAfter(1_000);
  assert.deepEqual(await zorro.create(body), made);
  const { runs, nextAt, state } = await find("Briefing");
  assert.deepEqual([runs.map(({ trigger }) => trigger), nextAt, state], [["manual"], NEXT, "scheduled"]);
  assert.deepEqual((await find("Quiet")).runs, []);
  assert.equal(zorro.faux.getPendingResponseCount(), 1);
});

test("a full list refuses another task with a conflict", async (t) => {
  const zorro = fixture(t);
  await zorro.open();
  for (let i = 0; i < 200; i++)
    assert.equal((await zorro.create({ ...daily, requestId: `request-${i}` })).status, 200);
  const full = await zorro.create({ ...daily, requestId: "one-too-many" });
  assert.deepEqual([full.status, full.id], [409, undefined]);
  // What was made before is still answered.
  assert.equal((await zorro.create({ ...daily, requestId: "request-0" })).status, 200);
  assert.equal((await zorro.tasks()).length, 200);
});

/** The page of a signed-in owner, with every request that could change something. */
async function browse(t: TestContext) {
  const browser = await openBrowser(t);
  const { app, page, origin } = browser;
  await browser.openChat();
  const asked = browser.requests.length;
  const posts: { path: string; body: Record<string, unknown> }[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (request.method() === "POST" && pathname.startsWith("/tasks"))
      posts.push({ path: pathname, body: request.postDataJSON() });
  });
  const tasks = async () => {
    const response = await app.fetch(new Request("http://localhost/tasks/data"));
    return ((await response.json()) as { tasks: Task[] }).tasks;
  };
  return {
    ...browser,
    posts,
    tasks,
    dialog: page.locator("#editor"),
    open: (search = "") => page.goto(`${origin}/tasks${search}`),
    kept: () => page.evaluate(() => sessionStorage.getItem("zorro:podcast-draft")),
    async untouched() {
      assert.deepEqual(posts, [], "nothing was sent");
      assert.deepEqual(await tasks(), []);
      const about = browser.requests.slice(asked).filter((text) => /podcast|plants/i.test(text));
      assert.deepEqual(about, [], "the model was not asked");
    },
  };
}

test("the owner reviews a new task, and only the last button creates it", inBrowser, async (t) => {
  const browser = await browse(t);
  const { dialog, page, posts, tasks, untouched } = browser;
  await browser.open();
  await page.getByRole("button", { name: "New task" }).click();
  await dialog.waitFor();
  await dialog.getByText("Time zone: UTC.").waitFor();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await untouched();

  await page.getByRole("button", { name: "New task" }).click();
  const review = dialog.locator("#review");
  // An empty form goes nowhere.
  await dialog.getByRole("button", { name: "Review" }).click();
  assert.equal(await review.isVisible(), false);
  const now = dialog.locator("#run-now");
  assert.equal(await now.isVisible(), false);
  await dialog.locator("#task").fill("Tell me which plants need water");
  await dialog.locator("#repeat").selectOption("weekly");
  await dialog.locator("#weekday").selectOption("3");
  await dialog.locator("#time").fill("07:30");
  assert.equal(await now.isChecked(), false);
  // A choice to run now does not outlive the schedule it was made for.
  await now.check();
  await dialog.locator("#repeat").selectOption("once");
  await dialog.locator("#repeat").selectOption("weekly");
  assert.equal(await now.isChecked(), false);

  // Pressing Enter twice only opens the review.
  await dialog.locator("#title").fill("Plants");
  await dialog.locator("#title").press("Enter");
  await review.waitFor();
  await page.keyboard.press("Enter");
  const shown = (await review.textContent()) ?? "";
  for (const part of ["Plants", "Tell me which plants need water", "Every Wednesday", "UTC", "No. It waits"])
    assert.ok(shown.includes(part), `${part} in ${shown}`);
  await dialog.getByRole("button", { name: "Back" }).click();
  assert.equal(await dialog.locator("#title").inputValue(), "Plants");
  await untouched();
  await dialog.getByRole("button", { name: "Review" }).click();

  // The task is made, but the answer gets lost. Pressing again finds it instead of making another.
  await page.route(
    "**/tasks/create",
    async (route) => {
      const response = await browser.app.fetch(
        new Request("http://localhost/tasks/create", { method: "POST", body: route.request().postData() }),
      );
      assert.equal(response.status, 200);
      await route.abort();
    },
    { times: 1 },
  );
  const create = dialog.getByRole("button", { name: "Create task" });
  await create.click();
  await dialog.getByText("Couldn’t reach Zorro.").waitFor();
  await create.click();
  await page.locator("#note", { hasText: "Created “Plants”." }).waitFor();
  await page.locator("#tasks h3", { hasText: "Plants" }).waitFor();
  assert.equal(await dialog.isVisible(), false);

  assert.deepEqual(
    (await tasks()).map(({ title, cron, runs }) => ({ title, cron, runs })),
    [{ title: "Plants", cron: "30 7 * * 3", runs: [] }],
  );
  assert.deepEqual(
    posts.map(({ path }) => path),
    ["/tasks/create", "/tasks/create"],
  );
  assert.deepEqual(posts[0]!.body, posts[1]!.body);
  assert.equal(posts[0]!.body.runNow, undefined);
  browser.clean();
});

test("a podcast link only prepares a draft, and says what recording needs", inBrowser, async (t) => {
  const browser = await browse(t);
  const { dialog, kept, open, origin, page, untouched } = browser;
  const subject = "Garden birds & bees";
  await page.evaluate(
    (topic) => sessionStorage.setItem("zorro:podcast-draft", JSON.stringify({ topic })),
    subject,
  );
  await open("?draft=podcast&frequency=weekly");
  await dialog.waitFor();
  assert.equal(await dialog.locator("#repeat").inputValue(), "weekly");
  const brief = await dialog.locator("#task").inputValue();
  assert.ok(brief.includes(subject));
  assert.match(brief, /speech_narrate/);
  // No voice service is configured here.
  await dialog.locator("#podcast-note", { hasText: "Recording is not set up" }).waitFor();
  await dialog.getByText("An episode is recorded after you answer in the chat.").waitFor();
  assert.equal(await dialog.locator("#run-now").isChecked(), false);
  assert.equal(page.url(), `${origin}/tasks?draft=podcast&frequency=weekly`);

  // The review is as far as it goes without the owner.
  await dialog.getByRole("button", { name: "Review" }).click();
  await dialog.locator("#review", { hasText: subject }).waitFor();
  await untouched();
  await dialog.getByRole("button", { name: "Back" }).click();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await dialog.waitFor({ state: "hidden" });
  await page.waitForURL(`${origin}/tasks`);
  assert.equal(await kept(), null);

  // Without a subject from the gallery the owner has to name one.
  await open("?draft=podcast&frequency=daily");
  await dialog.waitFor();
  assert.equal(await dialog.locator("#repeat").inputValue(), "daily");
  await dialog.getByRole("button", { name: "Review" }).click();
  assert.equal(await dialog.locator("#review").isVisible(), false);
  const field = dialog.locator("#task");
  await field.fill((await field.inputValue()).replace("[what it is about]", "Old maps"));
  await dialog.getByRole("button", { name: "Review" }).click();
  await dialog.locator("#review", { hasText: "Old maps" }).waitFor();
  await untouched();

  await open("?draft=something");
  await page.getByText("Nothing is scheduled.").waitFor();
  assert.equal(await dialog.isVisible(), false);
  await untouched();
  browser.clean();
});
