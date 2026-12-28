/** What the owner finds after the backend process was killed and started again: `src/main.ts` over HTTP, on one home. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ActionRecord } from "../plugins/actions/state.ts";
import type { ThreadView } from "../plugins/chat/threads.ts";
import type { ChatItem } from "../src/history.ts";
import { type Backend, crashFixture, eventually } from "./fixtures/crash-host.ts";

const DAY = 86_400_000;

type History = { messages: ChatItem[]; older: boolean };
type Task = { id: string; title: string; cron?: string; nextAt: number; state: string };
type Activity = { items: { what: string; detail: string; outcome: string; result: string }[] };

const history = (backend: Backend, thread = "main", range = ""): Promise<History> =>
  backend.ok(`/history?thread=${thread}${range}`);
const texts = (messages: ChatItem[]) => messages.map(({ text }) => text);

test("a kill in the middle of two runs loses neither, and a repeated send stays one message", {
  timeout: 60_000,
}, async (t) => {
  const { start, model } = await crashFixture(t);
  const first = await start();
  const { id: thread } = await first.ok("/threads", { title: "Shopping" });

  const known = { text: "Plan the trip", id: "trip" };
  const accepted = await first.ok("/send", known);
  const unsure = { text: "Buy bread", id: "bread", thread };
  // This client gets no further than sending: whether the answer still reached it does not matter to what follows.
  const sending = first.call("/send", unsure).then(
    () => {},
    () => {},
  );
  await Promise.all([model.next(/Plan the trip/), model.next(/Buy bread/)]);
  assert.equal((await first.ok("/send/status?id=trip")).state, "working");
  await first.kill();
  await sending;
  await assert.rejects(first.call("/send", known), "Nothing answers while the backend is down");

  const second = await start();
  assert.deepEqual(await second.ok("/send", known), accepted);
  const late = await second.ok("/send", unsure);
  assert.deepEqual([late.status, late.thread], ["accepted", thread]);
  assert.deepEqual(await second.ok("/send", unsure), late);
  assert.equal((await second.call("/send", { ...known, text: "Cancel the trip" })).status, 409);

  for (const { request, answer, id } of [
    { request: known, answer: "Trip planned.", id: "main" },
    { request: unsure, answer: "Bread is on the list.", id: thread },
  ]) {
    const page = await second.page(id);
    assert.deepEqual(texts(await page.history()), [request.text]);
    (await model.next(new RegExp(request.text))).say(answer);
    await page.answered(answer);
    page.leave();

    assert.deepEqual(texts((await history(second, id)).messages), [request.text, answer]);
    const status = await second.ok(`/send/status?id=${request.id}&thread=${id}`);
    assert.deepEqual([status.state, status.finished], ["done", true]);
  }
  // A finished message can still be sent again, and that asks the model nothing.
  assert.deepEqual(await second.ok("/send", known), accepted);
  assert.deepEqual(texts((await history(second)).messages), ["Plan the trip", "Trip planned."]);
  assert.deepEqual(model.unexpected(), []);
});

test("a page that lost its stream reconnects, and every conversation is where it was", {
  timeout: 60_000,
}, async (t) => {
  const { start, model } = await crashFixture(t);
  /** Sends a message, has the model answer it and waits until the work is over. Returns what the model was sent. */
  const exchange = async (backend: Backend, thread: string, text: string, answer: string) => {
    const page = await backend.page(thread);
    await backend.ok("/send", { text, thread });
    const request = await model.next(new RegExp(text));
    request.say(answer);
    await page.answered(answer);
    page.leave();
    return request.body;
  };

  const first = await start();
  const { id: garden } = await first.ok("/threads", { title: "Garden" });
  await exchange(first, "main", "Good morning", "Morning!");
  await exchange(first, garden, "When do I prune roses", "In March.");
  const before = { main: await history(first), garden: await history(first, garden) };
  await first.ok("/threads/read", { id: "main", through: before.main.messages.at(-1)!.id });
  const threads = await first.ok("/threads");
  assert.deepEqual(
    threads.threads.map(({ id, title, unread }: ThreadView) => [id, title, unread]),
    [
      ["main", "Main chat", 0],
      [garden, "Garden", 1],
    ],
  );
  const open = await first.page(garden);
  assert.deepEqual(await open.history(), before.garden.messages);
  await first.kill();
  await open.ended();

  const second = await start();
  const pages = { main: await second.page(), garden: await second.page(garden) };
  assert.deepEqual(await pages.main.history(), before.main.messages);
  assert.deepEqual(await pages.garden.history(), before.garden.messages);
  assert.deepEqual(await second.ok("/threads"), threads);
  assert.deepEqual(await history(second, garden), before.garden);
  // Back through one thread, a message at a time.
  const newest = await history(second, garden, "&limit=1");
  assert.deepEqual([texts(newest.messages), newest.older], [["In March."], true]);
  const oldest = await history(second, garden, `&limit=1&before=${newest.messages[0]!.id}`);
  assert.deepEqual([texts(oldest.messages), oldest.older], [["When do I prune roses"], false]);

  // The new process continues the conversation with what the old one knew, and only its own page hears of it.
  const sent = await exchange(second, garden, "And the hedge", "In June.");
  assert.match(sent, /When do I prune roses.*In March\..*And the hedge/s);
  assert.doesNotMatch(sent, /Good morning/);
  await pages.garden.answered("In June.");
  assert.deepEqual(pages.garden.messages(), ["And the hedge", "In June."]);
  await exchange(second, "main", "Good night", "Sleep well.");
  await pages.main.answered("Sleep well.");
  assert.deepEqual(pages.main.messages(), ["Good night", "Sleep well."]);
  assert.deepEqual(model.unexpected(), []);
});

test("jobs survive a kill right after they were set, and one that came due while Zorro was down runs once", {
  timeout: 90_000,
}, async (t) => {
  const { start, model } = await crashFixture(t);
  const tasks = async (backend: Backend) =>
    ((await backend.ok("/tasks/data")).tasks as Task[]).map(({ id, title, cron, nextAt, state }) => ({
      id,
      title,
      cron,
      nextAt,
      state,
    }));

  const first = await start();
  await first.ok("/send", { text: "Remind me of two things" });
  const tomorrow = new Date(Date.now() + DAY).toISOString().slice(0, 16);
  const later = new Date(Date.now() + 30 * DAY);
  const yearly = `${later.getUTCMinutes()} ${later.getUTCHours()} ${later.getUTCDate()} ${later.getUTCMonth() + 1} *`;
  (await model.next(/Remind me of two things/)).use(
    { name: "schedule_add", args: { title: "Water plants", task: "Say it is time.", at: tomorrow } },
    { name: "schedule_add", args: { title: "Renew passport", task: "Say it runs out.", cron: yearly } },
  );
  // The model gets the results of both calls, so both jobs are stored. It never answers.
  await model.next(/Set \(/);
  await first.kill();

  const second = await start();
  const page = await second.page();
  (await model.next(/Set \(/)).say("Both are set.");
  await page.answered("Both are set.");
  const planned = await tasks(second);
  assert.deepEqual(
    planned.map(({ title, cron, state }) => [title, cron, state]),
    [
      ["Water plants", undefined, "scheduled"],
      ["Renew passport", yearly, "scheduled"],
    ],
  );
  assert.equal(planned[0]!.nextAt, Date.parse(`${tomorrow}Z`));
  await second.kill();

  const third = await start({
    preload: ["crash-clock.ts"],
    env: { ZORRO_TEST_CLOCK_AHEAD: String(2 * DAY) },
  });
  const due = await model.next(/Scheduled now/);
  assert.match(due.body, /Scheduled now: \\"Water plants\\"\. Say it is time\..*It was due /s);
  assert.doesNotMatch(due.body, /Scheduled now: \\"Renew passport/);
  const reader = await third.page();
  due.say("Time to water the plants.");
  await reader.answered("Time to water the plants.");
  // The run is recorded in a commit after the answer.
  const left = await eventually(async () => {
    const now = await tasks(third);
    return now.length === 1 ? now : undefined;
  }, "the end of the reminder");
  assert.deepEqual(left, [planned[1]]);
  const { items } = (await third.ok("/tasks/activity")) as Activity;
  assert.deepEqual(
    items
      .filter(({ what }) => what === "Ran a scheduled task")
      .map(({ detail, outcome, result }) => [detail, outcome, result]),
    [["Water plants", "done", "Time to water the plants."]],
  );
  assert.equal(items.filter(({ what }) => what === "Set a reminder or task").length, 2);
  assert.deepEqual(texts((await history(third)).messages), [
    "Remind me of two things",
    "Both are set.",
    "Time to water the plants.",
  ]);
  assert.deepEqual(model.unexpected(), []);
});

test("an approved action that was cut off is left to the owner, and the one behind it runs once", {
  timeout: 60_000,
}, async (t) => {
  const { start, model, destination } = await crashFixture(t, { actions: { local: ["browser_open"] } });
  const options = { preload: ["crash-actions.ts"], env: { ZORRO_TEST_DESTINATION: destination.url } };
  const action = async (backend: Backend, name: string) => {
    const { actions } = (await backend.ok("/actions")) as { actions: ActionRecord[] };
    const found = actions.filter(({ summary }) => summary === `Open https://example.com/${name}`);
    assert.equal(found.length, 1, name);
    return found[0]!;
  };
  const approve = (backend: Backend, { id }: ActionRecord) =>
    backend.call("/actions/decide", { id, decision: "approve" });

  const first = await start(options);
  const page = await first.page();
  await first.ok("/send", { text: "Open both pages" });
  (await model.next(/Open both pages/)).use(
    ...["one", "two"].map((name) => ({
      name: "browser_open",
      args: { url: `https://example.com/${name}`, why: "The owner asked for it." },
    })),
  );
  (await model.next(/is waiting for owner review/)).say("Both wait for you.");
  await page.answered("Both wait for you.");
  assert.deepEqual(destination.unexpected(), [], "Nothing runs before the owner approves");

  const [one, two] = [await action(first, "one"), await action(first, "two")];
  assert.deepEqual([one.status, two.status], ["pending", "pending"]);
  assert.equal((await approve(first, one)).status, 200);
  // The destination has the request, and the backend dies before it hears how that went.
  assert.equal(JSON.parse((await destination.next(/example\.com/)).body).id, one.id);
  assert.equal((await approve(first, two)).status, 200);
  assert.deepEqual(
    [(await action(first, "one")).status, (await action(first, "two")).status],
    ["running", "approved"],
  );
  await first.kill();

  const second = await start(options);
  // Only the second action is sent now. The first may have happened, so nothing repeats it.
  const effect = await destination.next(/example\.com/);
  assert.equal(JSON.parse(effect.body).id, two.id);
  const unclear = await action(second, "one");
  assert.equal(unclear.status, "uncertain");
  assert.match(unclear.error ?? "", /interrupted\. Check the destination/);
  assert.equal(unclear.events?.at(-1)?.what, "Interrupted by a restart");
  assert.equal((await approve(second, one)).status, 409);

  const reader = await second.page();
  effect.respond(Response.json({ status: "succeeded", result: "Simulated." }));
  const report = await model.next(/status: succeeded/);
  assert.ok(report.body.includes(`Action ${two.id} `));
  report.say("The second page is open.");
  await reader.answered("The second page is open.");

  const done = await action(second, "two");
  assert.deepEqual([done.status, done.result], ["succeeded", "Simulated."]);
  assert.equal((await action(second, "one")).status, "uncertain");
  assert.deepEqual(destination.unexpected(), []);
  assert.deepEqual(model.unexpected(), []);
});
