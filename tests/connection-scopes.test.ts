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
import { createActionsPlugin } from "../plugins/actions/index.ts";
import type { AppTool, ConnectionsAdapter, Outcome } from "../plugins/connections/composio.ts";
import { createConnectionsPlugin } from "../plugins/connections/index.ts";
import { policyOf } from "../plugins/connections/policy.ts";
import { judge, type TaskRule } from "../plugins/connections/scopes.ts";
import { type Trace, versionOf } from "../plugins/connections/trace.ts";
import schedule from "../plugins/schedule/index.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";

process.env.COMPOSIO_API_KEY = "fixture-composio-key";
const START = Date.parse("2027-01-02T12:00Z");
const DAY = 86_400_000;

const tool = (slug: string, toolkit: string, ...tags: string[]): AppTool => ({
  slug,
  toolkit,
  name: slug,
  description: `Does ${slug}.`,
  tags,
  version: "20261201_00",
  input: { type: "object", properties: {} },
});
const FETCH = tool("GMAIL_FETCH_EMAILS", "gmail", "readOnlyHint");
const LABELS = tool("GMAIL_LIST_LABELS", "gmail", "readOnlyHint");
const SEND = tool("GMAIL_SEND_EMAIL", "gmail", "openWorldHint");
const EVENTS = tool("GOOGLECALENDAR_EVENTS_LIST", "googlecalendar", "readOnlyHint");
const LETTER = { to: "test@example.com", body: "Only simulated." };

type Row = {
  what: string;
  owner: string;
  task: string | null;
  effective: string;
  source: string;
  why: string;
};
type View = {
  tasks: {
    id: string;
    title: string;
    version?: string;
    gone: boolean;
    apps: { toolkit: string; settings: Row[] }[];
    rules: { toolkit: string; what: string; mode: string; state: string; current: boolean }[];
    grants: { id: string; state: string; uses: number; maxUses: number }[];
  }[];
  changes: { task: string; toolkit: string; what: string; from: string; to: string; revoked: number }[];
  decisions: { task: string; tool: string; outcome: string; source: string; why: string }[];
  error?: string;
};
type Asked = {
  id: string;
  slug: string;
  status: string;
  digest: string;
  grantId?: string;
  task?: { id: string };
};
type Task = { id: string; title: string; runs: { id: string; outcome: string }[] };

const uses = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
  fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
const calling = ({ slug }: AppTool, args: Record<string, string> = {}) =>
  uses("connection_run", { tool: slug, arguments: args });
const failing = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "Test model rejected" });

/** The real scheduler, actions and connections in a temporary home, with a scripted model and a fake Composio. */
async function fixture(t: TestContext) {
  let now = START;
  t.mock.method(Date, "now", () => now);
  const home = mkdtempSync(join(tmpdir(), "zorro-scopes-"));
  const calls: { slug: string; args: object; account: string | undefined }[] = [];
  const world = {
    account: "ca_first",
    outcome: { status: "succeeded", data: { ok: true } } as Outcome,
  };
  const tools = [FETCH, LABELS, SEND, EVENTS];
  const adapter: ConnectionsAdapter = {
    connections: async (toolkits) =>
      toolkits.map((toolkit) => ({
        toolkit,
        name: toolkit,
        connected: true,
        account: `${world.account}_${toolkit}`,
        status: "ACTIVE",
      })),
    authorize: async () => "https://connect.example.test/start",
    disconnect: async () => {},
    search: async () => tools,
    tool: async (slug) => {
      const found = tools.find((entry) => entry.slug === slug);
      if (!found) throw new Error(`Tool ${slug} not found`);
      return found;
    },
    execute: async (slug, args, account) => {
      calls.push({ slug, args, account });
      return world.outcome;
    },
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
    plugins: { connections: { userId: "owner-1", toolkits: ["gmail", "googlecalendar"] } },
  };
  const plugins = {
    actions: createActionsPlugin({
      available: () => true,
      execute: async () => ({ status: "succeeded", result: "Simulated action." }),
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

  const request = async <T>(path: string, body?: unknown): Promise<{ status: number; data: T }> => {
    const init =
      body === undefined
        ? {}
        : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
    const response = await app!.fetch(new Request(`http://localhost${path}`, init));
    return { status: response.status, data: await response.json() };
  };
  const must = async <T>(path: string, body?: unknown) => {
    const { status, data } = await request<T>(path, body);
    assert.equal(status, 200, `${path}: ${JSON.stringify(data)}`);
    return data;
  };
  const until = async (check: () => boolean | Promise<boolean>, what: string) => {
    for (let i = 0; i < 400; i++) {
      if (await check()) return;
      await delay(10);
    }
    assert.fail(`Timed out waiting for ${what}`);
  };
  const tasks = async () => (await must<{ tasks: Task[] }>("/tasks/data")).tasks;
  const requests = async () => (await must<{ requests: Asked[] }>("/connections/state")).requests;
  /** What the tools told the model, oldest first. */
  const told = async () => {
    const { main, ctx } = zorro();
    const { items } = await main.entries({}, 500, undefined, ctx);
    return [...items].reverse().flatMap((entry) => {
      const message = entry.model?.[0];
      if (message?.role !== "toolResult") return [];
      return [message.content.map((part) => (part.type === "text" ? part.text : "")).join("")];
    });
  };
  /** The next `count` tool results after what `act` starts. */
  const hears = async (count: number, act: () => Promise<unknown>) => {
    const before = (await told()).length;
    await act();
    await until(async () => (await told()).length >= before + count, `${count} tool results`);
    await until(() => !zorro().harness.wake().active, "the run to end");
    return (await told()).slice(before);
  };
  const ask = async (text: string, steps: FauxResponseStep[]) => {
    faux.setResponses(steps);
    const { main, ctx, message } = zorro();
    const submission = await main.submit(message(text, "owner"), ctx);
    assert.equal((await submission.wait(ctx)).status, "done");
  };
  const view = async (id: string) => (await must<View>(`/connections/scopes?task=${id}`)).tasks[0]!;
  const decide = ({ id, digest }: Asked, decision: string) =>
    must("/connections/decide", { id, digest, decision });
  const reaches = (id: string, status: string) =>
    until(async () => (await requests()).find((entry) => entry.id === id)?.status === status, status);
  return {
    ask,
    calls,
    faux,
    hears,
    must,
    request,
    requests,
    tasks,
    until,
    view,
    world,
    zorro,
    advance: (milliseconds: number) => {
      now += milliseconds;
    },
    async reopenAfter(milliseconds: number) {
      await app!.close();
      now += milliseconds;
      await open();
    },
    /** A yearly task, so that only the test starts it. */
    async add(title: string) {
      const input = { title, task: `Do ${title}`, cron: "0 8 1 1 *" };
      await ask("Set a task.", [uses("schedule_add", input), fauxAssistantMessage("Set.")]);
      return (await tasks()).find((task) => task.title === title)!.id;
    },
    /** Runs a task with these model steps, and gives what the tools answered. */
    run: (id: string, ...steps: FauxResponseStep[]) =>
      hears(steps.length, async () => {
        faux.setResponses([...steps, fauxAssistantMessage("Done.")]);
        await must("/tasks/run", { id });
      }),
    /** Sets a rule for the task as it is now. */
    async rule(task: string, toolkit: string, what: string, mode: string, days?: number) {
      const { version } = await view(task);
      return request<View>("/connections/scopes", { task, version, toolkit, what, mode, days });
    },
    settings: async (id: string, toolkit: string) =>
      (await view(id)).apps.find((entry) => entry.toolkit === toolkit)!.settings,
    decide,
    reaches,
    /** Approves a request, and waits for the run that hears how it ended, so that it takes no step of the next one. */
    async approve(asked: Asked, status: string) {
      faux.setResponses([fauxAssistantMessage("Heard.")]);
      await decide(asked, "approve");
      await reaches(asked.id, status);
      await until(
        () => faux.getPendingResponseCount() === 0 && !zorro().harness.wake().active,
        "the report to be heard",
      );
    },
  };
}

const allowed = /^Data from/;
const denied = /do not allow/;
const waits = /waits for the owner's approval/;

test("a rule covers one task, shows why, keeps a history and can be reset", async (t) => {
  const f = await fixture(t);
  const briefing = await f.add("Briefing");
  const other = await f.add("Other");
  assert.match((await f.run(briefing, calling(FETCH)))[0]!, allowed);
  assert.deepEqual((await f.settings(briefing, "gmail"))[0], {
    what: "reads",
    owner: "allow",
    task: null,
    effective: "allow",
    source: "owner",
    why: "Your rule for gmail: reading",
  });

  assert.equal((await f.rule(briefing, "gmail", "reads", "deny")).status, 200);
  const [refusal, calendar] = await f.run(briefing, calling(FETCH), calling(EVENTS));
  assert.match(refusal!, denied);
  assert.match(calendar!, allowed, "another app keeps the owner's rule");
  assert.match((await f.run(other, calling(FETCH)))[0]!, allowed, "another task does too");
  const [mine] = await f.hears(1, () =>
    f.ask("Read my mail.", [calling(FETCH), fauxAssistantMessage("Read.")]),
  );
  assert.match(mine!, allowed, "and so do the owner's own requests");

  const shown = await f.must<View>(`/connections/scopes?task=${briefing}`);
  const [row] = shown.tasks[0]!.apps[0]!.settings;
  assert.deepEqual([row!.owner, row!.task, row!.effective, row!.source], ["allow", "deny", "deny", "task"]);
  assert.match(row!.why, /task “Briefing”: reading in gmail/);
  assert.deepEqual(
    shown.decisions.map(({ tool, outcome, source }) => [tool, outcome, source]),
    [
      [EVENTS.slug, "allowed", "owner"],
      [FETCH.slug, "refused", "task"],
      [FETCH.slug, "allowed", "owner"],
    ],
  );
  assert.doesNotMatch(JSON.stringify(shown), /ca_first|owner-1/);

  await f.must("/connections/scopes", { task: briefing, toolkit: "gmail", what: "reads", mode: null });
  assert.match((await f.run(briefing, calling(FETCH)))[0]!, allowed);
  const { changes } = await f.must<View>("/connections/scopes");
  assert.deepEqual(
    changes.map(({ task, what, from, to }) => [task, what, from, to]),
    [
      [briefing, "reads", "deny", "none"],
      [briefing, "reads", "none", "deny"],
    ],
  );
});

test("a task can be closed for every app and opened for one, and all of it can be reset", async (t) => {
  const f = await fixture(t);
  const id = await f.add("Briefing");
  await f.rule(id, "*", "reads", "deny");
  await f.rule(id, "gmail", "reads", "ask");
  assert.equal((await f.rule(id, "gmail", LABELS.slug.toLowerCase(), "deny")).status, 200);
  const [mail, labels, events] = await f.run(id, calling(FETCH), calling(LABELS), calling(EVENTS));
  assert.match(mail!, waits);
  assert.match(labels!, denied);
  assert.match(events!, denied);
  const [pending] = await f.requests();
  assert.equal(pending!.status, "pending");

  const all = await f.must<View>("/connections/scopes/reset", { all: true });
  assert.deepEqual(all.tasks, []);
  assert.equal(all.changes[0]!.revoked, 1);
  assert.equal((await f.requests())[0]!.status, "revoked");
  assert.match((await f.run(id, calling(EVENTS)))[0]!, allowed);
});

test("an allow rule turns asking into reading for one task, but never a deny of the owner", async (t) => {
  const f = await fixture(t);
  const id = await f.add("Briefing");
  await f.must("/connections/policy", { toolkit: "gmail", reads: "ask" });
  assert.match((await f.run(id, calling(FETCH)))[0]!, waits);
  const allowing = await f.rule(id, "gmail", "reads", "allow", 30);
  assert.equal(allowing.status, 200, JSON.stringify(allowing.data));
  assert.equal(allowing.data.changes[0]!.revoked, 1, "what waited under the old rule is withdrawn");
  assert.match((await f.run(id, calling(FETCH)))[0]!, allowed);

  await f.must("/connections/policy", { toolkit: "gmail", background: "deny" });
  assert.match((await f.run(id, calling(FETCH)))[0]!, denied);
  const [row] = await f.settings(id, "gmail");
  assert.deepEqual([row!.task, row!.effective, row!.source], ["allow", "deny", "background"]);
  assert.equal((await f.rule(id, "gmail", "reads", "allow", 30)).status, 409);
  await f.must("/connections/policy", { toolkit: "gmail", background: "allow", reads: "deny" });
  assert.match((await f.run(id, calling(FETCH)))[0]!, denied);
});

test("an allow rule ends with its days, the task and the account, and a deny does not", async (t) => {
  const f = await fixture(t);
  const id = await f.add("Briefing");
  const read = async () => (await f.run(id, calling(FETCH)))[0]!;
  const state = async () => (await f.view(id)).rules.find(({ what }) => what === "reads")?.state;
  const edit = (task: string) => f.must("/tasks/edit", { id, title: "Briefing", task, cron: "0 8 1 1 *" });
  await f.must("/connections/policy", { toolkit: "gmail", reads: "ask" });
  await f.rule(id, "gmail", LABELS.slug, "deny");

  await f.rule(id, "gmail", "reads", "allow", 2);
  assert.match(await read(), allowed);
  f.advance(2 * DAY);
  assert.equal(await state(), "expired");
  assert.match(await read(), waits);

  await f.rule(id, "gmail", "reads", "allow", 2);
  assert.match(await read(), allowed);
  f.world.account = "ca_second";
  assert.equal(await state(), "account changed");
  assert.match(await read(), waits);

  await f.rule(id, "gmail", "reads", "allow", 2);
  assert.match(await read(), allowed);
  const old = (await f.view(id)).version;
  await edit("Something else");
  assert.equal(await state(), "task changed");
  assert.match(await read(), waits);
  assert.match((await f.run(id, calling(LABELS)))[0]!, denied, "editing the task does not loosen it");
  const stale = { task: id, version: old, toolkit: "gmail", what: "reads", mode: "allow", days: 2 };
  assert.equal((await f.request("/connections/scopes", stale)).status, 409);

  // Saving the same deny again confirms it for the task as it is now, and is not a change.
  const deny = async () => (await f.view(id)).rules.find(({ what }) => what === LABELS.slug);
  const { changes } = await f.must<View>(`/connections/scopes?task=${id}`);
  assert.equal((await deny())?.current, false);
  const confirmed = await f.rule(id, "gmail", LABELS.slug, "deny");
  assert.equal(confirmed.status, 200);
  assert.equal((await deny())?.current, true);
  assert.deepEqual(confirmed.data.changes, changes);
});

test("a message that joins the run ends what only the task was allowed", async (t) => {
  const f = await fixture(t);
  const id = await f.add("Briefing");
  await f.must("/connections/policy", { toolkit: "gmail", reads: "ask" });
  await f.rule(id, "gmail", "reads", "allow", 30);
  await f.rule(id, "gmail", LABELS.slug, "deny");
  const joined: FauxResponseStep = async () => {
    const { main, ctx, message } = f.zorro();
    await main.submit({ ...message("Also look at this.", "owner"), whenBusy: "steer" }, ctx);
    return calling(FETCH, { query: "first" });
  };
  const [before, after, narrow] = await f.run(
    id,
    joined,
    calling(FETCH, { query: "second" }),
    calling(LABELS),
  );
  assert.match(before!, allowed);
  assert.match(after!, waits);
  assert.match(narrow!, denied, "the task's deny still holds");
  const [request] = await f.requests();
  assert.equal(request!.task, undefined, "it is not the task's own request");
  const grant = { request: request!.id, digest: request!.digest, days: 1, uses: 1 };
  assert.equal((await f.request("/connections/scopes/grant", grant)).status, 409);
});

test("work that goes on after the task keeps the task's deny", async (t) => {
  const f = await fixture(t);
  const id = await f.add("Briefing");
  await f.rule(id, "gmail", "reads", "deny");
  await f.run(id, uses("browser_open", { url: "https://example.com/", why: "The task asks for it." }));
  const { actions } = await f.must<{ actions: { id: string }[] }>("/actions");
  await f.must("/tasks/delete", { id });

  const [followUp] = await f.hears(1, async () => {
    f.faux.setResponses([calling(FETCH), fauxAssistantMessage("Done.")]);
    await f.must("/actions/decide", { id: actions[0]!.id, decision: "approve" });
  });
  assert.match(followUp!, denied);
  assert.equal((await f.view(id)).gone, true);

  // A task that cancels itself does not get rid of its rules either.
  const second = await f.add("Second");
  await f.rule(second, "gmail", "reads", "deny");
  const [cancelled, after] = await f.run(second, uses("schedule_cancel", { id: second }), calling(FETCH));
  assert.equal(cancelled, "Cancelled.");
  assert.match(after!, denied);
  assert.deepEqual(f.calls, []);
});

test("one exact request can be allowed for later runs, once in each, until it is revoked", async (t) => {
  const f = await fixture(t);
  const id = await f.add("Letter");
  const other = await f.add("Other");
  assert.match((await f.run(id, calling(SEND, LETTER)))[0]!, waits);
  const [first] = await f.requests();
  assert.equal(first!.task?.id, id);

  const terms = { request: first!.id, digest: first!.digest, days: 30, uses: 2 };
  assert.equal((await f.request("/connections/scopes/grant", { ...terms, digest: "0" })).status, 409);
  await f.must("/connections/scopes/grant", terms);
  assert.equal((await f.requests())[0]!.status, "pending", "later runs are one matter, this request another");
  assert.equal(f.calls.length, 0);
  await f.approve(first!, "succeeded");
  assert.equal(f.calls.length, 1);

  // Two calls in one run are one request, and it runs once.
  const [one, two] = await f.run(id, calling(SEND, LETTER), calling(SEND, LETTER));
  const made = (await f.requests())[0]!;
  assert.notEqual(made.id, first!.id);
  assert.ok(made.grantId);
  assert.match(one!, new RegExp(`^Request ${made.id} is approved`));
  assert.match(two!, new RegExp(`^Request ${made.id} is (approved|running|succeeded)`));
  await f.reaches(made.id, "succeeded");
  assert.deepEqual(f.calls[1], { slug: SEND.slug, args: LETTER, account: "ca_first_gmail" });
  assert.equal(f.calls.length, 2);

  // Anything that differs is asked for: other arguments, another task, the owner's chat.
  assert.match((await f.run(id, calling(SEND, { ...LETTER, to: "else@example.com" })))[0]!, waits);
  assert.match((await f.run(other, calling(SEND, LETTER)))[0]!, waits);
  await f.decide((await f.requests())[0]!, "deny");
  const [chat] = await f.hears(1, () =>
    f.ask("Send it.", [calling(SEND, LETTER), fauxAssistantMessage("Asked.")]),
  );
  assert.match(chat!, waits);
  await f.decide((await f.requests())[0]!, "deny");
  assert.equal(f.calls.length, 2);

  const [grant] = (await f.view(id)).grants;
  assert.deepEqual([grant!.state, grant!.uses, grant!.maxUses], ["active", 1, 2]);
  await f.must("/connections/scopes/revoke", { grant: grant!.id });
  assert.match((await f.run(id, calling(SEND, LETTER)))[0]!, waits);
  assert.equal(f.calls.length, 2);
});

test("an approval and a permission do not move to another account or an edited task", async (t) => {
  const f = await fixture(t);
  const id = await f.add("Letter");
  const send = async () => (await f.run(id, calling(SEND, LETTER)))[0]!;
  assert.match(await send(), waits);
  const [first] = await f.requests();
  const terms = { request: first!.id, digest: first!.digest, days: 30, uses: 9 };
  await f.must("/connections/scopes/grant", terms);

  f.world.account = "ca_second";
  assert.equal((await f.request("/connections/scopes/grant", terms)).status, 409);
  await f.approve(first!, "failed");
  assert.match(await send(), waits, "the permission was for the first account");
  await f.decide((await f.requests())[0]!, "deny");

  f.world.account = "ca_first";
  await f.must("/tasks/edit", { id, title: "Letter", task: "Something else", cron: "0 8 1 1 *" });
  assert.match(await send(), waits, "the permission was for the task as it was");
  const [grant] = (await f.view(id)).grants;
  assert.deepEqual([grant!.state, grant!.uses], ["task changed", 0]);
  assert.deepEqual(f.calls, []);
});

test("a permission for a request ends with its uses, a deny and an unknown outcome", async (t) => {
  const f = await fixture(t);
  const id = await f.add("Letter");
  const allow = async (count: number) => {
    const { id: request, digest } = (await f.requests())[0]!;
    await f.must("/connections/scopes/grant", { request, digest, days: 30, uses: count });
    await f.decide((await f.requests())[0]!, "deny");
  };
  const send = async () => (await f.run(id, calling(SEND, LETTER)))[0]!;
  await send();
  await allow(1);
  assert.match(await send(), /is approved/);
  await f.reaches((await f.requests())[0]!.id, "succeeded");
  assert.match(await send(), waits, "its uses are spent");
  await allow(5);

  await f.rule(id, "gmail", "changes", "deny");
  assert.match(await send(), denied);
  await f.must("/connections/scopes", { task: id, toolkit: "gmail", what: "changes", mode: null });

  f.world.outcome = { status: "uncertain", error: "Timed out" };
  assert.match(await send(), /is approved/);
  await f.reaches((await f.requests())[0]!.id, "uncertain");
  assert.equal((await f.view(id)).grants.at(-1)!.state, "uncertain");
  f.world.outcome = { status: "succeeded", data: {} };
  assert.match(await send(), waits, "nothing repeats it until the owner has looked");
  assert.equal(f.calls.length, 2);
});

test("a retry after a restart finds the request its run already made", async (t) => {
  const f = await fixture(t);
  const id = await f.add("Letter");
  await f.run(id, calling(SEND, LETTER));
  const [asked] = await f.requests();
  await f.must("/connections/scopes/grant", {
    request: asked!.id,
    digest: asked!.digest,
    days: 30,
    uses: 9,
  });
  await f.decide(asked!, "deny");

  const outcome = async () => (await f.tasks())[0]!.runs[0]!.outcome;
  f.faux.setResponses([calling(SEND, LETTER), failing()]);
  await f.must("/tasks/run", { id });
  await f.until(async () => (await outcome()) === "retrying", "a retry");
  const [made] = await f.requests();
  await f.reaches(made!.id, "succeeded");

  const [again] = await f.hears(1, async () => {
    f.faux.setResponses([calling(SEND, LETTER), fauxAssistantMessage("Sent.")]);
    await f.reopenAfter(5_000);
  });
  assert.equal(again!.split("\n")[0], `Request ${made!.id} is succeeded.`);
  assert.equal(f.calls.length, 1);
  assert.equal((await f.view(id)).grants[0]!.uses, 1);
});

test("changing a task's rules withdraws that task's requests only", async (t) => {
  const f = await fixture(t);
  const id = await f.add("Letter");
  const other = await f.add("Other");
  await f.run(id, calling(SEND, { n: "1" }));
  await f.run(other, calling(SEND, { n: "2" }));
  const saved = await f.rule(id, "gmail", "changes", "deny");
  assert.equal(saved.data.changes[0]!.revoked, 1);
  const byTask = (await f.requests()).map(({ task, status }) => [task?.id, status]);
  assert.deepEqual(byTask, [
    [other, "pending"],
    [id, "revoked"],
  ]);
  const again = await f.rule(id, "gmail", "changes", "deny");
  assert.equal(again.data.changes.length, 1, "saving the same rule is not a change");
});

test("rules that would go too far are refused", async (t) => {
  const f = await fixture(t);
  const id = await f.add("Briefing");
  const { version } = await f.view(id);
  const base = { task: id, version, toolkit: "gmail", what: "reads", mode: "deny" };
  for (const body of [
    { ...base, mode: "sometimes" },
    { ...base, mode: "allow" },
    { ...base, mode: "allow", days: 91 },
    { ...base, days: 3 },
    { ...base, what: "changes", mode: "allow", days: 1 },
    { ...base, what: SEND.slug, mode: "allow", days: 1 },
    { ...base, what: EVENTS.slug },
    { ...base, toolkit: "slack" },
    { ...base, toolkit: "*", mode: "allow", days: 1 },
    { ...base, toolkit: "*", what: FETCH.slug },
    { ...base, surprise: true },
  ])
    assert.equal((await f.request("/connections/scopes", body)).status, 400, JSON.stringify(body));
  assert.equal((await f.request("/connections/scopes", { ...base, version: "old" })).status, 409);
  assert.equal((await f.request("/connections/scopes", { ...base, task: "constructor" })).status, 404);
  assert.equal((await f.request("/connections/scopes?task=constructor")).status, 404);
  for (const body of [{}, { all: false }, { task: id, all: true }])
    assert.equal((await f.request("/connections/scopes/reset", body)).status, 400);
  assert.deepEqual((await f.must<View>("/connections/scopes")).tasks, []);
});

test("untraced work gets the strictest task rule, and never an allow", () => {
  const job = { id: "a1", title: "A", task: "Do A", cron: "0 8 * * *", nextAt: 1 };
  const rule = (task: string, mode: TaskRule["mode"]): TaskRule => ({
    task,
    title: task,
    toolkit: "gmail",
    what: "reads",
    mode,
    version: versionOf(job),
    at: 0,
    ...(mode === "allow" ? { account: "key", expiresAt: 10 } : {}),
  });
  const trace: Trace = { principal: "background", source: "actions", tasks: [], untraced: true };
  const policy = { ...policyOf(undefined, "gmail"), reads: "ask" } as const;
  const under = (rules: TaskRule[], more: Partial<Trace> = {}) =>
    judge({ policy, tool: FETCH, trace: { ...trace, ...more }, rules, now: 5, account: "key" });
  assert.equal(under([rule("a1", "allow")]).mode, "ask");
  assert.equal(under([rule("a1", "allow"), rule("b2", "deny")]).mode, "deny");
  assert.equal(under([rule("b2", "deny")], { untraced: false }).mode, "ask", "other work is not affected");

  const current = { id: "a1", title: "A", version: versionOf(job), run: "r", repeats: true };
  const own = { untraced: false, tasks: [{ id: "a1", title: "A" }], current };
  assert.equal(under([rule("a1", "allow")], own).mode, "allow");
  assert.equal(under([rule("a1", "allow")], { ...own, current: undefined }).mode, "ask");
  // A repeating task moves its next time by itself. What it does and when it repeats are what counts.
  assert.equal(versionOf({ ...job, nextAt: 2 }), versionOf(job));
  assert.notEqual(versionOf({ ...job, cron: "0 9 * * *" }), versionOf(job));
  assert.notEqual(versionOf({ ...job, cron: undefined, nextAt: 2 }), versionOf({ ...job, cron: undefined }));
});

test("the script of the tasks page, with its permission dialog, parses", async (t) => {
  const f = await fixture(t);
  const response = await f.zorro().get?.("/tasks");
  const html = (await response?.text()) ?? "";
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
  assert.match(script, /connections\/scopes/);
  assert.doesNotThrow(() => new Function(script));
});
