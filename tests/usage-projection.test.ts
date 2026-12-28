/** /usage and /tasks/usage show the same use, read by one bounded reader. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { AssistantEntry, type ConversationId, type EntryId, recordUsage } from "@earendil-works/pi-durable";
import schedule from "../plugins/schedule/index.ts";
import usage from "../plugins/usage/index.ts";
import type { Amount, ModelAmount } from "../plugins/usage/ledger.ts";
import type { readUsage } from "../plugins/usage/read.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";

type Report = Awaited<ReturnType<typeof readUsage>>["report"];
type Summary = { complete: boolean; periods: (Amount & { id: string })[]; allTime: Amount };
type Tasks = { complete: boolean; today: Amount; level: string; models: ModelAmount[] };
/** `count` answers that are the same. */
type Spend = { at?: string; tokens?: number; cost?: number; count?: number };

/** 22:00 on the 9th for the owner. */
const NOW = Date.parse("2027-03-10T02:00Z");
const TODAY = "2027-03-10T01:00Z";
const YESTERDAY = "2027-03-09T04:30Z";

async function start(t: TestContext, options: Record<string, unknown> = {}) {
  t.mock.method(Date, "now", () => NOW);
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  const config: Config = {
    owner: "Owner",
    timezone: "America/New_York",
    port: 7800,
    model: `${model.provider}/${model.id}`,
    thinking: "off",
    providers: {},
    plugins: { schedule: options },
  };
  const home = mkdtempSync(join(tmpdir(), "zorro-projection-"));
  let app: Awaited<ReturnType<typeof openZorro>> | undefined;
  t.after(async () => {
    await app?.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  app = await openZorro({ config, home, models, persona: "test", plugins: { schedule, usage } });
  const { fetch, zorro } = app;
  const get = async <T>(path: string) => {
    const response = await fetch(new Request(`http://localhost${path}`));
    assert.equal(response.status, 200);
    return (await response.json()) as T;
  };
  return {
    faux,
    zorro,
    tasks: () => get<Tasks>("/tasks/usage"),
    summary: () => get<Summary>("/usage"),
    data: () => get<Report>("/usage/data"),
    /** Writes answers as Pi does: the entries and the running total in one commit. */
    spend: (id: ConversationId, { at = TODAY, tokens = 1, cost = 0, count = 1 }: Spend) =>
      zorro.harness.commit(async (tx) => {
        const spent = {
          input: tokens,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: tokens,
          cost: { input: cost, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
        };
        for (let i = 0; i < count; i++) await recordUsage(tx, id, "models", "box/small", spent);
        const message = {
          ...fauxAssistantMessage("Hello", { timestamp: Date.parse(at) }),
          provider: "box",
          model: "small",
          usage: spent,
        };
        let last: EntryId | undefined;
        for (let i = 0; i < count; i++)
          last = (await tx.appendEntry(id, { kind: AssistantEntry.kind, model: [message] })).id;
        return last!;
      }, zorro.ctx),
    another: () => zorro.harness.createConversation({ ownership: { kind: "ownerless" } }, zorro.ctx),
  };
}

test("both routes agree on the owner's day, the tokens and the cost", async (t) => {
  const { zorro, spend, another, tasks, summary } = await start(t, { dailyTokens: 100 });
  // Half past eleven in the evening and half past midnight for the owner; both are the 9th in UTC.
  await spend(zorro.main.id, { at: YESTERDAY, tokens: 1_000, cost: 5 });
  await spend(zorro.main.id, { at: "2027-03-09T05:30Z", tokens: 60, cost: 0.25 });
  await spend((await another()).id, { tokens: 30 });

  const [mine, other] = [await tasks(), await summary()];
  const today = other.periods.find(({ id }) => id === "today")!;
  assert.deepEqual([today.tokens, today.cost, today.unpricedTokens], [90, 0.25, 30]);
  assert.deepEqual([mine.today.tokens, mine.today.cost, mine.today.unpricedTokens], [90, 0.25, 30]);
  assert.equal(mine.level, "near");
  assert.deepEqual(
    mine.models.map(({ name, tokens, cost }) => [name, tokens, cost]),
    [["box/small", other.allTime.tokens, other.allTime.cost]],
  );
  assert.deepEqual([other.allTime.tokens, other.allTime.cost], [1_090, 5.25]);
  assert.deepEqual([mine.complete, other.complete], [true, true]);
});

test("a fork's inherited answers count once, in the chat they were written in", async (t) => {
  const { zorro, spend, tasks, data } = await start(t);
  const at = await spend(zorro.main.id, { tokens: 10 });
  const fork = await zorro.main.fork(at, { ownership: { kind: "ownerless" } }, zorro.ctx);
  await spend(fork.id, { tokens: 25 });
  assert.equal((await fork.entries({}, 10, undefined, zorro.ctx)).items.length, 2);

  assert.equal((await tasks()).today.tokens, 35);
  const { sources, allTime } = await data();
  assert.deepEqual(
    sources.map(({ id, tokens, answers }) => [id, tokens, answers]),
    [
      [String(fork.id), 25, 1],
      ["main", 10, 1],
    ],
  );
  assert.equal(allTime.total.tokens, 35);
});

test("a summary of the chat repeats no answer, and its own use is only in the running total", {
  timeout: 20_000,
}, async (t) => {
  const { faux, zorro, tasks, data } = await start(t);
  const { main, ctx, message, harness } = zorro;
  await main.configure({ compaction: { keepRecentTokens: 1 } }, ctx);
  faux.setResponses(["One.", "Two.", "They counted."].map((text) => fauxAssistantMessage(text)));
  for (const text of ["First", "Second"])
    assert.equal((await (await main.submit(message(text, "owner"), ctx)).wait(ctx)).status, "done");
  const before = await data();
  const month = before.periods[2]!.total.tokens;
  assert.ok(month > 0);
  assert.equal(before.allTime.total.tokens, month);

  const { outcome } = (await harness.waitForTask(await main.compact(undefined, ctx), ctx)).state;
  assert.ok(outcome.status === "completed" && outcome.result.submissionId !== undefined);
  await main.waitForIdle(ctx);
  const after = await data();
  assert.deepEqual(after.periods, before.periods);
  assert.deepEqual(after.sources, before.sources);
  assert.equal((await tasks()).today.tokens, month);
  assert.ok(after.allTime.total.tokens > month);
});

test("today is read without going through older entries", async (t) => {
  const { zorro, spend, tasks, data } = await start(t);
  await spend(zorro.main.id, { at: YESTERDAY, count: 300 });
  await spend(zorro.main.id, { tokens: 7 });
  const entries = t.mock.method(zorro.main, "entries");
  assert.equal((await tasks()).today.tokens, 7);
  assert.equal(entries.mock.callCount(), 1);
  assert.equal((await data()).periods[1]!.total.tokens, 307);
  assert.ok(entries.mock.callCount() > 2);
});

test("both routes say when there are more conversations than they read", { timeout: 60_000 }, async (t) => {
  const { spend, another, tasks, summary } = await start(t);
  const today = async () => {
    const [mine, other] = [await tasks(), await summary()];
    assert.deepEqual([mine.today.tokens, mine.complete], [other.periods[0]!.tokens, other.complete]);
    return [mine.today.tokens, mine.complete];
  };
  const oldest = await another();
  await spend(oldest.id, { tokens: 7 });
  // With the main chat that makes 200, which is all of them.
  for (let i = 0; i < 198; i++) await another();
  assert.deepEqual(await today(), [7, true]);
  for (let i = 0; i < 2; i++) await another();
  assert.deepEqual(await today(), [0, false]);
});

test("both routes say when a conversation is longer than they read", { timeout: 60_000 }, async (t) => {
  const { zorro, spend, tasks, summary } = await start(t);
  for (let i = 0; i < 10; i++) await spend(zorro.main.id, { count: 1_000 });
  const [mine, other] = [await tasks(), await summary()];
  assert.deepEqual([mine.complete, other.complete], [false, false]);
  assert.equal(mine.today.tokens, other.periods[0]!.tokens);
  assert.ok(mine.today.tokens > 5_000 && mine.today.tokens < 10_000, String(mine.today.tokens));
  // The running total is not cut.
  assert.equal(other.allTime.tokens, 10_000);
});
