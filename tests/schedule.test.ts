import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import schedule, { localTime } from "../plugins/schedule/index.ts";
import { countRuns, dayStart, localStamp, MOST_COUNTED, nextRun } from "../plugins/schedule/time.ts";
import type { Config } from "../src/config.ts";
import { history } from "../src/history.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";

test("local reminders reject invalid wall times and choose the first repeated minute", () => {
  const zone = "America/Indiana/Indianapolis";
  assert.throws(() => localTime("2027-02-29T08:00", zone), /Not a date/);
  assert.throws(() => localTime("2027-03-14T02:30", zone), /does not exist/);
  assert.equal(localTime("2027-11-07T01:30", zone), Date.parse("2027-11-07T05:30Z"));
});

test("a daily time runs once a day when the clocks change, and an hourly one follows the real hours", () => {
  const zone = "America/Indiana/Indianapolis";
  const at = (text: string) => Date.parse(text);
  const runs = (cron: string, from: string, count: number, timeZone = zone) => {
    const found: string[] = [];
    let after = at(from);
    while (found.length < count) {
      after = nextRun(cron, after, timeZone);
      found.push(new Date(after).toISOString().slice(0, 16));
    }
    return found;
  };
  // 02:30 does not exist on March 14, 2027. The run comes an hour later by the clock, and only that day.
  assert.deepEqual(runs("30 2 * * *", "2027-03-13T12:00Z", 2), ["2027-03-14T07:30", "2027-03-15T06:30"]);
  assert.deepEqual(runs("0 * * * *", "2027-03-14T06:00Z", 2), ["2027-03-14T07:00", "2027-03-14T08:00"]);
  // 01:30 comes twice on November 7, 2027.
  assert.deepEqual(runs("30 1 * * *", "2027-11-07T00:00Z", 2), ["2027-11-07T05:30", "2027-11-08T06:30"]);
  assert.deepEqual(runs("30 1 * * *", "2027-11-07T06:10Z", 1), ["2027-11-08T06:30"]);
  assert.deepEqual(runs("*/30 * * * *", "2027-11-07T05:00Z", 4), [
    "2027-11-07T05:30",
    "2027-11-07T06:00",
    "2027-11-07T06:30",
    "2027-11-07T07:00",
  ]);
  assert.deepEqual(runs("0 8 * * 1-5", "2027-01-01T14:00Z", 2, "UTC"), [
    "2027-01-04T08:00",
    "2027-01-05T08:00",
  ]);
  assert.equal(localStamp(at("2027-07-01T12:00Z"), zone), "2027-07-01T08:00");
});

test("scheduled times are counted up to a bound", () => {
  const from = Date.parse("2027-01-03T08:00Z");
  const count = (cron: string, until: string) => countRuns(cron, from, Date.parse(until), "UTC");
  assert.equal(count("0 8 * * *", "2027-01-03T12:00Z"), 0);
  assert.equal(count("0 8 * * *", "2027-01-05T08:00Z"), 2);
  assert.equal(count("0 8 * * *", "2027-01-02T08:00Z"), 0);
  assert.equal(count("* * * * *", "2027-06-01T00:00Z"), MOST_COUNTED);
});

test("counting stays quick for a rule by the second, even while the clocks change", () => {
  const zone = "America/Indiana/Indianapolis";
  const started = performance.now();
  // The tools refuse such a rule, but one could be stored.
  for (const from of ["2027-03-14T07:00Z", "2027-11-07T05:30Z", "2027-07-01T00:00Z"])
    assert.equal(
      countRuns("* * * * * *", Date.parse(from), Date.parse("2028-01-01T00:00Z"), zone),
      MOST_COUNTED,
    );
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 5_000, `Took ${elapsed} ms.`);
});

test("times stay in order where the clocks change by half an hour, and a day can begin after midnight", () => {
  const next = (cron: string, from: string, count: number) => {
    const found: string[] = [];
    let after = Date.parse(from);
    while (found.length < count) {
      after = nextRun(cron, after, "Australia/Lord_Howe");
      found.push(new Date(after).toISOString().slice(0, 16));
    }
    return found;
  };
  // 02:00 becomes 02:30. The skipped 02:15 moves to 02:45, which the rule names too, and 02:30 still comes first.
  assert.deepEqual(next("15,30,45 2 * * *", "2027-10-02T12:00Z", 3), [
    "2027-10-02T15:30",
    "2027-10-02T15:45",
    "2027-10-03T15:15",
  ]);
  // 02:00 becomes 01:30, so 01:30 and 01:45 come twice.
  assert.deepEqual(next("*/15 * * * *", "2027-04-03T14:30Z", 4), [
    "2027-04-03T14:45",
    "2027-04-03T15:00",
    "2027-04-03T15:15",
    "2027-04-03T15:30",
  ]);
  assert.deepEqual(next("45 1 * * *", "2027-04-03T12:00Z", 2), ["2027-04-03T14:45", "2027-04-04T15:15"]);
  // Midnight does not exist in Santiago on September 5, 2027.
  assert.equal(
    dayStart(Date.parse("2027-09-05T12:00Z"), "America/Santiago"),
    Date.parse("2027-09-05T04:00Z"),
  );
});

test("schedule mutations replay safely and reminders retry across reopen", {
  timeout: 5000,
}, async (t) => {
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
  const home = mkdtempSync(join(tmpdir(), "zorro-schedule-"));
  let app: Awaited<ReturnType<typeof openZorro>> | undefined;
  t.after(async () => {
    await app?.close();
    rmSync(home, { recursive: true, force: true });
  });
  let replayed = 0;
  let cancelledId = "";
  const replayingSchedule: Plugin = async (zorro, options) => {
    const original = await schedule(zorro, options);
    const tools = original.extension?.tools?.map((tool) => ({
      ...tool,
      execute: (async (...args) => {
        const first = await tool.execute(...args);
        assert.deepEqual(await tool.execute(...args), first);
        replayed++;
        if (tool.name === "schedule_add" && (args[0] as { title?: string }).title === "Cancel me") {
          const text = first.output?.[0];
          assert.ok(text?.type === "text");
          cancelledId = /Set \((\w+)\)/.exec(text.text)?.[1] ?? "";
        }
        return first;
      }) as typeof tool.execute,
    }));
    return { ...original, extension: { ...original.extension, tools } };
  };
  const options = { config, home, models, persona: "test", plugins: { schedule: replayingSchedule } };
  app = await openZorro(options);
  const ask = async (text: string) => {
    const { main, ctx, message } = app!.zorro;
    const submission = await main.submit(message(text, "owner"), ctx);
    assert.equal((await submission.wait(ctx)).status, "done");
  };
  faux.setResponses([
    fauxAssistantMessage(
      [
        fauxToolCall("schedule_add", { title: "Saved", task: "Check the oven", at: "2027-01-02T12:01" }),
        fauxToolCall("schedule_add", { title: "Cancel me", task: "Keep quiet", at: "2027-01-02T12:01" }),
      ],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("Scheduled."),
    () => {
      assert.ok(cancelledId);
      return fauxAssistantMessage(fauxToolCall("schedule_cancel", { id: cancelledId }), {
        stopReason: "toolUse",
      });
    },
    fauxAssistantMessage("Cancelled."),
  ]);
  await ask("Set two reminders.");
  await ask("Cancel one reminder.");
  assert.equal(replayed, 3);
  await app.close();

  now += 60_000;
  faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "Test model rejected" })]);
  app = await openZorro(options);
  for (let i = 0; app.zorro.harness.wake().active && i < 100; i++) await setTimeout(10);
  assert.deepEqual(app.zorro.harness.wake(), { active: false, at: now + 5_000 });
  await app.close();

  now += 5_000;
  faux.setResponses([fauxAssistantMessage("Please check the oven.")]);
  app = await openZorro(options);
  const { main, ctx } = app.zorro;
  for (let i = 0; app.zorro.harness.wake().active && i < 100; i++) await setTimeout(10);
  const lines = (await history(main, ctx, 20)).map((entry) => entry.text);
  const entries = (await main.entries({}, 100, undefined, ctx)).items;
  const reminders = entries.filter((entry) => (entry.data as { source?: string })?.source === "schedule");
  assert.equal(reminders.length, 1);
  assert.match((reminders[0]!.data as { text: string }).text, /Scheduled now: "Saved"/);
  assert.ok(lines.includes("Please check the oven."));
  assert.equal(app.zorro.harness.wake().active, false);
});
