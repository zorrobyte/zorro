/** What a chat hears once an approved workspace command ended. The commands are real and run in a temporary home. */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
  defineTool,
  type ToolExecutionApi,
} from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import chat from "../plugins/chat/index.ts";
import { proposers, type Trace, traceOf } from "../plugins/connections/trace.ts";
import schedule from "../plugins/schedule/index.ts";
import workspace from "../plugins/workspace/index.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import { type Plugin, type PluginParts, say } from "../src/plugin.ts";

const PRIVATE = "walrus-only-in-the-output";
const shell = { skip: process.platform === "win32" || process.getuid?.() === 0, timeout: 30_000 };

type App = Awaited<ReturnType<typeof openZorro>>;
type Run = { id: string; command: string; status: string; output?: string };
type Report = { text: string; source: string; command: string; tasks: string[]; untraced: boolean };

const uses = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
  fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
const running = (command: string) => uses("workspace_run", { command, reason: "Fixture" });
const done = () => fauxAssistantMessage("Done.");
/** Runs until the test creates the file "go". */
const WAIT = "while [ ! -e go ]; do sleep 0.1; done";

const placeholder = defineTask({
  name: "test.workspace-call",
  version: 1,
  initial: () => ({ phase: "start" as const }),
  phases: { start: async () => {} },
  abort: async () => {},
});

async function fixture(t: TestContext) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "zorro-side-workspace-")));
  let parts: PluginParts = {};
  const commands: Plugin = async (zorro, options) => {
    parts = await workspace(zorro, options);
    return parts;
  };
  /** What the connection policy would make of the runs that called the tool "probe". */
  const traces: Trace[] = [];
  const probe: Plugin = (zorro) => ({
    extension: {
      tools: [
        defineTool({
          name: "probe",
          description: "Records the trace of this run.",
          parameters: obj({}),
          execute: async (_input, api, context) => {
            const proposed = await proposers(zorro);
            traces.push(await api.commit((tx) => traceOf(tx, api.taskId, zorro.main.id, proposed), context));
            return say("Recorded.");
          },
        }),
      ],
    },
  });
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
    plugins: { workspace: { commands: { enabled: true, timeoutSeconds: 20 } } },
  };
  let app: App | undefined;
  t.after(async () => {
    await app?.close();
    rmSync(home, { recursive: true, force: true });
  });
  const open = async () => {
    const plugins = { chat, schedule, workspace: commands, probe };
    app = await openZorro({ home, config, models, persona: "test", plugins });
  };
  await open();
  const zorro = () => app!.zorro;

  const ask = (path: string, body?: object) => {
    const init = body && {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    };
    return app!.fetch(new Request(`http://localhost${path}`, init));
  };
  const must = async <T>(path: string, body?: object): Promise<T> => {
    const response = await ask(path, body);
    const text = await response.text();
    assert.equal(response.status, 200, `${path}: ${text}`);
    return JSON.parse(text);
  };
  const until = async (check: () => boolean | Promise<boolean>, what: string) => {
    for (const end = Date.now() + 10_000; Date.now() < end; await delay(10)) if (await check()) return;
    assert.fail(`Timed out waiting for ${what}`);
  };
  /** The model has said all that was scripted, and every run has ended. */
  const quiet = () =>
    until(() => faux.getPendingResponseCount() === 0 && !zorro().harness.wake().active, "the runs to end");
  /** Newest first. */
  const runs = async () => (await must<{ commands: { runs: Run[] } }>("/workspace/activity")).commands.runs;
  const latest = async () => {
    const [run] = await runs();
    assert.ok(run, "Expected a command");
    return run;
  };
  const reaches = (id: string, status: string) =>
    until(async () => (await runs()).find((run) => run.id === id)?.status === status, status);
  const decide = async (id: string, decision = "approve") =>
    (await ask("/workspace/commands/decide", { id, decision })).status;
  const chatOf = async (id: string): Promise<Conversation> => {
    if (id === "main") return zorro().main;
    const found = await zorro().harness.conversation(Number(id) as ConversationId, zorro().ctx);
    assert.ok(found);
    return found;
  };
  /** How the report of a command is doing in a conversation; undefined when it never came there. */
  const delivery = async ({ id: conversation }: Conversation, { id }: Pick<Run, "id">) => {
    const { harness, ctx } = zorro();
    return (await harness.commit((tx) => tx.submissionByRequest(conversation, `workspace:${id}`), ctx))
      ?.status;
  };
  /** A message as anything in the process could store it, answered with these steps. */
  const submit = async (conversation: Conversation, steps: FauxResponseStep[], requestId?: string) => {
    faux.setResponses([...steps, done()]);
    const { ctx, message } = zorro();
    const draft = { ...message("Please take care of this.", "owner"), ...(requestId ? { requestId } : {}) };
    assert.equal((await (await conversation.submit(draft, ctx)).wait(ctx)).status, "done");
    await quiet();
  };
  return {
    ask,
    chatOf,
    decide,
    delivery,
    faux,
    home,
    latest,
    must,
    quiet,
    reaches,
    root: join(home, "workspace"),
    runs,
    submit,
    traces,
    until,
    zorro,
    model: { provider: model.provider, modelId: model.id },
    create: async (title: string) => (await must<{ id: string }>("/threads", { title })).id,
    restart: async () => {
      await app!.close();
      await open();
    },
    /** What the owner writes in the app. */
    send: async (thread: string, ...steps: FauxResponseStep[]) => {
      faux.setResponses([...steps, done()]);
      await must("/send", { thread, text: "Please take care of this." });
      await quiet();
    },
    /** Approves, and scripts the run that hears about it. */
    approve: async ({ id }: Run, steps: FauxResponseStep[] = [], status = "succeeded") => {
      faux.setResponses([...steps, done()]);
      assert.equal(await decide(id), 200);
      await reaches(id, status);
      await quiet();
    },
    /** Checks that none of these heard of it. A report would have been stored together with the outcome. */
    untold: async (run: Run, ...conversations: Conversation[]) => {
      for (const conversation of conversations) assert.equal(await delivery(conversation, run), undefined);
    },
    /** The reports of a command that a conversation holds. */
    reports: async (conversation: Conversation, { id }: Pick<Run, "id">) => {
      const page = await conversation.entries({ order: "ascending" }, 500, undefined, zorro().ctx);
      return page.items.flatMap(({ data }) => {
        const found = data as Report | undefined;
        return found?.command === id ? [found] : [];
      });
    },
    /** Calls the tool as the host does, outside any run. */
    direct: async (command: string) => {
      const { main, ctx } = zorro();
      const found = parts.extension?.tools?.find(({ name }) => name === "workspace_run");
      assert.ok(found);
      const taskId = await main.commit(
        (tx) => tx.createTask(placeholder, null, { ownership: { kind: "conversation" } }),
        ctx,
      );
      const api = { taskId, commit: main.commit.bind(main) } as ToolExecutionApi;
      await found.execute({ command, reason: "Fixture" }, api, ctx);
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
  };
}

test(
  "the chat that asked hears once, also after a restart, with the id and status only",
  shell,
  async (t) => {
    const f = await fixture(t);
    const thread = await f.create("Side");
    await f.send(thread, running(`echo ${PRIVATE}; pwd; echo ran >> count.txt`));
    const asked = await f.latest();
    assert.equal("origin" in asked, false, "the page is not told where it came from");
    await f.untold(asked, await f.chatOf(thread));

    const before = f.faux.state.callCount;
    await f.approve(asked);
    assert.equal(await f.decide(asked.id), 409);
    assert.match((await f.latest()).output!, new RegExp(PRIVATE));
    assert.equal(f.faux.state.callCount, before + 1);
    const [report, ...more] = await f.reports(await f.chatOf(thread), asked);
    assert.ok(report);
    assert.deepEqual(more, []);
    assert.match(report.text, new RegExp(`Command ${asked.id} status: succeeded\\.`));
    assert.deepEqual([report.source, report.tasks, report.untraced], ["workspace", [], false]);
    const told = JSON.stringify(report);
    for (const secret of [PRIVATE, f.home, "count.txt"]) assert.ok(!told.includes(secret), secret);
    await f.untold(asked, f.zorro().main);

    await f.restart();
    await f.quiet();
    assert.equal((await f.reports(await f.chatOf(thread), asked)).length, 1);
    await f.untold(asked, f.zorro().main);
    assert.equal(f.faux.state.callCount, before + 1);
    assert.equal(readFileSync(join(f.root, "count.txt"), "utf8"), "ran\n");
  },
);

test("a command that failed or was stopped is told as such, a denied one not at all", shell, async (t) => {
  const f = await fixture(t);
  const { main } = f.zorro();
  const heard = async (run: Run, status: string) => {
    const reports = await f.reports(main, run);
    assert.equal(reports.length, 1);
    assert.match(reports[0]!.text, new RegExp(`status: ${status}\\.`));
    assert.ok(!reports[0]!.text.includes(PRIVATE));
  };

  await f.send("main", running(`echo ${PRIVATE} >&2; exit 3`));
  const failing = await f.latest();
  await f.approve(failing, [], "failed");
  await heard(failing, "failed");

  await f.send("main", running("sleep 30"));
  const long = await f.latest();
  f.faux.setResponses([done()]);
  assert.equal(await f.decide(long.id), 200);
  await f.reaches(long.id, "running");
  await f.must("/workspace/commands/stop", { id: long.id });
  await f.reaches(long.id, "stopped");
  await f.quiet();
  await heard(long, "stopped");

  await f.send("main", running("echo no"));
  const denied = await f.latest();
  assert.equal(await f.decide(denied.id, "deny"), 200);
  await f.untold(denied, main);
});

test("a repeated request is shared within a chat, but not between chats", shell, async (t) => {
  const f = await fixture(t);
  const { main } = f.zorro();
  const thread = await f.create("Side");
  const side = await f.chatOf(thread);
  const command = "echo ran >> count.txt";
  await f.send(thread, running(command));
  const first = await f.latest();
  await f.send(thread, running(command));
  assert.deepEqual(
    (await f.runs()).map(({ id }) => id),
    [first.id],
  );
  await f.send("main", running(command));
  const second = await f.latest();
  assert.notEqual(second.id, first.id);
  assert.equal((await f.runs()).length, 2);

  await f.approve(first);
  assert.equal(await f.delivery(side, first), "done");
  await f.untold(first, main);
  assert.equal((await f.latest()).status, "pending", "approving one does not approve the other");
  await f.approve(second);
  assert.equal(await f.delivery(main, second), "done");
  await f.untold(second, side);
  assert.equal(readFileSync(join(f.root, "count.txt"), "utf8"), "ran\nran\n");
});

test("a command cut off by a restart is told to nobody and does not run again", shell, async (t) => {
  const f = await fixture(t);
  await f.send("main", running(`echo ran >> count.txt; ${WAIT}`));
  const cut = await f.latest();
  await f.send("main", running("echo later > later.txt"));
  const waiting = await f.latest();
  for (const { id } of [cut, waiting]) assert.equal(await f.decide(id), 200);
  // Shell redirection creates the file before echo writes. Wait for the actual side effect before restarting.
  await f.until(
    () =>
      existsSync(join(f.root, "count.txt")) && readFileSync(join(f.root, "count.txt"), "utf8") === "ran\n",
    "the command to write its marker",
  );
  const calls = f.faux.state.callCount;

  await f.restart();
  await f.quiet();
  for (const run of [cut, waiting]) {
    await f.reaches(run.id, "interrupted");
    await f.untold(run, f.zorro().main);
  }
  assert.equal(f.faux.state.callCount, calls);
  assert.equal(readFileSync(join(f.root, "count.txt"), "utf8"), "ran\n");
  assert.equal(existsSync(join(f.root, "later.txt")), false);
});

test("nobody takes over for a deleted chat", shell, async (t) => {
  const f = await fixture(t);
  const { main } = f.zorro();
  const before = await f.create("Deleted before the decision");
  await f.send(before, running("echo one"));
  const early = await f.latest();
  await f.must("/threads/update", { id: before, deleted: true });

  const during = await f.create("Deleted while it runs");
  await f.send(during, running(WAIT));
  const late = await f.latest();
  const calls = f.faux.state.callCount;

  assert.equal(await f.decide(early.id), 200);
  await f.reaches(early.id, "succeeded");
  await f.untold(early, main, await f.chatOf(before));

  assert.equal(await f.decide(late.id), 200);
  await f.reaches(late.id, "running");
  await f.must("/threads/update", { id: during, deleted: true });
  writeFileSync(join(f.root, "go"), "");
  await f.reaches(late.id, "succeeded");
  await f.untold(late, main, await f.chatOf(during));
  await f.quiet();
  assert.equal(f.faux.state.callCount, calls);
});

test("the host, jobs, tasks and channels get no report", shell, async (t) => {
  const f = await fixture(t);
  const { main, services } = f.zorro();
  const job = await f.zorro().conversation("job", { model: f.model });
  const { id } = await services.channelChat!("telegram", JSON.stringify(["account-walrus", "owner-heron"]));
  const channel = await f.chatOf(String(id));
  const task = await f.addTask("Briefing");
  const command = "echo unattended";

  // The same command each time: none of these shares the request of another, or that of the owner.
  await f.send("main", running(command));
  const owners = await f.latest();
  await f.direct(command);
  await f.submit(job, [running(command)]);
  await f.submit(channel, [running(command)], "telegram:1");
  await f.runTask(task, running(command));
  const unattended = (await f.runs()).filter((run) => run.id !== owners.id);
  assert.equal(unattended.length, 4);

  const calls = f.faux.state.callCount;
  for (const run of unattended) {
    assert.equal(await f.decide(run.id), 200);
    await f.reaches(run.id, "succeeded");
    await f.untold(run, main, job, channel);
  }
  await f.quiet();
  assert.equal(f.faux.state.callCount, calls);

  await f.approve(owners);
  assert.equal(await f.delivery(main, owners), "done");
});

test("the report counts as background work, and what it leads to is not reported", shell, async (t) => {
  const f = await fixture(t);
  const { main } = f.zorro();
  await f.send("main", uses("probe", {}), running("echo first"));
  const asked = await f.latest();
  await f.approve(asked, [uses("probe", {}), running("echo second")]);
  assert.deepEqual(
    f.traces.map(({ principal, source, conversation }) => [principal, source, conversation]),
    [
      ["owner", "owner", main.id],
      ["background", "workspace", main.id],
    ],
  );
  assert.deepEqual(f.traces[1]!.tasks, []);
  assert.equal(f.traces[1]!.current, undefined);

  const next = await f.latest();
  assert.notEqual(next.id, asked.id);
  assert.equal(next.status, "pending");
  assert.equal(await f.decide(next.id), 200);
  await f.reaches(next.id, "succeeded");
  await f.untold(next, main);
});

test("Stop does not lose a report that waits", shell, async (t) => {
  const f = await fixture(t);
  const { main } = f.zorro();
  await f.send("main", running("echo ran"));
  const asked = await f.latest();
  const started = Promise.withResolvers<void>();
  f.faux.setResponses([
    async (_context, options) => {
      const signal = options?.signal;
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
  assert.equal(await f.decide(asked.id), 200);
  await f.reaches(asked.id, "succeeded");
  assert.equal(await f.delivery(main, asked), "queued");
  await f.must("/stop", { thread: "main" });
  assert.equal(await f.delivery(main, asked), "queued");

  f.faux.setResponses([done(), done(), done()]);
  await f.must("/send", { thread: "main", text: "Go on." });
  await f.until(async () => (await f.delivery(main, asked)) === "done", "the report");
  assert.equal((await f.reports(main, asked)).length, 1);
});
