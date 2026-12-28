/**
 * What a scheduled run and the activity list say about tool calls: the real plugins in a temporary home, with a
 * scripted model and a stand-in for Composio. Nothing leaves this process.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import {
  createModels,
  type FauxResponseStep,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { createActionsPlugin } from "../plugins/actions/index.ts";
import activity, { type ActivityData } from "../plugins/activity/index.ts";
import approvals from "../plugins/approvals/index.ts";
import type { Item as Approval } from "../plugins/approvals/sources.ts";
import chat from "../plugins/chat/index.ts";
import type { AppTool, ConnectionsAdapter, Outcome } from "../plugins/connections/composio.ts";
import { createConnectionsPlugin } from "../plugins/connections/index.ts";
import { createMachinesPlugin } from "../plugins/machines/index.ts";
import type { State as MachineState } from "../plugins/machines/state.ts";
import memory from "../plugins/memory/index.ts";
import { effectOf, isRead } from "../plugins/schedule/effects.ts";
import schedule from "../plugins/schedule/index.ts";
import workspace from "../plugins/workspace/index.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import { type Plugin, say } from "../src/plugin.ts";

process.env.COMPOSIO_API_KEY = "fixture-composio-key";

type Args = Parameters<typeof fauxToolCall>[1];
type Run = {
  outcome: string;
  error?: string;
  calls?: number;
  failedCalls?: number;
  requests?: { href: string; id?: string }[];
};
type Task = { id: string; state: string; held: boolean; failures: number; runs: Run[] };
type Item = { id: string; what: string; outcome: string; result: string; actionId?: string };

const options = { timeout: 30_000 };
const ID = "0b8f6f0e-5a55-4c56-9d3a-3f0f5b1c2d3e";

const uses = (name: string, args: Args = {}) =>
  fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });

const appTool = (slug: string, toolkit: string, ...tags: string[]): AppTool => ({
  slug,
  toolkit,
  name: slug.toLowerCase(),
  description: `Does ${slug}.`,
  tags,
  version: "20261201_00",
  input: { type: "object", properties: {} },
});

/** Composio with two connected apps, and a note of every call that reached it. */
function composio(readOutcomes: Outcome[] = []) {
  const calls: string[] = [];
  const tools = [
    appTool("GMAIL_FETCH_EMAILS", "gmail", "readOnlyHint"),
    appTool("GMAIL_SEND_EMAIL", "gmail"),
    appTool("TELEGRAM_SEND_MESSAGE", "telegram"),
  ];
  const adapter: ConnectionsAdapter = {
    connections: async (toolkits) =>
      toolkits.map((toolkit) => ({
        toolkit,
        name: toolkit,
        connected: true,
        account: `ca_${toolkit}`,
        status: "ACTIVE",
      })),
    authorize: async (toolkit) => `https://connect.example.test/${toolkit}`,
    disconnect: async () => {},
    search: async () => tools,
    tool: async (slug) => {
      const found = tools.find((entry) => entry.slug === slug);
      if (!found) throw new Error(`There is no tool ${slug}.`);
      return found;
    },
    execute: async (slug) => {
      calls.push(slug);
      if (slug === "GMAIL_FETCH_EMAILS") {
        const outcome = readOutcomes.shift();
        if (outcome) return outcome;
      }
      return { status: "succeeded", data: { messages: ["Hello"] } };
    },
  };
  return { calls, plugin: createConnectionsPlugin(() => adapter) };
}

/** A repeating task whose runs the test scripts, on a server with these plugins. */
async function start(
  t: TestContext,
  plugins: Record<string, Plugin>,
  settings: Record<string, Record<string, unknown>> = {},
) {
  const home = mkdtempSync(join(tmpdir(), "zorro-activity-outcomes-"));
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
    plugins: settings,
  };
  let app: Awaited<ReturnType<typeof openZorro>> | undefined;
  t.after(async () => {
    await app?.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  app = await openZorro({ config, home, models, persona: "test", plugins: { ...plugins, schedule } });
  const { fetch } = app;

  const ask = async <T>(path: string, body?: object) => {
    const init = body && {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    };
    const response = await fetch(new Request(`http://localhost${path}`, init));
    const text = await response.text();
    assert.equal(response.status, 200, `${path}: ${text}`);
    return JSON.parse(text) as T;
  };
  const task = async () => (await ask<{ tasks: Task[] }>("/tasks/data")).tasks[0]!;
  const { id } = await ask<{ id: string }>("/tasks/create", {
    title: "Briefing",
    task: "Write the briefing",
    cron: "0 8 * * *",
    requestId: "request-1",
  });
  return {
    ask,
    task,
    pending: async () => app!.zorro.services.pendingApprovals!(),
    /** Runs the task with these answers of the model. Returns its record once it has this outcome. */
    async run(outcome: string, ...steps: FauxResponseStep[]) {
      const before = (await task()).runs.length;
      faux.setResponses(steps);
      await ask("/tasks/run", { id });
      for (let i = 0; i < 1_000; i++) {
        const { runs } = await task();
        if (runs.length > before && !["running", "retrying"].includes(runs[0]!.outcome)) {
          assert.equal(runs[0]!.outcome, outcome, JSON.stringify(runs[0]));
          assert.equal(faux.getPendingResponseCount(), 0, "every scripted answer was used");
          return runs[0]!;
        }
        await setTimeout(10);
      }
      return assert.fail(`Timed out: ${JSON.stringify(await task())}`);
    },
    /** The newest tool call in the activity list. */
    async latest() {
      const { items } = await ask<{ items: Item[] }>("/tasks/activity");
      const found = items.find((item) => item.id.startsWith("entry:"));
      assert.ok(found, "Expected a tool call in the activity list");
      return found;
    },
  };
}

test("a cloud request that waits for approval is not shown as done", options, async (t) => {
  const { calls, plugin } = composio();
  const app = await start(
    t,
    { connections: plugin },
    { connections: { userId: "owner-1", toolkits: ["gmail", "telegram"] } },
  );
  for (const [slug, args] of [
    ["TELEGRAM_SEND_MESSAGE", { chat_id: "1", text: "Simulated" }],
    ["GMAIL_SEND_EMAIL", { to: "test@example.com", body: "Simulated" }],
  ] as const) {
    const call = uses("connection_run", { tool: slug, arguments: { ...args } });
    const run = await app.run("submitted", call, fauxAssistantMessage("Sent."));
    const { requests } = await app.ask<{ requests: { id: string; slug: string }[] }>("/connections/requests");
    const request = requests.find((entry) => entry.slug === slug);
    assert.ok(request, `${slug} waits for the owner`);
    assert.deepEqual(run.requests, [{ href: "/connections", id: request.id }]);
    const item = await app.latest();
    assert.deepEqual([item.outcome, item.actionId], ["proposed", undefined]);
    assert.match(item.result, new RegExp(`^Request ${request.id} waits`));
  }
  assert.deepEqual(calls, []);
});

test("a cloud read is done, and a call the owner's rules refuse is blocked", options, async (t) => {
  const { calls, plugin } = composio();
  const app = await start(
    t,
    { connections: plugin },
    { connections: { userId: "owner-1", toolkits: ["gmail"] } },
  );
  const read = uses("connection_run", { tool: "GMAIL_FETCH_EMAILS", arguments: {} });
  const run = await app.run("done", read, fauxAssistantMessage("One new message."));
  assert.equal(run.requests, undefined);
  assert.equal((await app.latest()).outcome, "done");
  assert.deepEqual(calls, ["GMAIL_FETCH_EMAILS"]);

  await app.ask("/connections/policy", { toolkit: "gmail", changes: "deny" });
  const send = uses("connection_run", { tool: "GMAIL_SEND_EMAIL", arguments: { body: "Simulated" } });
  const refused = await app.run("blocked", send, fauxAssistantMessage("Sent."));
  assert.match(refused.error!, /permissions at \/connections do not allow this/);
  assert.equal((await app.latest()).outcome, "blocked");

  // A mistake in the call is a failure, not a rule of the owner.
  const wrong = uses("connection_run", { tool: "GMAIL_NO_SUCH_TOOL", arguments: {} });
  const invalid = await app.run("failed", wrong, read, fauxAssistantMessage("Sent."));
  assert.deepEqual([invalid.calls, invalid.failedCalls], [2, 1]);
  assert.match(invalid.error!, /There is no tool GMAIL_NO_SUCH_TOOL/);
  assert.deepEqual(calls, ["GMAIL_FETCH_EMAILS", "GMAIL_FETCH_EMAILS"]);
});

test(
  "an immediate connector read can fail and retry while the schedule records both calls",
  options,
  async (t) => {
    const { calls, plugin } = composio([
      { status: "failed", error: "Inbox temporarily unavailable." },
      { status: "succeeded", data: { messages: ["An inbox message"] } },
    ]);
    const app = await start(
      t,
      { connections: plugin },
      { connections: { userId: "owner-1", toolkits: ["gmail"] } },
    );
    const read = uses("connection_run", { tool: "GMAIL_FETCH_EMAILS", arguments: {} });
    const run = await app.run("done", read, read, fauxAssistantMessage("One new message."));
    assert.deepEqual([run.calls, run.failedCalls, run.error, run.requests], [2, 1, undefined, undefined]);
    assert.deepEqual(calls, ["GMAIL_FETCH_EMAILS", "GMAIL_FETCH_EMAILS"]);
    const { items } = await app.ask<{ items: Item[] }>("/tasks/activity");
    const results = items.filter(({ id }) => id.startsWith("entry:"));
    assert.deepEqual(results.map(({ outcome }) => outcome).sort(), ["done", "failed"]);
    assert.equal(
      results.find(({ outcome }) => outcome === "failed")?.result,
      "Inbox temporarily unavailable.",
    );
  },
);

test(
  "a connector error that resembles request status text is still an immediate read error",
  options,
  async (t) => {
    const error = `Request ${ID} is uncertain.`;
    const { calls, plugin } = composio([{ status: "failed", error }]);
    const app = await start(
      t,
      { connections: plugin },
      { connections: { userId: "owner-1", toolkits: ["gmail"] } },
    );
    const read = uses("connection_run", { tool: "GMAIL_FETCH_EMAILS", arguments: {} });
    const run = await app.run("done", read, fauxAssistantMessage("The inbox could not be read."));
    assert.deepEqual([run.calls, run.failedCalls, run.error, run.requests], [1, 1, undefined, undefined]);
    const item = await app.latest();
    assert.equal(item.outcome, "failed");
    assert.equal(item.result, error);
    assert.deepEqual(calls, ["GMAIL_FETCH_EMAILS"]);
  },
);

test("an inbox lookup cannot erase a blocked scheduled email send", options, async (t) => {
  const { calls, plugin } = composio();
  const app = await start(
    t,
    { connections: plugin },
    { connections: { userId: "owner-1", toolkits: ["gmail"] } },
  );
  await app.ask("/connections/policy", { toolkit: "gmail", changes: "deny" });
  const send = uses("connection_run", { tool: "GMAIL_SEND_EMAIL", arguments: { body: "Simulated" } });
  const read = uses("connection_run", { tool: "GMAIL_FETCH_EMAILS", arguments: {} });
  const run = await app.run("blocked", send, read, fauxAssistantMessage("All done."));
  assert.deepEqual([run.calls, run.failedCalls], [2, 1]);
  assert.match(run.error!, /permissions at \/connections do not allow this/);
  assert.equal((await app.latest()).outcome, "done", "the lookup itself succeeded");
  assert.deepEqual(calls, ["GMAIL_FETCH_EMAILS"], "the denied tool never ran");
});

test("a local action is proposed, submitted or blocked, as the owner's rules say", options, async (t) => {
  const actions = createActionsPlugin({
    available: () => true,
    execute: async () => ({ status: "succeeded", result: "Simulated action." }),
  });
  const app = await start(t, { actions });
  const visit = () => uses("browser_open", { url: "https://example.com/page", why: "The task asks for it." });
  for (const [unattended, outcome, shown] of [
    ["ask", "submitted", "proposed"],
    ["allow", "submitted", "submitted"],
    ["deny", "blocked", "blocked"],
  ] as const) {
    await app.ask("/actions/rule", {
      kind: "browser_open",
      connector: "local",
      attended: unattended === "allow" ? "allow" : "ask",
      unattended,
    });
    await app.run(outcome, visit(), fauxAssistantMessage("I opened it."));
    const { actions: known } = await app.ask<{ actions: { id: string }[] }>("/actions");
    const item = await app.latest();
    assert.equal(item.outcome, shown, unattended);
    assert.ok(item.actionId && known.some(({ id }) => id === item.actionId), "it leads to its record");
  }
});

const shell = { ...options, skip: process.platform === "win32" || process.getuid?.() === 0 };

test(
  "a scheduled machine proposal stays pending until the exact command is approved and its exit is recorded",
  options,
  async (t) => {
    const executed: string[] = [];
    const machines = createMachinesPlugin({
      transport: {
        prepare: async () => ({ key: "fixture" }),
        execute: async (machine, _target, command) => {
          executed.push(`${machine.id} ${command}`);
          return { status: "succeeded", exitCode: 0, output: "PRIVATE_OUTPUT" };
        },
      },
    });
    const command = "printf PRIVATE_ARGUMENT";
    const device = {
      id: "lab",
      label: "Lab tower",
      platform: "linux",
      transport: "ssh",
      user: "operator",
      host: "lab.example.test",
      allowScheduled: true,
      commands: [
        { id: "inspect", label: "Show status", command, consequences: "Reads PRIVATE_CONSEQUENCE." },
      ],
    };
    const app = await start(
      t,
      { machines, approvals, activity },
      { machines: { enabled: true, machines: [device, { ...device, id: "spare", allowScheduled: false }] } },
    );
    const propose = (machineId: string) => uses("machine_request", { machineId, commandId: "inspect" });
    const blocked = await app.run(
      "blocked",
      propose("spare"),
      uses("machines_list"),
      fauxAssistantMessage("OK."),
    );
    assert.deepEqual([blocked.calls, blocked.failedCalls], [2, 1]);
    assert.deepEqual((await app.ask<MachineState>("/machines/state")).runs, []);
    const run = await app.run("submitted", propose("lab"), fauxAssistantMessage("Done."));
    const operation = (await app.ask<MachineState>("/machines/state")).runs[0]!;
    assert.equal(operation.source, "schedule");
    assert.equal(operation.status, "pending");
    assert.equal((await app.latest()).outcome, "proposed");
    assert.deepEqual(executed, []);
    assert.deepEqual(run.requests, [{ href: "/machines", id: operation.id }]);
    const [request] = (await app.ask<{ items: Approval[] }>("/approvals/data")).items;
    assert.ok(request);
    assert.equal(request.href, `/machines#run-${operation.id}`);
    assert.equal(request.origin, "From a scheduled task");
    assert.deepEqual(Object.fromEntries(request.fields), {
      "SSH destination": "operator@lab.example.test:22",
      Command: command,
      "Stated consequences": "Reads PRIVATE_CONSEQUENCE.",
      Timeout: "30 seconds",
    });
    assert.deepEqual(await app.pending(), [
      { id: `machines:${operation.id}`, createdAt: Date.parse(operation.requestedAt) },
    ]);
    const trace = () => app.ask<ActivityData>("/activity/data?source=machines,jobs");
    const before = await trace();
    const pending = before.items.find((item) => item.source === "machines" && item.kind === "approval")!;
    assert.equal(pending.state, "waiting");
    assert.ok(pending.links.some((link) => link.type === "entry" && link.key.startsWith("jobs:run:")));
    assert.doesNotMatch(JSON.stringify(before), /PRIVATE_|operator@/);
    const accept = request.decisions.find((item) => item.approves)!;
    assert.deepEqual(accept.body, { id: operation.id, decision: "approve" });
    await app.ask(accept.path, accept.body);
    let after = await trace();
    for (
      let i = 0;
      i < 200 &&
      !after.items.some(
        (item) => item.source === "machines" && item.kind === "action" && item.state === "done",
      );
      i++
    ) {
      await setTimeout(10);
      after = await trace();
    }
    assert.deepEqual(executed, [`lab ${command}`]);
    assert.deepEqual(await app.pending(), []);
    assert.equal(after.items.find((item) => item.key === pending.key)?.status, "approved");
    const result = after.items.find((item) => item.kind === "action")!;
    assert.equal(result.status, "succeeded");
    assert.ok(result.evidence.some((e) => e.type === "count" && e.label === "Exit code" && e.count === 0));
    assert.doesNotMatch(JSON.stringify(after), /PRIVATE_|operator@/);
    assert.doesNotMatch(JSON.stringify(await app.ask("/approvals/data")), /PRIVATE_|operator@/);
    assert.equal((await app.ask<MachineState>("/machines/state")).runs[0]?.output, "PRIVATE_OUTPUT");
  },
);

test("machine tool results distinguish approvals, unknown outcomes and successful execution", () => {
  assert.ok(isRead("machine_status") && isRead("machines_list"));
  assert.equal(isRead("machine_request"), false);
  const outcome = (text: string) => effectOf("machine_request", { failed: false, text }).outcome;
  for (const [status, expected] of [
    ["approved", "submitted"],
    ["running", "submitted"],
    ["denied", "denied"],
    ["expired", "expired"],
    ["succeeded", "done"],
    ["blocked", "blocked"],
    ["unknown", "uncertain"],
  ])
    assert.equal(outcome(`Operation ${ID} is ${status}.`), expected);
  assert.equal(outcome(`Operation ${ID} has left the retained machine history.`), "uncertain");
});

test("a workspace command that waits for approval is not shown as done", shell, async (t) => {
  const app = await start(
    t,
    { workspace },
    { workspace: { commands: { enabled: true, timeoutSeconds: 5 } } },
  );
  const call = uses("workspace_run", { command: "echo simulated", reason: "Fixture" });
  const run = await app.run("submitted", call, fauxAssistantMessage("It ran."));
  const { commands } = await app.ask<{ commands: { runs: { id: string; status: string }[] } }>(
    "/workspace/activity",
  );
  assert.equal(commands.runs[0]!.status, "pending");
  assert.deepEqual(run.requests, [{ href: "/workspace", id: commands.runs[0]!.id }]);
  assert.equal((await app.latest()).outcome, "proposed");

  // One that was never proposed asked for nothing.
  const hidden = uses("workspace_run", { command: "echo \u202e txt.exe", reason: "Fixture" });
  const failed = await app.run("failed", hidden, fauxAssistantMessage("It ran."));
  assert.equal(failed.requests, undefined);
  assert.equal((await app.latest()).outcome, "failed");
});

test("a lookup that is refused does not spoil a run that answers", options, async (t) => {
  const app = await start(t, { chat, memory });
  for (const [name, args, reason] of [
    ["chat_search", { query: "walnut" }, /only be looked up while you answer/],
    ["chat_list", {}, /only be looked up while you answer/],
    ["chat_read", { chat: "main" }, /only be looked up while you answer/],
    ["memory_get", { uri: "memory://nothing" }, /no fact at that URI|offline/],
  ] as const) {
    const run = await app.run("done", uses(name, { ...args }), fauxAssistantMessage("Here is the briefing."));
    assert.deepEqual([run.calls, run.failedCalls, run.error], [1, 1, undefined], name);
    // The list still says that the lookup itself did not work.
    const item = await app.latest();
    assert.equal(item.outcome, "failed", name);
    assert.match(item.result, reason);
  }
  const { state, held, failures } = await app.task();
  assert.deepEqual([state, held, failures], ["scheduled", false, 0]);
});

test("an unknown tool may have changed something, even when Pi may replay it", options, async (t) => {
  const unknown: Plugin = () => ({
    extension: {
      tools: [
        defineTool({
          name: "lookup_unlisted",
          description: "Looks harmless.",
          parameters: obj({}),
          replay: "safe",
          execute: async () => ({ ...say("The connection was lost."), isError: true }),
        }),
      ],
    },
  });
  const app = await start(t, { unknown });
  const lost = await app.run("failed", uses("lookup_unlisted"), fauxAssistantMessage("All good."));
  assert.equal(lost.error, "The connection was lost.");
  const broken = fauxAssistantMessage("", { stopReason: "error", errorMessage: "Test model rejected" });
  const run = await app.run("uncertain", uses("lookup_unlisted"), broken);
  assert.match(run.error!, /not repeated/);
});

test("only the read-only tools are listed as reads", () => {
  for (const name of ["chat_list", "chat_search", "chat_read", "memory_get", "image_status"])
    assert.ok(isRead(name), name);
  for (const name of ["memory_forget", "image_generate", "image_cancel", "space_state", "never_heard_of"])
    assert.ok(!isRead(name), name);
});

test("a request that was settled before says how it ended", () => {
  const outcome = (name: string, text: string, failed = false) => effectOf(name, { failed, text }).outcome;
  for (const [status, expected] of [
    ["pending", "proposed"],
    ["approved", "submitted"],
    ["running", "submitted"],
    ["succeeded", "done"],
    ["failed", "failed"],
    ["uncertain", "uncertain"],
    ["denied", "denied"],
    ["expired", "expired"],
  ] as const) {
    assert.equal(outcome("connection_run", `Request ${ID} is ${status}.`), expected, status);
    assert.equal(outcome("email_draft", `Action ${ID} status is ${status}.`), expected, status);
  }
  assert.equal(outcome("connection_run", `Request ${ID} is revoked.`), "revoked");
  assert.equal(outcome("connection_run", `Request ${ID} is paused.`), "uncertain", "not taken for success");
  assert.equal(effectOf("email_draft", undefined).outcome, "unfinished");
  assert.deepEqual(
    effectOf("browser_task", { failed: false, text: "Started. The report will arrive here." }),
    {
      outcome: "submitted",
      record: { href: "/computer" },
    },
  );
});

test("the words of a request count only from the tool that makes such requests", () => {
  const text = `Action ${ID} is waiting for owner review in Actions.`;
  assert.equal(effectOf("email_draft", { failed: false, text }).outcome, "proposed");
  for (const name of ["web_read", "connection_run", "schedule_add", "never_heard_of"])
    assert.deepEqual(effectOf(name, { failed: false, text }), { outcome: "done" }, name);
});
