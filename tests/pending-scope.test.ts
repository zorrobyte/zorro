/**
 * Which waiting request to a connected app a call finds again: the one from its own origin, and never that of the owner,
 * another task, another occurrence or untraced work. The real plugins in a temporary home, with a scripted model and a
 * fake Composio.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  createModels,
  type FauxResponseStep,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import chat from "../plugins/chat/index.ts";
import type { AppTool, ConnectionsAdapter } from "../plugins/connections/composio.ts";
import { createConnectionsPlugin } from "../plugins/connections/index.ts";
import { type AppRequest, Requests } from "../plugins/connections/requests.ts";
import schedule from "../plugins/schedule/index.ts";
import { Schedule } from "../plugins/schedule/state.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";

process.env.COMPOSIO_API_KEY = "fixture-composio-key";

const options = { timeout: 30_000 };
const START = Date.parse("2027-01-02T12:00Z");
/** Once a year, so that only the test starts it. */
const YEARLY = "0 8 1 1 *";
const SEND: AppTool = {
  slug: "GMAIL_SEND_EMAIL",
  toolkit: "gmail",
  name: "Send email",
  description: "Sends an email.",
  tags: ["openWorldHint"],
  version: "20261201_00",
  input: { type: "object", properties: {} },
};
const LETTER = { to: "test@example.com", body: "Only simulated." };

type Task = { id: string; title: string; runs: { outcome: string }[] };

const uses = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
  fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
/** Every call in these tests is for the same letter, so only its origin differs. */
const letter = () => uses("connection_run", { tool: SEND.slug, arguments: LETTER });
const done = () => fauxAssistantMessage("Done.");
const failing = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "Test model rejected" });

async function fixture(t: TestContext) {
  let now = START;
  t.mock.method(Date, "now", () => now);
  const home = mkdtempSync(join(tmpdir(), "zorro-pending-scope-"));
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
    plugins: { connections: { userId: "owner-1", toolkits: ["gmail"] } },
  };
  /** What reached the connected app. */
  const calls: { slug: string; args: object }[] = [];
  const adapter: ConnectionsAdapter = {
    connections: async (toolkits) =>
      toolkits.map((toolkit) => ({
        toolkit,
        name: toolkit,
        connected: true,
        account: `ca_first_${toolkit}`,
        status: "ACTIVE",
      })),
    authorize: async () => "https://connect.example.test/start",
    disconnect: async () => {},
    search: async () => [SEND],
    tool: async (slug) => {
      if (slug !== SEND.slug) throw new Error(`Tool ${slug} not found`);
      return SEND;
    },
    execute: async (slug, args) => {
      calls.push({ slug, args });
      return { status: "succeeded", data: { ok: true } };
    },
  };
  const plugins = { chat, connections: createConnectionsPlugin(() => adapter), schedule };
  let app: Awaited<ReturnType<typeof openZorro>> | undefined;
  t.after(async () => {
    await app?.close();
    rmSync(home, { recursive: true, force: true });
  });
  const open = async () => {
    app = await openZorro({ home, config, models, persona: "test", plugins });
  };
  await open();
  const zorro = () => app!.zorro;

  const must = async <T>(path: string, body?: object): Promise<T> => {
    const response = await app!.fetch(
      new Request(
        `http://localhost${path}`,
        body && {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
      ),
    );
    const text = await response.text();
    assert.equal(response.status, 200, `${path}: ${text}`);
    return JSON.parse(text) as T;
  };
  const until = async (check: () => boolean | Promise<boolean>, what: string) => {
    for (let attempt = 0; attempt < 400; attempt++) {
      if (await check()) return;
      await delay(10);
    }
    assert.fail(`Timed out waiting for ${what}`);
  };
  const settled = () => until(() => !zorro().harness.wake().active, "all work to end");

  /** A message in the main chat, and everything it starts. */
  const say = async (source: string, steps: FauxResponseStep[]) => {
    faux.setResponses([...steps, done()]);
    const { ctx, main, message } = zorro();
    const submission = await main.submit(message("Please take care of this.", source), ctx);
    assert.equal((await submission.wait(ctx)).status, "done");
    await settled();
  };
  const tasks = async () => (await must<{ tasks: Task[] }>("/tasks/data")).tasks;
  const outcomes = async (id: string) =>
    (await tasks()).find((task) => task.id === id)?.runs.map(({ outcome }) => outcome) ?? [];
  const ended = async (id: string) =>
    (await outcomes(id)).filter((outcome) => !["running", "retrying"].includes(outcome)).length;
  /** As stored, oldest first. */
  const requests = async (): Promise<readonly Readonly<AppRequest>[]> =>
    ((await zorro().harness.snapshot(Requests, zorro().ctx))?.requests ?? []) as readonly AppRequest[];
  const only = async () => {
    const found = await requests();
    assert.equal(found.length, 1);
    return found[0]!;
  };

  return {
    calls,
    ended,
    faux,
    must,
    only,
    outcomes,
    requests,
    say,
    until,
    zorro,
    async add(title: string) {
      await say("owner", [uses("schedule_add", { title, task: `Do ${title}`, cron: YEARLY })]);
      const found = (await tasks()).find((task) => task.title === title);
      assert.ok(found, title);
      return found.id;
    },
    /** Presses Run now, and waits until the run has ended. */
    async run(id: string, ...steps: FauxResponseStep[]) {
      const before = await ended(id);
      faux.setResponses([...steps, done()]);
      await must("/tasks/run", { id });
      await until(async () => (await ended(id)) > before, "the run to end");
      await settled();
    },
    allow: ({ id, digest }: Readonly<AppRequest>) =>
      must("/connections/scopes/grant", { request: id, digest, days: 30, uses: 5 }),
    deny: ({ id, digest }: Readonly<AppRequest>) =>
      must("/connections/decide", { id, digest, decision: "deny" }),
    /** Restarts Zorro at a later time, as timers follow the real clock and not the mocked one. */
    async reopenAfter(milliseconds: number) {
      await app!.close();
      now += milliseconds;
      await open();
    },
  };
}

test("what waits for others does not stand in the way of a task's permission", options, async (t) => {
  const f = await fixture(t);
  const id = await f.add("Letter");
  const other = await f.add("Other letter");
  await f.run(id, letter());
  const first = await f.only();
  await f.allow(first);
  await f.deny(first);

  await f.say("owner", [letter()]);
  await f.run(other, letter());
  // The report of work that some earlier run asked for, and nothing tells which.
  await f.say("computer", [letter()]);
  const waiting = (await f.requests()).slice(1);
  assert.deepEqual(
    waiting.map(({ status, source, task, untraced }) => [status, source, task?.id, untraced === true]),
    [
      ["pending", "owner", undefined, false],
      ["pending", "schedule", other, false],
      ["pending", "computer", undefined, true],
    ],
  );
  assert.deepEqual(f.calls, []);

  await f.run(id, letter());
  await f.until(() => f.calls.length > 0, "the letter to be sent");
  await f.until(async () => (await f.requests()).at(-1)?.status === "succeeded", "its request to succeed");
  const after = await f.requests();
  assert.equal(after.length, 5);
  assert.equal(after.at(-1)!.task?.id, id);
  assert.ok(after.at(-1)!.grantId);
  assert.deepEqual(
    after.slice(1, 4).map((entry) => [entry.id, entry.status]),
    waiting.map((entry) => [entry.id, "pending"]),
  );
  assert.deepEqual(f.calls, [{ slug: SEND.slug, args: LETTER }]);
});

test("the same origin finds what it asked before", options, async (t) => {
  const f = await fixture(t);
  const id = await f.add("Letter");
  await f.say("owner", [letter(), letter()]);
  await f.say("owner", [letter()]);
  assert.equal((await f.requests()).length, 1, "the owner's own request");
  await f.run(id, letter(), letter());
  assert.equal((await f.requests()).length, 2, "one for the occurrence of the task");
  await f.say("computer", [letter()]);
  await f.say("computer", [letter()]);
  const all = await f.requests();
  assert.deepEqual(
    all.map(({ status, source, task }) => [status, source, task?.id]),
    [
      ["pending", "owner", undefined],
      ["pending", "schedule", id],
      ["pending", "computer", undefined],
    ],
  );
  assert.deepEqual(f.calls, []);
});

test("a retry after a restart finds the request that still waits", options, async (t) => {
  const f = await fixture(t);
  const id = await f.add("Letter");
  f.faux.setResponses([letter(), failing()]);
  await f.must("/tasks/run", { id });
  await f.until(async () => (await f.outcomes(id))[0] === "retrying", "a retry");
  const asked = await f.only();
  assert.equal(asked.status, "pending");

  f.faux.setResponses([letter(), done()]);
  await f.reopenAfter(5_000);
  await f.until(async () => (await f.ended(id)) === 1, "the retry to end");
  assert.equal(f.faux.getPendingResponseCount(), 0, "the retry made the call again");
  const still = await f.only();
  assert.deepEqual([still.id, still.status], [asked.id, "pending"]);
  assert.deepEqual(f.calls, []);
});

test("an earlier occurrence that still waits leaves the next one its permission", options, async (t) => {
  const f = await fixture(t);
  const id = await f.add("Letter");
  await f.run(id, letter());
  const first = await f.only();
  await f.allow(first);

  await f.run(id, letter(), letter());
  await f.until(async () => (await f.requests()).at(-1)?.status === "succeeded", "the letter to be sent");
  const [waiting, made, ...more] = await f.requests();
  assert.deepEqual(more, []);
  assert.deepEqual([waiting!.id, waiting!.status, waiting!.grantId], [first.id, "pending", undefined]);
  assert.ok(made!.grantId);
  assert.equal(made!.task?.version, first.task?.version);
  assert.notEqual(made!.task?.run, first.task?.run);
  assert.equal(f.calls.length, 1);
});

test("a task that was changed during its run asks for itself again", options, async (t) => {
  const f = await fixture(t);
  const id = await f.add("Letter");
  const changed: FauxResponseStep = async () => {
    const { ctx, harness } = f.zorro();
    await harness.commit(async (tx) => {
      (await tx.doc(Schedule)).jobs[id]!.task = "Something else";
    }, ctx);
    return letter();
  };
  await f.run(id, letter(), changed);
  const [before, after, ...more] = await f.requests();
  assert.deepEqual(more, []);
  assert.deepEqual([before!.status, after!.status], ["pending", "pending"]);
  assert.equal(after!.task?.run, before!.task?.run);
  assert.notEqual(after!.task?.version, before!.task?.version);
  assert.deepEqual(f.calls, []);
});
