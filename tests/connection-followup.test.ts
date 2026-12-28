/** What a chat hears once the owner approved a request to an app. Every app and model here is simulated. */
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
import {
  type Conversation,
  type ConversationId,
  defineTask,
  type ToolExecutionApi,
} from "@earendil-works/pi-durable";
import chat from "../plugins/chat/index.ts";
import type { AppTool, ConnectionsAdapter, Outcome } from "../plugins/connections/composio.ts";
import type { RequestOrigin } from "../plugins/connections/followup.ts";
import { createConnectionsPlugin } from "../plugins/connections/index.ts";
import { Requests } from "../plugins/connections/requests.ts";
import schedule from "../plugins/schedule/index.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin, PluginParts } from "../src/plugin.ts";

const KEY = "fixture-composio-key";
process.env.COMPOSIO_API_KEY = KEY;
const PRIVATE = "walrus-only-in-the-app";
const options = { timeout: 30_000 };

const tool = (slug: string, ...tags: string[]): AppTool => ({
  slug,
  toolkit: "gmail",
  name: slug,
  description: `Does ${slug}.`,
  tags,
  version: "20261201_00",
  input: { type: "object", properties: { to: { type: "string" }, body: { type: "string" } } },
});
const FETCH = tool("GMAIL_FETCH_EMAILS", "readOnlyHint");
const SEND = tool("GMAIL_SEND_EMAIL", "openWorldHint");
const LETTER = { to: "test@example.com", body: "Only simulated." };

type App = Awaited<ReturnType<typeof openZorro>>;
type Asked = {
  id: string;
  status: string;
  digest: string;
  payload: string;
  source?: string;
  tasks?: string[];
  task?: { id: string };
  grantId?: string;
  origin?: RequestOrigin;
};

const uses = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
  fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
const calling = ({ slug }: AppTool, args: Record<string, string> = {}) =>
  uses("connection_run", { tool: slug, arguments: args });
const done = () => fauxAssistantMessage("Done.");

const placeholder = defineTask({
  name: "test.followup-call",
  version: 1,
  initial: () => ({ phase: "start" as const }),
  phases: { start: async () => {} },
  abort: async () => {},
});

async function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "zorro-followup-"));
  const world = {
    sent: [] as object[],
    execute: async (_signal?: AbortSignal): Promise<Outcome> => ({
      status: "succeeded",
      data: { answer: PRIVATE },
    }),
  };
  const adapter: ConnectionsAdapter = {
    connections: async (toolkits) =>
      toolkits.map((toolkit) => ({
        toolkit,
        name: toolkit,
        connected: true,
        account: "ca_first",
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
    execute: async (slug, args, _account, signal) => {
      if (slug === SEND.slug) world.sent.push(args);
      return world.execute(signal);
    },
  };
  const create = createConnectionsPlugin(() => adapter);
  let parts: PluginParts = {};
  const connections: Plugin = async (...args) => {
    parts = await create(...args);
    return parts;
  };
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
  let app: App | undefined;
  t.after(async () => {
    await app?.close();
    rmSync(home, { recursive: true, force: true });
  });
  const open = async () => {
    const plugins = { chat, connections, schedule };
    app = await openZorro({ home, config, models, persona: "test", plugins });
  };
  await open();
  const zorro = () => app!.zorro;

  const must = async <T>(path: string, body?: object): Promise<T> => {
    const init = body && {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    };
    const response = await app!.fetch(new Request(`http://localhost${path}`, init));
    const text = await response.text();
    assert.equal(response.status, 200, `${path}: ${text}`);
    return JSON.parse(text);
  };
  const until = async (check: () => boolean | Promise<boolean>, what: string) => {
    for (let attempt = 0; attempt < 500; attempt++) {
      if (await check()) return;
      await delay(10);
    }
    assert.fail(`Timed out waiting for ${what}`);
  };
  /** The model has said all that was scripted, and every run has ended. */
  const quiet = () =>
    until(() => faux.getPendingResponseCount() === 0 && !zorro().harness.wake().active, "the runs to end");
  /** Newest first. */
  const requests = async () => (await must<{ requests: Asked[] }>("/connections/state")).requests;
  const latest = async () => {
    const [request] = await requests();
    assert.ok(request, "Expected a request");
    return request;
  };
  const reaches = (id: string, status: string) =>
    until(async () => (await requests()).find((entry) => entry.id === id)?.status === status, status);
  const decide = ({ id, digest }: Asked, decision: string) =>
    must("/connections/decide", { id, digest, decision });
  const chatOf = async (id: string): Promise<Conversation> => {
    if (id === "main") return zorro().main;
    const found = await zorro().harness.conversation(Number(id) as ConversationId, zorro().ctx);
    assert.ok(found);
    return found;
  };
  const entries = async (conversation: Conversation) =>
    (await conversation.entries({ order: "ascending" }, 500, undefined, zorro().ctx)).items;
  /** A message as anything in the process could store it, answered with these steps. */
  const submit = async (
    conversation: Conversation,
    steps: FauxResponseStep[],
    { source = "owner", requestId }: { source?: string; requestId?: string } = {},
  ) => {
    faux.setResponses([...steps, done()]);
    const { ctx, message } = zorro();
    const draft = { ...message("Please take care of this.", source), ...(requestId ? { requestId } : {}) };
    assert.equal((await (await conversation.submit(draft, ctx)).wait(ctx)).status, "done");
    await quiet();
  };
  return {
    chatOf,
    decide,
    entries,
    faux,
    latest,
    must,
    quiet,
    reaches,
    requests,
    submit,
    until,
    world,
    zorro,
    model: { provider: model.provider, modelId: model.id },
    create: async (title: string) => (await must<{ id: string }>("/threads", { title })).id,
    restart: async () => {
      await app!.close();
      await open();
    },
    /** What the owner writes in the app. */
    send: async (thread: string, steps: FauxResponseStep[]) => {
      faux.setResponses([...steps, done()]);
      await must("/send", { thread, text: "Please take care of this." });
      await quiet();
    },
    /** Approves, and scripts the run that hears about it. */
    approve: async (request: Asked, steps: FauxResponseStep[] = [], status = "succeeded") => {
      faux.setResponses([...steps, done()]);
      await decide(request, "approve");
      await reaches(request.id, status);
      await quiet();
    },
    /** How the report of a request is doing in a conversation; undefined when it never came there. */
    delivery: async ({ id: conversation }: Conversation, { id }: Pick<Asked, "id">) => {
      const { harness, ctx } = zorro();
      return (await harness.commit((tx) => tx.submissionByRequest(conversation, `connection:${id}`), ctx))
        ?.status;
    },
    /** The reports of a request that a conversation holds. */
    reports: async (conversation: Conversation, { id }: Pick<Asked, "id">) =>
      (await entries(conversation)).flatMap(({ data }) => {
        const found = data as { request?: string; text: string } | undefined;
        return found?.request === id ? [found] : [];
      }),
    /** What the tools told the model, oldest first. */
    results: async (conversation: Conversation) =>
      (await entries(conversation)).flatMap(({ model: context }) => {
        const message = context?.[0];
        if (message?.role !== "toolResult") return [];
        return [message.content.map((part) => (part.type === "text" ? part.text : "")).join("")];
      }),
    /** Calls the tool as the host does, outside any run. */
    direct: async (args: object, where: Conversation = zorro().main) => {
      const { ctx } = zorro();
      const found = parts.extension?.tools?.find(({ name }) => name === "connection_run");
      assert.ok(found);
      const taskId = await where.commit(
        (tx) => tx.createTask(placeholder, null, { ownership: { kind: "conversation" } }),
        ctx,
      );
      const api = { taskId, commit: where.commit.bind(where) } as ToolExecutionApi;
      await found.execute({ tool: SEND.slug, arguments: args }, api, ctx);
    },
    /** A yearly task, so that only the test starts it. */
    addTask: async (title: string) => {
      const input = { title, task: `Do ${title}`, cron: "0 8 1 6 *" };
      await submit(zorro().main, [uses("schedule_add", input)]);
      const { tasks } = await must<{ tasks: { id: string; title: string }[] }>("/tasks/data");
      const task = tasks.find((entry) => entry.title === title);
      assert.ok(task);
      return task.id;
    },
    runTask: async (id: string, ...steps: FauxResponseStep[]) => {
      faux.setResponses([...steps, done()]);
      await must("/tasks/run", { id });
      await quiet();
    },
    rule: async (task: string, mode: string, days?: number) => {
      const { tasks } = await must<{ tasks: { version: string }[] }>(`/connections/scopes?task=${task}`);
      const { version } = tasks[0]!;
      await must("/connections/scopes", { task, version, toolkit: "gmail", what: "reads", mode, days });
    },
  };
}

test("the chat that asked hears once, with the id and the status only", options, async (t) => {
  const f = await fixture(t);
  const thread = await f.create("Side");
  const side = await f.chatOf(thread);
  await f.send(thread, [calling(SEND, LETTER)]);
  const asked = await f.latest();
  assert.deepEqual(asked.origin, { conversation: side.id, attended: true });
  assert.equal(await f.delivery(side, asked), undefined, "nothing is told before the owner decides");

  const before = f.faux.state.callCount;
  await f.approve(asked);
  assert.equal(f.faux.state.callCount, before + 1);
  const [report, ...more] = await f.reports(side, asked);
  assert.ok(report);
  assert.deepEqual(more, []);
  assert.match(report.text, new RegExp(`Request ${asked.id} status: succeeded\\.`));
  assert.doesNotMatch(JSON.stringify(report), new RegExp(`${PRIVATE}|${KEY}|ca_first|GMAIL|test@example`));
  assert.deepEqual(await f.reports(f.zorro().main, asked), []);

  await f.restart();
  await f.quiet();
  assert.equal((await f.reports(await f.chatOf(thread), asked)).length, 1);
  assert.equal(await f.delivery(f.zorro().main, asked), undefined);
  assert.equal(f.faux.state.callCount, before + 1);
  assert.deepEqual(f.world.sent, [LETTER]);
});

test("failed and uncertain requests are told as such, without the reason", options, async (t) => {
  const f = await fixture(t);
  const { main } = f.zorro();
  for (const status of ["failed", "uncertain"] as const) {
    f.world.execute = async () => ({ status, error: PRIVATE });
    await f.send("main", [calling(SEND, { ...LETTER, body: status })]);
    const asked = await f.latest();
    await f.approve(asked, [], status);
    const reports = await f.reports(main, asked);
    assert.equal(reports.length, 1);
    assert.match(reports[0]!.text, new RegExp(`status: ${status}\\.`));
    assert.doesNotMatch(reports[0]!.text, new RegExp(PRIVATE));
  }
});

test("a repeat by the model after the report asks again and sends nothing", options, async (t) => {
  const f = await fixture(t);
  await f.send("main", [calling(SEND, LETTER)]);
  const asked = await f.latest();
  await f.approve(asked, [calling(SEND, LETTER)]);
  const again = await f.latest();
  assert.notEqual(again.id, asked.id);
  assert.equal(again.status, "pending");
  assert.deepEqual(f.world.sent, [LETTER]);
});

test("what was asked for in a channel is told in the main chat, never in the channel", options, async (t) => {
  const f = await fixture(t);
  const binding = JSON.stringify(["account-walrus", "owner-heron"]);
  const { id } = await f.zorro().services.channelChat!("telegram", binding);
  await f.submit(await f.chatOf(String(id)), [calling(SEND, LETTER)], { requestId: "telegram:1" });
  const asked = await f.latest();
  assert.equal(asked.origin?.conversation, id);
  const written = (await f.entries(await f.chatOf(String(id)))).map((entry) => entry.id);

  // The owner decides later, in the app, and Zorro was restarted in between.
  await f.restart();
  await f.approve(asked);
  const channel = await f.chatOf(String(id));
  assert.equal(await f.delivery(channel, asked), undefined);
  assert.equal(await f.delivery(f.zorro().main, asked), "done");
  assert.deepEqual(
    (await f.entries(channel)).map((entry) => entry.id),
    written,
  );
});

test("main takes over for a deleted chat, and a job's request is told to nobody", options, async (t) => {
  const f = await fixture(t);
  const { main } = f.zorro();
  const thread = await f.create("Side");
  await f.send(thread, [calling(SEND, LETTER)]);
  const orphan = await f.latest();
  await f.must("/threads/update", { id: thread, deleted: true });
  await f.approve(orphan);
  assert.equal(await f.delivery(await f.chatOf(thread), orphan), undefined);
  assert.equal(await f.delivery(main, orphan), "done");

  const job = await f.zorro().conversation("job", { model: f.model });
  await f.submit(job, [calling(SEND, { ...LETTER, body: "From a job" })]);
  const unheard = await f.latest();
  assert.equal(unheard.origin?.attended, false);
  await f.decide(unheard, "approve");
  await f.reaches(unheard.id, "succeeded");
  // A report would have been stored together with the outcome.
  for (const conversation of [job, main]) assert.equal(await f.delivery(conversation, unheard), undefined);
});

test("only the owner's approval of a request of the model is told", options, async (t) => {
  const f = await fixture(t);
  const { main, services } = f.zorro();
  const untold = async (request: Asked) => {
    await f.quiet();
    assert.equal(await f.delivery(main, request), undefined);
  };

  await f.direct(LETTER);
  const manual = await f.latest();
  assert.deepEqual(manual.origin, { conversation: main.id, attended: true, direct: true });
  await f.decide(manual, "approve");
  await f.reaches(manual.id, "succeeded");
  await untold(manual);

  const args = { ...LETTER, body: "From the inbox" };
  const made = await services.ownerRequests!.submit({
    key: "draft-1",
    toolkit: "gmail",
    slug: SEND.slug,
    args,
    account: "ca_first",
  });
  assert.ok("id" in made, JSON.stringify(made));
  const keyed = await f.latest();
  assert.equal(keyed.id, made.id);
  await f.decide(keyed, "approve");
  await f.reaches(keyed.id, "succeeded");
  await untold(keyed);
  assert.equal(f.faux.state.callCount, 0, "the model heard of neither");

  await f.send("main", [calling(SEND, { ...LETTER, body: "Declined" })]);
  const denied = await f.latest();
  await f.decide(denied, "deny");
  await untold(denied);

  // A standing permission for one exact request lets it run without a decision.
  const task = await f.addTask("Letter");
  await f.runTask(task, calling(SEND, LETTER));
  const first = await f.latest();
  await f.must("/connections/scopes/grant", { request: first.id, digest: first.digest, days: 1, uses: 1 });
  await f.decide(first, "deny");
  await f.runTask(task, calling(SEND, LETTER));
  const granted = await f.latest();
  assert.ok(granted.grantId);
  await f.reaches(granted.id, "succeeded");
  await untold(granted);
});

test("a request cut off by a stop or a crash sets nothing off at the next start", options, async (t) => {
  const f = await fixture(t);
  f.world.execute = async (signal) => {
    await delay(30_000, undefined, { signal });
    return { status: "succeeded", data: {} };
  };
  await f.send("main", [calling(SEND, LETTER)]);
  const asked = await f.latest();
  await f.decide(asked, "approve");
  await f.until(() => f.world.sent.length === 1, "the app to be asked");
  const calls = f.faux.state.callCount;

  await f.restart();
  assert.equal((await f.latest()).status, "uncertain");
  await f.quiet();
  assert.equal(await f.delivery(f.zorro().main, asked), undefined);

  // What a crash leaves behind: marked as running, with nobody to say how it ended.
  await f.zorro().harness.commit(async (tx) => {
    (await tx.doc(Requests)).requests.find(({ id }) => id === asked.id)!.status = "running";
  }, f.zorro().ctx);
  await f.restart();
  assert.equal((await f.latest()).status, "uncertain");
  await f.quiet();
  assert.equal(await f.delivery(f.zorro().main, asked), undefined);
  assert.equal(f.faux.state.callCount, calls);
  assert.equal(f.world.sent.length, 1);
});

test("Stop does not lose a report that waits", options, async (t) => {
  const f = await fixture(t);
  const { main } = f.zorro();
  await f.send("main", [calling(SEND, LETTER)]);
  const asked = await f.latest();
  const started = Promise.withResolvers<void>();
  f.faux.setResponses([
    async (_context, streamOptions) => {
      const signal = streamOptions?.signal;
      started.resolve();
      if (signal && !signal.aborted)
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
      return fauxAssistantMessage("", { stopReason: "aborted" });
    },
  ]);
  await f.must("/send", { thread: "main", text: "A long job" });
  await started.promise;
  await f.decide(asked, "approve");
  await f.reaches(asked.id, "succeeded");
  assert.equal(await f.delivery(main, asked), "queued");
  await f.must("/stop", { thread: "main" });
  assert.equal(await f.delivery(main, asked), "queued");

  f.faux.setResponses([done(), done(), done()]);
  await f.must("/send", { thread: "main", text: "Go on." });
  await f.until(async () => (await f.delivery(main, asked)) === "done", "the report");
  assert.equal((await f.reports(main, asked)).length, 1);
});

test("the report keeps a task's rules when the task and the request are gone", options, async (t) => {
  const f = await fixture(t);
  const { main, harness, ctx } = f.zorro();
  const task = await f.addTask("Briefing");
  await f.rule(task, "deny");
  await f.runTask(task, calling(SEND, LETTER));
  const asked = await f.latest();
  assert.deepEqual(asked.origin, { conversation: main.id, attended: false });
  assert.deepEqual(asked.tasks, [task]);
  await f.must("/tasks/delete", { id: task });

  const dropped: FauxResponseStep = async () => {
    await harness.commit(async (tx) => {
      (await tx.doc(Requests)).requests = [];
    }, ctx);
    return calling(FETCH);
  };
  const next = { ...LETTER, body: "The next step" };
  // Only the report's own run uses these up, so there is no need to look for a request that is gone by then.
  f.faux.setResponses([dropped, calling(SEND, next), done()]);
  await f.decide(asked, "approve");
  await f.quiet();
  const results = await f.results(main);
  assert.match(results.at(-2)!, /do not allow/);
  assert.match(results.at(-1)!, /waits for the owner's approval/);

  // The next request is traced to the same task, but is not an attempt of it that a permission could cover.
  const [following, ...others] = await f.requests();
  assert.deepEqual(others, []);
  assert.deepEqual(following!.tasks, [task]);
  assert.equal(following!.task, undefined);

  // And so on, from one report to the next.
  await f.approve(following!, [calling(FETCH)]);
  assert.match((await f.results(main)).at(-1)!, /do not allow/);
  assert.deepEqual(f.world.sent, [LETTER, next]);
});

test("a report gives no more standing than background work has", options, async (t) => {
  const f = await fixture(t);
  const { main } = f.zorro();
  const last = async () => (await f.results(main)).at(-1)!;

  // What only the current attempt of a task was allowed ends with it.
  await f.must("/connections/policy", { toolkit: "gmail", reads: "ask" });
  const task = await f.addTask("Briefing");
  await f.rule(task, "allow", 30);
  await f.runTask(task, calling(SEND, LETTER), calling(FETCH));
  assert.match(await last(), /^Data from gmail/);
  const [asked] = (await f.requests()).filter(({ status }) => status === "pending");
  await f.approve(asked!, [calling(FETCH)]);
  assert.match(await last(), /waits for the owner's approval/);

  // Nor does it count as a message of the owner's, although one of theirs led to the request.
  await f.must("/connections/policy", { toolkit: "gmail", reads: "allow", background: "deny" });
  await f.send("main", [calling(FETCH), calling(SEND, { ...LETTER, body: "Mine" })]);
  assert.match((await f.results(main)).at(-2)!, /^Data from gmail/);
  const mine = await f.latest();
  assert.equal(mine.origin?.attended, true);
  await f.approve(mine, [calling(FETCH)]);
  assert.match(await last(), /do not allow/);
});

test("the same request in main and two side chats is one for each of them", options, async (t) => {
  const f = await fixture(t);
  const threads = ["main", await f.create("One"), await f.create("Two")];
  const chats = await Promise.all(threads.map(f.chatOf));
  // The second round repeats the first, and finds what each chat asked before.
  for (const thread of [...threads, ...threads]) await f.send(thread, [calling(SEND, LETTER)]);
  const asked = (await f.requests()).reverse();
  assert.deepEqual(
    asked.map(({ origin, status }) => [origin, status]),
    chats.map(({ id }) => [{ conversation: id, attended: true }, "pending"]),
  );
  assert.equal(new Set(asked.map(({ digest }) => digest)).size, 1, "nothing but the chat differs");

  const [, one] = asked;
  await f.approve(one!);
  assert.deepEqual(
    (await f.requests()).reverse().map(({ status }) => status),
    ["pending", "succeeded", "pending"],
  );
  assert.deepEqual(f.world.sent, [LETTER]);
  for (const [index, chat] of chats.entries())
    for (const request of asked)
      assert.equal(await f.delivery(chat, request), index === 1 && request === one ? "done" : undefined);
});

test("the same request of two tasks and the owner is one for each of them", options, async (t) => {
  const f = await fixture(t);
  const { main } = f.zorro();
  const open = await f.addTask("Open");
  const closed = await f.addTask("Closed");
  await f.rule(closed, "deny");
  await f.send("main", [calling(SEND, LETTER)]);
  await f.runTask(open, calling(SEND, LETTER));
  await f.runTask(closed, calling(SEND, LETTER));
  const asked = (await f.requests()).reverse();
  assert.deepEqual(
    asked.map(({ tasks, status }) => [tasks, status]),
    [
      [undefined, "pending"],
      [[open], "pending"],
      [[closed], "pending"],
    ],
  );
  for (const [index, answer] of [/^Data from gmail/, /^Data from gmail/, /do not allow/].entries()) {
    await f.approve(asked[index]!, [calling(FETCH)]);
    assert.match((await f.results(main)).at(-1)!, answer);
    assert.equal(f.world.sent.length, index + 1, "one approval sends one letter");
  }
});

test("in one chat, who asked and what led to it keep requests apart", options, async (t) => {
  const f = await fixture(t);
  const thread = await f.create("Side");
  const side = await f.chatOf(thread);
  for (let round = 0; round < 2; round++) {
    await f.send(thread, [calling(SEND, LETTER)]);
    // Says that it is the owner's, but did not come from the signed-in app.
    await f.submit(side, [calling(SEND, LETTER)]);
    await f.submit(side, [calling(SEND, LETTER)], { source: "notes" });
  }
  const asked = (await f.requests()).reverse();
  assert.deepEqual(
    asked.map(({ source, origin }) => [source, origin?.conversation, origin?.attended]),
    [
      ["owner", side.id, true],
      ["owner", side.id, false],
      ["notes", side.id, false],
    ],
  );
  await f.approve(asked[1]!);
  assert.deepEqual(
    (await f.requests()).reverse().map(({ status }) => status),
    ["pending", "succeeded", "pending"],
  );
  assert.equal(await f.delivery(side, asked[1]!), "done");
  for (const other of [asked[0]!, asked[2]!]) assert.equal(await f.delivery(side, other), undefined);
});

test("calls by the host are shared in one chat only, an unknown origin nowhere", options, async (t) => {
  const f = await fixture(t);
  const { main, harness, ctx } = f.zorro();
  const thread = await f.create("Side");
  const side = await f.chatOf(thread);
  const count = async () => (await f.requests()).length;
  await f.direct(LETTER);
  await f.direct(LETTER);
  assert.equal(await count(), 1);
  await f.direct(LETTER, side);
  await f.direct(LETTER, side);
  assert.equal(await count(), 2);
  await f.send("main", [calling(SEND, LETTER)]);
  assert.equal(await count(), 3, "a run of the model does not share the host's request");

  // As an earlier version stored them.
  await harness.commit(async (tx) => {
    for (const request of (await tx.doc(Requests)).requests) delete request.origin;
  }, ctx);
  const old = await f.latest();
  assert.equal(old.source, "owner");
  await f.send(thread, [calling(SEND, LETTER)]);
  await f.send("main", [calling(SEND, LETTER)]);
  await f.direct(LETTER);
  assert.equal(await count(), 6);

  await f.decide(old, "approve");
  await f.reaches(old.id, "succeeded");
  await f.quiet();
  for (const chat of [main, side]) assert.equal(await f.delivery(chat, old), undefined);
});

/** Steps in once, when the chat that asked is looked up after its request has run. */
function atLookup(t: TestContext, { harness }: App["zorro"], id: number, act: () => Promise<unknown>) {
  const original = harness.conversation.bind(harness);
  const seen = { count: 0 };
  t.mock.method(harness, "conversation", async (...args: Parameters<typeof original>) => {
    const found = await original(...args);
    if (args[0] === id && seen.count === 0) {
      seen.count++;
      await act();
    }
    return found;
  });
  return seen;
}

test("a chat deleted before the report leaves it to main only if the owner asked", options, async (t) => {
  const f = await fixture(t);
  const { main } = f.zorro();
  for (const attended of [true, false]) {
    const thread = await f.create("Side");
    const side = await f.chatOf(thread);
    if (attended) await f.send(thread, [calling(SEND, LETTER)]);
    else await f.submit(side, [calling(SEND, LETTER)], { source: "notes" });
    const asked = await f.latest();
    assert.deepEqual(asked.origin, { conversation: side.id, attended });

    const lookup = atLookup(t, f.zorro(), side.id, () =>
      f.must("/threads/update", { id: thread, deleted: true }),
    );
    f.faux.setResponses(attended ? [done()] : []);
    await f.decide(asked, "approve");
    await f.reaches(asked.id, "succeeded");
    await f.quiet();
    assert.equal(lookup.count, 1);
    assert.equal(await f.delivery(side, asked), undefined);
    assert.equal(await f.delivery(main, asked), attended ? "done" : undefined);
  }
});

test("when the chat cannot be looked up, no other chat hears of the request", options, async (t) => {
  const f = await fixture(t);
  const { main } = f.zorro();
  const thread = await f.create("Side");
  const side = await f.chatOf(thread);
  await f.send(thread, [calling(SEND, LETTER)]);
  const asked = await f.latest();
  const lookup = atLookup(t, f.zorro(), side.id, async () => {
    throw new Error("Storage did not answer");
  });
  const calls = f.faux.state.callCount;
  await f.decide(asked, "approve");
  await f.reaches(asked.id, "succeeded");
  await f.quiet();
  assert.equal(lookup.count, 1);
  for (const chat of [main, side]) assert.equal(await f.delivery(chat, asked), undefined);
  assert.equal(f.faux.state.callCount, calls);
});
