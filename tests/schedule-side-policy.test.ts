/**
 * Scheduled tasks that belong to a side chat: where they run and report, and that no permission, evidence or result
 * crosses from one chat or task to another. The real plugins in a temporary home, with a scripted model, simulated
 * actions and a fake Composio.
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
import type { Conversation, ConversationId } from "@earendil-works/pi-durable";
import { createActionsPlugin } from "../plugins/actions/index.ts";
import type { ActionRecord, Mode, Permission } from "../plugins/actions/state.ts";
import type { Action } from "../plugins/actions/types.ts";
import chat from "../plugins/chat/index.ts";
import type { AppTool, ConnectionsAdapter } from "../plugins/connections/composio.ts";
import { createConnectionsPlugin } from "../plugins/connections/index.ts";
import schedule from "../plugins/schedule/index.ts";
import { History, Schedule } from "../plugins/schedule/state.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";

process.env.COMPOSIO_API_KEY = "fixture-composio-key";

const options = { timeout: 30_000 };
const START = Date.parse("2027-01-02T12:00Z");
/** Once a year, so that only the test starts it. */
const YEARLY = "0 8 1 1 *";
/** The name of a chat, which no record of a permission may repeat. */
const CHAT = "Quiet harbour";

const tool = (slug: string, ...tags: string[]): AppTool => ({
  slug,
  toolkit: "gmail",
  name: slug,
  description: `Does ${slug}.`,
  tags,
  version: "20261201_00",
  input: { type: "object", properties: {} },
});
const FETCH = tool("GMAIL_FETCH_EMAILS", "readOnlyHint");
const SEND = tool("GMAIL_SEND_EMAIL", "openWorldHint");
const LETTER = { to: "test@example.com", body: "Only simulated." };

type Destination = { chat: string; href?: string };
type Run = {
  id: string;
  outcome: string;
  attempts: number;
  reply?: string;
  requests?: { href: string; id?: string }[];
  destination?: Destination;
};
type Task = {
  id: string;
  title: string;
  state: string;
  held: boolean;
  paused: boolean;
  destination?: Destination;
  runs: Run[];
};
type Asked = {
  id: string;
  slug: string;
  status: string;
  digest: string;
  source?: string;
  task?: { id: string };
  tasks?: string[];
  grantId?: string;
};
type Scopes = {
  tasks: { grants: { state: string; uses: number }[] }[];
  decisions: { task: string; tool: string; outcome: string }[];
};
type Told = { id: number; text: string; isError: boolean };
/** What a stored job or run says about its chat. Missing for the main one. */
type Bound = { conversationId?: number };

const uses = (name: string, args: Parameters<typeof fauxToolCall>[1] = {}) =>
  fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
const calling = ({ slug }: AppTool, args: Record<string, string> = {}) =>
  uses("connection_run", { tool: slug, arguments: args });
const visit = (url: string) => uses("browser_open", { url, why: "The task asks for it." });
const done = (text = "Done.") => fauxAssistantMessage(text);
const failing = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "Test model rejected" });
const page = (name: string) => `https://example.com/${name}`;
const placeOf = (thread: string): Destination => ({ chat: "thread", href: `/#thread/${thread}` });

/** A model step that lasts until the test lets it go or something stops it. */
function hold(text: string) {
  const started = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const step: FauxResponseStep = async (_context, request) => {
    const signal = request?.signal;
    const stopped = Promise.withResolvers<void>();
    if (signal?.aborted) stopped.resolve();
    else signal?.addEventListener("abort", () => stopped.resolve(), { once: true });
    started.resolve();
    await Promise.race([released.promise, stopped.promise]);
    return signal?.aborted ? fauxAssistantMessage("", { stopReason: "aborted" }) : done(text);
  };
  return { step, started: started.promise, release: () => released.resolve() };
}

async function fixture(t: TestContext) {
  let now = START;
  t.mock.method(Date, "now", () => now);
  const home = mkdtempSync(join(tmpdir(), "zorro-schedule-side-"));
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
  /** What reached the owner's computer, and what reached the connected app. */
  const effects: Action[] = [];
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
    search: async () => [FETCH, SEND],
    tool: async (slug) => {
      const found = [FETCH, SEND].find((entry) => entry.slug === slug);
      if (!found) throw new Error(`Tool ${slug} not found`);
      return found;
    },
    execute: async (slug, args) => {
      calls.push({ slug, args });
      return { status: "succeeded", data: { ok: true } };
    },
  };
  const plugins = {
    chat,
    actions: createActionsPlugin({
      available: () => true,
      execute: async (action) => {
        effects.push(action);
        return { status: "succeeded", result: "Simulated action." };
      },
    }),
    connections: createConnectionsPlugin(() => adapter),
    schedule,
  };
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

  const request = async (path: string, body?: object) =>
    app!.fetch(
      new Request(
        `http://localhost${path}`,
        body && {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
      ),
    );
  const must = async <T>(path: string, body?: object): Promise<T> => {
    const response = await request(path, body);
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

  const chatOf = async (thread: string): Promise<Conversation> => {
    if (thread === "main") return zorro().main;
    const found = await zorro().harness.conversation(Number(thread) as ConversationId, zorro().ctx);
    assert.ok(found, `chat ${thread}`);
    return found;
  };
  /** Oldest first. */
  const entries = async (conversation: Conversation) =>
    (await conversation.entries({}, 500, undefined, zorro().ctx)).items.toSorted((a, b) => a.id - b.id);
  /** What the tools told the model in a conversation. */
  const told = async (conversation: Conversation) =>
    (await entries(conversation)).flatMap(({ id, model: messages }): Told[] => {
      const message = messages?.[0];
      if (message?.role !== "toolResult") return [];
      const text = message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
      return [{ id, text, isError: message.isError }];
    });
  /** The tool results that `work` adds to a conversation. */
  const hears = async (conversation: Conversation, work: () => Promise<unknown>) => {
    const before = new Set((await told(conversation)).map(({ id }) => id));
    await work();
    return (await told(conversation)).filter(({ id }) => !before.has(id));
  };
  /** The messages the scheduler wrote to a conversation, for one task or for any. */
  const prompts = async (conversation: Conversation, id?: string) =>
    (await entries(conversation)).filter(({ data }) => {
      const message = data as { source?: string; job?: string } | undefined;
      return message?.source === "schedule" && (id === undefined || message.job === id);
    }).length;
  /** How often a conversation was told what came of an action. */
  const reports = async (conversation: Conversation, { id }: ActionRecord) =>
    (await entries(conversation)).filter(
      ({ data }) => (data as { action?: string } | undefined)?.action === id,
    ).length;

  /** The owner writes in the app, and everything it starts has ended. */
  const send = async (thread: string, steps: FauxResponseStep[], text = "Please take care of this.") => {
    faux.setResponses([...steps, done()]);
    await must("/send", { thread, text });
    await (await chatOf(thread)).waitForIdle(zorro().ctx);
  };

  const tasks = async () => (await must<{ tasks: Task[] }>("/tasks/data")).tasks;
  const task = async (id: string) => {
    const found = (await tasks()).find((entry) => entry.id === id);
    assert.ok(found, `task ${id}`);
    return found;
  };
  const jobs = async () =>
    ((await zorro().harness.snapshot(Schedule, zorro().ctx))?.jobs ?? {}) as Readonly<
      Record<string, Bound & { title: string }>
    >;
  const idOf = async (title: string) => {
    const found = (await tasks()).filter((entry) => entry.title === title);
    assert.equal(found.length, 1, title);
    return found[0]!.id;
  };
  const adding = (title: string, extra: Record<string, string> = {}) =>
    uses("schedule_add", { title, task: `Do ${title}`, cron: YEARLY, ...extra });
  const ended = ({ runs }: Task) => runs.filter(({ outcome }) => !["running", "retrying"].includes(outcome));

  const actions = async () => (await must<{ actions: ActionRecord[] }>("/actions")).actions;
  /** The one proposal to open this page. */
  const action = async (url: string) => {
    const found = (await actions()).filter(({ args }) => Object.values(args).includes(url));
    assert.equal(found.length, 1, url);
    return found[0]!;
  };
  const succeeds = async (url: string) => {
    await until(async () => (await action(url)).status === "succeeded", `${url} to be opened`);
    return action(url);
  };
  const requests = async () => (await must<{ requests: Asked[] }>("/connections/state")).requests;

  return {
    action,
    actions,
    adding,
    calls,
    chatOf,
    effects,
    faux,
    hears,
    idOf,
    jobs,
    must,
    prompts,
    reports,
    request,
    requests,
    send,
    settled,
    succeeds,
    task,
    until,
    zorro,
    create: async (title = CHAT) => (await must<{ id: string }>("/threads", { title })).id,
    remove: (thread: string) => must("/threads/update", { id: thread, deleted: true }),
    /** The owner asks for a repeating task in this chat, and the model sets it with its tool. */
    async add(thread: string, title: string) {
      await send(thread, [adding(title)], "Set a task.");
      return idOf(title);
    },
    /** Presses Run now, scripts the run, and gives its record once it has ended. */
    async run(id: string, ...steps: FauxResponseStep[]) {
      const before = ended(await task(id)).length;
      faux.setResponses([...steps, done()]);
      await must("/tasks/run", { id });
      await until(async () => ended(await task(id)).length > before, "the run to end");
      await settled();
      return (await task(id)).runs[0]!;
    },
    /** Approves, and scripts the run that hears about it. */
    async approve(url: string, steps: FauxResponseStep[] = [], extra: object = {}) {
      const { id, origin } = await action(url);
      faux.setResponses([...steps, done()]);
      await must("/actions/decide", { id, decision: "approve", ...extra });
      const ran = await succeeds(url);
      const asked = await zorro().harness.conversation(origin!.conversation as ConversationId, zorro().ctx);
      await asked?.waitForIdle(zorro().ctx);
      await settled();
      return ran;
    },
    decide: ({ id, digest }: Asked, decision: string) =>
      must("/connections/decide", { id, digest, decision }),
    rule: (attended: Mode, unattended: Mode) =>
      must("/actions/rule", { kind: "browser_open", connector: "local", attended, unattended }),
    /** Restarts Zorro at a later time, as timers follow the real clock and not the mocked one. */
    async reopenAfter(milliseconds: number) {
      await app!.close();
      now += milliseconds;
      await open();
    },
  };
}

const allowed = /^Data from gmail/;
const denied = /do not allow/;
const waits = /waits for the owner's approval/;

test("a task belongs to the side chat it was set in, whatever a request says", options, async (t) => {
  const f = await fixture(t);
  const side = await f.create();
  const bound = await f.add(side, "From the side");
  const plain = await f.add("main", "From main");
  assert.equal((await f.jobs())[bound]!.conversationId, Number(side));
  assert.ok(!("conversationId" in (await f.jobs())[plain]!));

  for (const name of ["conversationId", "thread", "chat"])
    await f.send("main", [f.adding("Forged", { [name]: side })]);
  const input = { title: "From the page", task: "Do it", cron: YEARLY, requestId: "request-1" };
  await f.must("/tasks/create", { ...input, conversationId: Number(side), thread: side });
  const made = await f.idOf("From the page");
  const others = Object.entries(await f.jobs()).filter(([id]) => id !== bound);
  assert.ok(others.length >= 2);
  for (const [, job] of others) assert.equal(job.conversationId, undefined, job.title);

  assert.deepEqual((await f.task(bound)).destination, placeOf(side));
  for (const id of [plain, made])
    assert.ok([undefined, "main"].includes((await f.task(id)).destination?.chat), id);
});

test("Run now goes to the task's chat, also an archived one, and is recorded there", options, async (t) => {
  const f = await fixture(t);
  const side = await f.create();
  const [conversation, main] = [await f.chatOf(side), await f.chatOf("main")];
  const id = await f.add(side, "Tide report");
  const other = await f.add("main", "Main report");

  for (const count of [1, 2]) {
    const run = await f.run(id);
    assert.deepEqual([run.outcome, run.reply, run.attempts], ["done", "Done.", 1]);
    assert.deepEqual(run.destination, placeOf(side));
    assert.deepEqual([await f.prompts(conversation, id), await f.prompts(main)], [count, 0]);
    await f.must("/threads/update", { id: side, archived: true });
  }
  assert.deepEqual((await f.task(id)).destination, placeOf(side));

  await f.run(other);
  assert.deepEqual([await f.prompts(conversation, other), await f.prompts(main, other)], [0, 1]);

  const { harness, ctx } = f.zorro();
  const runs = ((await harness.snapshot(History, ctx))?.runs ?? []) as readonly (Bound & { jobId: string })[];
  assert.deepEqual(
    runs.map(({ jobId, conversationId }) => [jobId, conversationId]),
    [
      [id, Number(side)],
      [id, Number(side)],
      [other, undefined],
    ],
  );
  const { items } = await f.must<{ items: (Destination & { id: string; detail: string })[] }>(
    "/tasks/activity",
  );
  const listed = items.filter((item) => item.id.startsWith("run:"));
  assert.equal(listed.length, 3);
  for (const item of listed)
    assert.equal(item.chat, item.detail === "Main report" ? "main" : "thread", item.detail);
});

test("nothing scheduled is written to the chat of a channel or to private work", options, async (t) => {
  const f = await fixture(t);
  const { ctx, main, message, services } = f.zorro();
  const channel = await services.channelChat!("telegram", JSON.stringify(["account", "owner"]));
  const { model } = await main.agent(ctx);
  const work = await f.zorro().conversation("work", { model });
  for (const [conversation, title] of [
    [channel, "From a channel"],
    [work, "From private work"],
  ] as const) {
    f.faux.setResponses([f.adding(title), done()]);
    const submission = await conversation.submit(message("Set a task.", "owner"), ctx);
    assert.equal((await submission.wait(ctx)).status, "done");
    const id = await f.idOf(title);
    assert.equal((await f.jobs())[id]!.conversationId, undefined);
    assert.equal((await f.run(id)).outcome, "done");
    assert.deepEqual([await f.prompts(conversation), await f.prompts(main, id)], [0, 1]);
  }

  // Not even a stored binding gets a task in there.
  const id = await f.add("main", "Misplaced");
  await f.zorro().harness.commit(async (tx) => {
    Object.assign((await tx.doc(Schedule)).jobs[id]!, { conversationId: channel.id });
  }, ctx);
  f.faux.setResponses([done()]);
  await f.request("/tasks/run", { id });
  await f.settled();
  assert.equal(await f.prompts(channel), 0);
});

test("a connected app sees background work, and the owner's own request beside it", options, async (t) => {
  const f = await fixture(t);
  const side = await f.create();
  const conversation = await f.chatOf(side);
  const id = await f.add(side, "Mail check");
  const run = (...steps: FauxResponseStep[]) => f.hears(conversation, () => f.run(id, ...steps));

  assert.match((await run(calling(FETCH)))[0]!.text, allowed);
  await f.must("/connections/policy", { toolkit: "gmail", background: "deny" });
  assert.match((await run(calling(FETCH)))[0]!.text, denied);
  assert.equal(f.calls.length, 1);
  const [mine] = await f.hears(conversation, () => f.send(side, [calling(FETCH)]));
  assert.match(mine!.text, allowed);
  assert.equal(f.calls.length, 2);

  await f.must("/connections/policy", { toolkit: "gmail", background: "allow" });
  const [asked] = await run(calling(SEND, LETTER));
  assert.match(asked!.text, waits);
  assert.equal(f.calls.length, 2);
  const [request] = await f.requests();
  assert.deepEqual(
    [request!.status, request!.source, request!.task?.id, request!.tasks],
    ["pending", "schedule", id, [id]],
  );
  const [last] = (await f.task(id)).runs;
  assert.equal(last!.outcome, "submitted");
  assert.deepEqual(last!.requests, [{ href: "/connections", id: request!.id }]);

  const scopes = await f.must<Scopes>(`/connections/scopes?task=${id}`);
  assert.deepEqual(
    scopes.decisions.map((entry) => [entry.task, entry.tool, entry.outcome]),
    [
      [id, SEND.slug, "asked"],
      [id, FETCH.slug, "refused"],
      [id, FETCH.slug, "allowed"],
    ],
  );
  assert.ok(!JSON.stringify([scopes, await f.requests()]).includes(CHAT));
});

test("a permission for one exact request stays with the task of one chat", options, async (t) => {
  const f = await fixture(t);
  const [side, elsewhere] = [await f.create(), await f.create("Elsewhere")];
  const id = await f.add(side, "Letter");
  const others = [
    [elsewhere, await f.add(elsewhere, "Other letter")],
    ["main", await f.add("main", "Main letter")],
    [side, await f.add(side, "Second letter")],
  ] as const;
  const letter = () => calling(SEND, LETTER);

  await f.run(id, letter());
  const [first] = await f.requests();
  const terms = { request: first!.id, digest: first!.digest, days: 30, uses: 5 };
  await f.must("/connections/scopes/grant", terms);
  await f.decide(first!, "deny");
  assert.equal(f.calls.length, 0);

  // Two calls in one run are one request.
  await f.run(id, letter(), letter());
  const [made] = await f.requests();
  assert.ok(made!.grantId);
  assert.equal(made!.task?.id, id);
  await f.until(async () => (await f.requests())[0]!.status === "succeeded", "the letter to be sent");
  assert.deepEqual(f.calls, [{ slug: SEND.slug, args: LETTER }]);

  for (const [thread, other] of others) {
    const [answer] = await f.hears(await f.chatOf(thread), () => f.run(other, letter()));
    assert.match(answer!.text, waits, other);
    const [request] = await f.requests();
    assert.deepEqual([request!.task?.id, request!.grantId], [other, undefined]);
    await f.decide(request!, "deny");
  }
  const [mine] = await f.hears(await f.chatOf(side), () => f.send(side, [letter()]));
  assert.match(mine!.text, waits);
  assert.equal(f.calls.length, 1);
  const scopes = await f.must<Scopes>(`/connections/scopes?task=${id}`);
  assert.deepEqual(
    scopes.tasks[0]!.grants.map(({ state, uses: used }) => [state, used]),
    [["active", 1]],
  );
  assert.ok(!JSON.stringify(scopes).includes(CHAT));
});

test("the same request waiting for another chat does not block a permission", options, async (t) => {
  const f = await fixture(t);
  const [side, elsewhere] = [await f.create(), await f.create("Elsewhere")];
  const id = await f.add(side, "Letter");
  const other = await f.add(elsewhere, "Other letter");
  await f.run(id, calling(SEND, LETTER));
  const [first] = await f.requests();
  const terms = { request: first!.id, digest: first!.digest, days: 30, uses: 5 };
  await f.must("/connections/scopes/grant", terms);
  await f.decide(first!, "deny");
  await f.run(other, calling(SEND, LETTER));
  const [waiting] = await f.requests();
  assert.deepEqual([waiting!.status, waiting!.task?.id], ["pending", other]);

  const run = await f.run(id, calling(SEND, LETTER));
  const own = (await f.requests()).find(({ grantId }) => grantId !== undefined);
  assert.ok(own, "the task made a request of its own under its permission");
  assert.equal(own.task?.id, id);
  assert.deepEqual(run.requests, [{ href: "/connections", id: own.id }]);
  await f.until(() => f.calls.length === 1, "the letter to be sent");
  const after = (await f.requests()).find((entry) => entry.id === waiting!.id);
  assert.equal(after?.status, "pending", "what waits for the other chat still waits");
});

test("an approved action stays with its task and chat, and is reported there once", options, async (t) => {
  const f = await fixture(t);
  const [side, elsewhere] = [await f.create(), await f.create("Elsewhere")];
  const [here, there, main] = [await f.chatOf(side), await f.chatOf(elsewhere), await f.chatOf("main")];
  const id = await f.add(side, "Lookout");
  const other = await f.add(elsewhere, "Other lookout");
  const plain = await f.add("main", "Main lookout");

  // What the owner allows for their own requests does not cover a task in the same chat.
  await f.send(side, [visit(page("owner"))]);
  await f.approve(page("owner"), [], { standing: true, days: 30 });
  const run = await f.run(id, visit(page("first")));
  const first = await f.action(page("first"));
  assert.equal(first.status, "pending");
  assert.deepEqual(
    [first.origin?.attended, first.origin?.source, first.origin?.conversation],
    [false, "schedule", Number(side)],
  );
  assert.equal(run.outcome, "submitted");
  assert.deepEqual(run.requests, [{ href: "/desk#actions", id: first.id }]);

  // A permission for the task covers what follows the report, which is still the task's work.
  await f.approve(page("first"), [visit(page("next"))], { task: true });
  const next = await f.succeeds(page("next"));
  assert.equal(next.approvedBy, "task");
  assert.deepEqual(
    [next.origin?.attended, next.origin?.task, next.origin?.conversation],
    [false, first.origin?.task, Number(side)],
  );
  const told = async (record: ActionRecord) => [
    await f.reports(here, record),
    await f.reports(there, record),
    await f.reports(main, record),
  ];
  assert.deepEqual(await told(first), [1, 0, 0]);

  // It covers no other task, and not the next run of this one.
  for (const [asker, name] of [
    [other, "other"],
    [plain, "main"],
    [id, "later"],
  ] as const) {
    await f.run(asker, visit(page(name)));
    assert.equal((await f.action(page(name))).status, "pending", name);
  }
  assert.equal(f.effects.length, 3);
  assert.deepEqual(await told(await f.approve(page("other"))), [0, 1, 0]);
  assert.deepEqual(await told(await f.approve(page("main"))), [0, 0, 1]);

  await f.reopenAfter(1_000);
  await f.settled();
  assert.equal(await f.reports(await f.chatOf(side), first), 1);
  assert.equal(f.effects.length, 5);
  const { permissions } = await f.must<{ permissions: Permission[] }>("/actions");
  assert.deepEqual(
    permissions.map((permission) => [permission.task, permission.unattended]).toSorted(),
    [
      [first.origin?.task, true],
      [undefined, false],
    ].toSorted(),
  );
  assert.ok(!JSON.stringify([permissions, await f.actions()]).includes(CHAT));
});

test("the outcome of a task's action does not move to main when its chat is gone", options, async (t) => {
  const f = await fixture(t);
  const [side, elsewhere] = [await f.create(), await f.create("Elsewhere")];
  const id = await f.add(side, "Lookout");
  const other = await f.add(elsewhere, "Other lookout");
  await f.run(id, visit(page("before")));
  await f.run(other, visit(page("during")));
  const main = await f.chatOf("main");

  await f.remove(side);
  assert.equal(await f.reports(main, await f.approve(page("before"))), 0);

  // Deleted after the chat was found, and before the outcome is stored.
  const { harness } = f.zorro();
  const find = harness.conversation.bind(harness);
  let deleted = false;
  t.mock.method(harness, "conversation", async (...args: Parameters<typeof find>) => {
    const found = await find(...args);
    if (!deleted && args[0] === Number(elsewhere)) {
      deleted = true;
      await f.remove(elsewhere);
    }
    return found;
  });
  const during = await f.action(page("during"));
  f.faux.setResponses([done()]);
  await f.must("/actions/decide", { id: during.id, decision: "approve" });
  await f.succeeds(page("during"));
  await main.waitForIdle(f.zorro().ctx);
  assert.equal(deleted, true);
  assert.equal(await f.reports(main, during), 0);
  assert.equal(f.faux.getPendingResponseCount(), 1, "no chat went on");
  assert.equal(f.effects.length, 2);
});

test("Stop ends the run in the chat of the task, and leaves main alone", options, async (t) => {
  const f = await fixture(t);
  const side = await f.create();
  const id = await f.add(side, "Long report");
  const [report, answer] = [hold("The report."), hold("The answer.")];
  f.faux.setResponses([report.step]);
  await f.must("/tasks/run", { id });
  await report.started;
  f.faux.setResponses([answer.step]);
  await f.must("/send", { thread: "main", text: "A long question" });
  await answer.started;

  assert.equal((await f.task(id)).state, "running");
  await f.must("/tasks/stop", { id });
  await f.until(async () => (await f.task(id)).runs[0]?.outcome === "stopped", "the run to stop");
  assert.equal((await f.request("/tasks/stop", { id })).status, 409);
  const { threads } = await f.must<{ threads: { id: string; busy: boolean }[] }>("/threads");
  assert.equal(threads.find((entry) => entry.id === "main")?.busy, true);
  answer.release();
  await (await f.chatOf("main")).waitForIdle(f.zorro().ctx);
  const { messages } = await f.must<{ messages: { text: string }[] }>("/history?thread=main");
  assert.equal(messages.at(-1)?.text, "The answer.");

  // A restart does not bring back what was stopped.
  f.faux.setResponses([done("This must not run.")]);
  await f.reopenAfter(60_000);
  await f.settled();
  assert.equal(f.faux.getPendingResponseCount(), 1);
  const { runs } = await f.task(id);
  assert.deepEqual(
    runs.map(({ outcome, reply, destination }) => [outcome, reply, destination]),
    [["stopped", undefined, placeOf(side)]],
  );
  // The restart closed the earlier session, and every conversation of it.
  const [conversation, main] = [await f.chatOf(side), await f.chatOf("main")];
  assert.deepEqual([await f.prompts(conversation, id), await f.prompts(main)], [1, 0]);
});

test("Stop neither loses nor repeats the report of an action that ran", options, async (t) => {
  const f = await fixture(t);
  const side = await f.create();
  const id = await f.add(side, "Lookout");
  await f.run(id, visit(page("once")));
  const report = hold("The report.");
  f.faux.setResponses([report.step]);
  await f.must("/tasks/run", { id });
  await report.started;
  const { id: actionId } = await f.action(page("once"));
  await f.must("/actions/decide", { id: actionId, decision: "approve" });
  const ran = await f.succeeds(page("once"));
  assert.equal(await f.reports(await f.chatOf(side), ran), 0, "it waits for the run to end");

  f.faux.setResponses([done(), done(), done()]);
  await f.must("/tasks/stop", { id });
  await f.until(async () => (await f.task(id)).runs[0]?.outcome === "stopped", "the run to stop");
  await f.settled();
  await f.send(side, [done(), done()], "Go on.");
  await f.reopenAfter(1_000);
  await f.settled();

  const [conversation, main] = [await f.chatOf(side), await f.chatOf("main")];
  assert.deepEqual([await f.reports(conversation, ran), await f.reports(main, ran)], [1, 0]);
  assert.equal(await f.prompts(conversation, id), 2);
  assert.equal(f.effects.length, 1);
  // The report came after the stop, so it is no part of the stopped run.
  const [stopped, before] = (await f.task(id)).runs;
  assert.deepEqual([stopped!.outcome, stopped!.reply], ["stopped", undefined]);
  assert.equal(before!.outcome, "submitted");
});

test("a retry goes on in the same chat and does nothing twice", options, async (t) => {
  const f = await fixture(t);
  const side = await f.create();
  const id = await f.add(side, "Lookout");
  await f.rule("allow", "allow");
  f.faux.setResponses([visit(page("retry")), failing()]);
  await f.must("/tasks/run", { id });
  await f.until(async () => (await f.task(id)).state === "retrying", "a retry");
  await f.succeeds(page("retry"));

  f.faux.setResponses([done("All seen.")]);
  await f.reopenAfter(5_000);
  await f.until(async () => (await f.task(id)).runs[0]?.outcome === "submitted", "the retry to end");
  const { runs } = await f.task(id);
  assert.deepEqual(
    runs.map(({ attempts, reply, destination }) => [attempts, reply, destination]),
    [[2, "All seen.", placeOf(side)]],
  );
  const [conversation, main] = [await f.chatOf(side), await f.chatOf("main")];
  assert.deepEqual([await f.prompts(conversation, id), await f.prompts(main)], [1, 0]);
  assert.equal(f.effects.length, 1);
});

test("a task whose chat was deleted waits in sight, and does nothing in main", options, async (t) => {
  const f = await fixture(t);
  const side = await f.create();
  const begun = await f.add(side, "Begun");
  const fresh = await f.add(side, "Fresh");
  await f.rule("allow", "allow");
  f.faux.setResponses([visit(page("begun")), failing()]);
  await f.must("/tasks/run", { id: begun });
  await f.until(async () => (await f.task(begun)).state === "retrying", "a retry");
  await f.succeeds(page("begun"));
  await f.remove(side);

  const waiting = async (id: string) => {
    const { held, paused } = await f.task(id);
    return held || paused;
  };
  f.faux.setResponses([done("This must not run.")]);
  await f.reopenAfter(5_000);
  await f.until(() => waiting(begun), "the begun task to be held");
  // Asking for it by hand is refused, or ends the same way.
  for (const id of [fresh, begun]) {
    const { status } = await f.request("/tasks/run", { id });
    assert.ok(status === 200 || (status >= 400 && status < 500), String(status));
    if (status === 200) await f.until(() => waiting(id), `task ${id} to be held`);
  }
  await f.settled();

  for (const id of [begun, fresh]) assert.deepEqual((await f.task(id)).destination, { chat: "unavailable" });
  assert.deepEqual((await f.task(begun)).runs.at(-1)!.destination, { chat: "unavailable" });
  assert.equal(await f.prompts(await f.chatOf("main")), 0);
  assert.equal(f.faux.getPendingResponseCount(), 1);
  assert.equal(f.effects.length, 1);
});

test("a task in a side chat cannot look into the owner's other chats", options, async (t) => {
  const f = await fixture(t);
  const side = await f.create();
  const conversation = await f.chatOf(side);
  await f.send("main", [], "The walnut shelf goes left");
  const id = await f.add(side, "Walnut report");
  const search = () => uses("chat_search", { query: "walnut" });
  const lookups = [search(), uses("chat_list"), uses("chat_read", { chat: "main" })];
  const refused = await f.hears(conversation, () => f.run(id, ...lookups));
  assert.equal(refused.length, lookups.length);
  for (const { text, isError } of refused) {
    assert.equal(isError, true, text);
    assert.match(text, /only be looked up while you answer Owner/);
    assert.doesNotMatch(text, /shelf/);
  }
  assert.equal(await f.prompts(conversation, id), 1);

  const [found] = await f.hears(conversation, () => f.send(side, [search()]));
  assert.equal(found!.isError, false, found!.text);
  assert.match(found!.text, /The walnut shelf goes left/);
});

test("a refused look into other chats is no change, so the task is tried again", options, async (t) => {
  const f = await fixture(t);
  const side = await f.create();
  const id = await f.add(side, "Walnut report");
  f.faux.setResponses([uses("chat_search", { query: "walnut" }), failing()]);
  await f.must("/tasks/run", { id });
  const outcome = async () => (await f.task(id)).runs[0]?.outcome;
  await f.until(async () => ![undefined, "running"].includes(await outcome()), "the attempt to end");
  assert.equal(await outcome(), "retrying");
  assert.equal((await f.task(id)).held, false);
});
