/** The activity trace: what it derives from the plugins' own records, what it leaves out, and how it is paged. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Script } from "node:vm";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { defineTask, type ToolExecutionApi, type Tx } from "@earendil-works/pi-durable";
import { createActionsPlugin } from "../plugins/actions/index.ts";
import type { ActionOutcome } from "../plugins/actions/local.ts";
import { type ActivityData, createActivityPlugin } from "../plugins/activity/index.ts";
import type { Entry } from "../plugins/activity/types.ts";
import { createConnectionsPlugin } from "../plugins/connections/index.ts";
import notify from "../plugins/notify/index.ts";
import { type Delivery, Outbox } from "../plugins/notify/outbox.ts";
import { Feedback, type Nudge } from "../plugins/proactive/feedback.ts";
import schedule from "../plugins/schedule/index.ts";
import { History, type Run, Schedule } from "../plugins/schedule/state.ts";
import specialists, { type Job as Assignment, Jobs } from "../plugins/specialists/index.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin, PluginParts } from "../src/plugin.ts";

process.env.COMPOSIO_API_KEY = "fixture-composio-key";

const HOUR = 3_600_000;
const NOW = Date.now();
/** Stands in for everything that must never reach the trace. */
const PRIVATE = "private-words-4711";

type App = Awaited<ReturnType<typeof openZorro>>;

/** A backend on a temporary home, with the trace beside `plugins`. */
async function start(
  t: TestContext,
  plugins: Record<string, Plugin> = {},
  {
    settings = {},
    ...options
  }: { settings?: Config["plugins"]; patience?: number; clock?: () => number } = {},
) {
  const home = mkdtempSync(join(tmpdir(), "zorro-activity-"));
  const faux = fauxProvider();
  faux.setResponses(Array.from({ length: 10 }, () => fauxAssistantMessage("Noted.")));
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
  const parts: Record<string, PluginParts> = {};
  const watched = Object.fromEntries(
    Object.entries(plugins).map(([name, plugin]): [string, Plugin] => [
      name,
      async (zorro, own) => {
        const made = await plugin(zorro, own);
        parts[name] = made;
        return made;
      },
    ]),
  );
  const app = await openZorro({
    config,
    home,
    models,
    persona: "test",
    plugins: { ...watched, activity: createActivityPlugin(options) },
  });
  t.after(async () => {
    await app.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const seed = (change: (tx: Tx) => Promise<void>) => app.zorro.harness.commit(change, app.zorro.ctx);
  return { app, parts, seed };
}

const get = (app: App, path: string) => app.fetch(new Request(`http://localhost${path}`));
const post = (app: App, path: string, body: object) =>
  app.fetch(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );

/** Every answer is searched for what must not be in it. */
async function look(app: App, query = ""): Promise<ActivityData> {
  const response = await get(app, `/activity/data${query}`);
  const text = await response.text();
  assert.equal(response.status, 200, text);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(text.includes(PRIVATE), false, "Something private is in the trace");
  return JSON.parse(text) as ActivityData;
}
const statesOf = ({ sources }: ActivityData) =>
  Object.fromEntries(sources.map(({ id, state }) => [id, state]));
const keysOf = ({ items }: ActivityData) => items.map(({ key }) => key);
function find(data: ActivityData, key: string): Entry {
  const found = data.items.find((entry) => entry.key === key);
  assert.ok(found, `No ${key} in ${keysOf(data).join(", ")}`);
  return found;
}
const linked = (entry: Entry) => entry.links.flatMap((link) => (link.type === "entry" ? [link.key] : []));
const evidenceValue = (entry: Entry, label: string) => {
  const item = entry.evidence.find((one) => one.label === label);
  return item && (item.type === "time" ? item.at : item.type === "count" ? item.count : item.text);
};
async function until<T>(check: () => Promise<T | undefined | false>): Promise<T> {
  for (const end = Date.now() + 8_000; Date.now() < end; await delay(10)) {
    const found = await check();
    if (found) return found;
  }
  return assert.fail("It did not happen in time");
}

/** A plugin that only answers these GET routes. */
const serving =
  (answers: Record<string, unknown>): Plugin =>
  () => ({
    routes: Object.fromEntries(
      Object.entries(answers).map(([path, answer]) => [
        `GET ${path}`,
        () => (typeof answer === "function" ? answer() : Response.json(answer)),
      ]),
    ),
  });

const run = (id: string, startedAt: number, more: Partial<Run> = {}): Run => ({
  id,
  jobId: "job",
  title: `Task ${id}`,
  trigger: "schedule",
  dueAt: startedAt - 1_000,
  startedAt,
  attempts: 1,
  outcome: "done",
  ...more,
});

// ---- Tasks ----

test("a schedule is not a run: only recorded runs and changes are listed", async (t) => {
  const { app, seed } = await start(t, { schedule });
  await seed(async (tx) => {
    const { jobs } = await tx.doc(Schedule);
    for (const [id, nextAt] of [
      ["overdue", NOW - HOUR],
      ["planned", NOW + HOUR],
    ] as const)
      jobs[id] = { id, title: `Job ${id}`, task: PRIVATE, cron: "0 8 * * *", nextAt };
  });
  assert.deepEqual((await look(app)).items, []);

  await seed(async (tx) => {
    const history = await tx.doc(History);
    history.runs.push(
      run("first", NOW - 3 * HOUR, {
        endedAt: NOW - 2 * HOUR,
        attempts: 2,
        calls: 5,
        failedCalls: 1,
        missed: 3,
        outcome: "uncertain",
        reason: PRIVATE,
        reply: PRIVATE,
        error: PRIVATE,
      }),
      run("second", NOW - HOUR, { trigger: "manual", outcome: "running" }),
    );
    history.changes.push({ id: "c", jobId: "job", title: "Renamed", at: NOW, by: "owner", what: "edited" });
  });
  const data = await look(app);
  assert.deepEqual(keysOf(data), ["jobs:change:c", "jobs:run:second", "jobs:run:first"]);

  const first = find(data, "jobs:run:first");
  assert.deepEqual([first.kind, first.status, first.state], ["job", "uncertain", "attention"]);
  assert.equal(first.origin.by, "schedule");
  assert.deepEqual(first.evidence, [
    { type: "time", label: "Due", at: NOW - 3 * HOUR - 1_000 },
    { type: "time", label: "Started", at: NOW - 3 * HOUR },
    { type: "time", label: "Ended", at: NOW - 2 * HOUR },
    { type: "count", label: "Attempts", count: 2 },
    { type: "count", label: "Steps in the transcript", count: 5 },
    { type: "count", label: "Steps that failed", count: 1 },
    { type: "count", label: "Later times without a run of their own", count: 3 },
  ]);
  const second = find(data, "jobs:run:second");
  assert.deepEqual([second.state, second.origin.by], ["active", "owner"]);
  assert.equal(evidenceValue(second, "Ended"), undefined);
  assert.match(find(data, "jobs:change:c").summary, /not a run/);
});

// ---- Requests, through the real plugins ----

const placeholder = defineTask({
  name: "test.activity-call",
  version: 1,
  initial: () => ({ phase: "start" as const }),
  phases: { start: async () => {} },
  abort: async () => {},
});

async function use(app: App, parts: PluginParts, name: string, args: object) {
  const { main, ctx } = app.zorro;
  const taskId = await main.commit(
    (tx) => tx.createTask(placeholder, null, { ownership: { kind: "conversation" } }),
    ctx,
  );
  const tool = parts.extension?.tools?.find((entry) => entry.name === name);
  assert.ok(tool, `Expected the tool ${name}`);
  await tool.execute(args, { taskId, commit: main.commit.bind(main) } as ToolExecutionApi, ctx);
}

const email = { to: `${PRIVATE}@example.com`, subject: PRIVATE, body: PRIVATE };

test("an approval is not a result, and a run links to what it asked for", async (t) => {
  const finish = Promise.withResolvers<ActionOutcome>();
  const { app, parts, seed } = await start(t, {
    schedule,
    actions: createActionsPlugin({
      available: () => true,
      destination: () => `https://${PRIVATE}.example.com/`,
      execute: async (_action, signal) => {
        // So that closing does not wait for a test that failed halfway.
        signal.addEventListener("abort", () => finish.resolve({ status: "failed", error: "Closed" }));
        return finish.promise;
      },
    }),
  });
  await use(app, parts.actions!, "email_send", { ...email, why: PRIVATE });
  const { actions } = (await (await get(app, "/actions")).json()) as { actions: { id: string }[] };
  const { id } = actions[0]!;
  const [approval, result] = [`actions:${id}:approval`, `actions:${id}:result`];
  await seed(async (tx) => {
    (await tx.doc(History)).runs.push(
      run("asker", NOW - HOUR, {
        outcome: "submitted",
        requests: [
          { href: "/desk#actions", id },
          { href: "/desk#actions", id: "forgotten" },
          { href: "/computer" },
          { href: `https://${PRIVATE}.example.com/` },
        ],
      }),
    );
  });

  const waiting = await look(app);
  assert.deepEqual(keysOf(waiting).sort(), [approval, "jobs:run:asker"]);
  const asked = find(waiting, approval);
  assert.deepEqual([asked.title, asked.state, asked.origin.by], ["Send an email", "waiting", "owner"]);
  assert.equal(evidenceValue(asked, "Through"), "Another computer");
  assert.deepEqual(linked(asked), ["jobs:run:asker"]);
  const asker = find(waiting, "jobs:run:asker");
  assert.deepEqual(linked(asker), [approval], "an entry that is not kept gets no link");
  assert.deepEqual(
    asker.links.flatMap((link) => (link.type === "page" ? [link.href] : [])),
    ["/tasks", "/computer"],
  );

  assert.equal((await post(app, "/actions/decide", { id, decision: "approve" })).status, 200);
  const running = await until(async () => {
    const data = await look(app);
    return keysOf(data).includes(result) && data;
  });
  assert.deepEqual([find(running, result).kind, find(running, result).state], ["action", "active"]);
  assert.equal(find(running, approval).summary, "You approved it.");

  finish.resolve({ status: "uncertain", error: PRIVATE });
  const settled = await until(async () => {
    const data = await look(app, `?key=${encodeURIComponent(result)}`);
    return data.items[0]?.state !== "active" && data;
  });
  assert.equal(settled.total, 1);
  const came = settled.items[0]!;
  assert.deepEqual([came.status, came.state], ["uncertain", "attention"]);
  assert.match(came.summary, /nothing confirms the result/);
  assert.deepEqual(linked(came), [approval], "links to entries outside the filter stay");
  assert.deepEqual(
    find(await look(app), approval).evidence.map(({ label }) => label),
    ["Through", "Requested", "Approved by you", "Started", "Ended without a confirmed result"],
  );
});

test("app requests are read without asking Composio, and lapse as the plugin says", async (t) => {
  let asked = 0;
  let now = Date.now();
  const { app, parts } = await start(
    t,
    {
      connections: createConnectionsPlugin(() => ({
        connections: async (toolkits) => {
          asked++;
          return toolkits.map((toolkit) => ({ toolkit, name: toolkit, connected: true, account: PRIVATE }));
        },
        authorize: async () => "https://connect.example.test/",
        disconnect: async () => {},
        search: async () => [],
        tool: async (slug) => ({
          slug,
          toolkit: "gmail",
          name: "Send email",
          description: "Sends.",
          tags: [],
          version: "1",
          input: { type: "object" },
        }),
        execute: async () => ({ status: "succeeded", data: { answer: PRIVATE } }),
      })),
    },
    { settings: { connections: { userId: "owner-1", toolkits: ["gmail"] } }, clock: () => now },
  );
  await use(app, parts.connections!, "connection_run", { tool: "GMAIL_SEND_EMAIL", arguments: email });
  const before = asked;
  const waiting = await look(app);
  assert.equal(asked, before);
  assert.equal(waiting.items.length, 1);
  const [request] = waiting.items as [Entry];
  assert.equal(request.title, "Send email in gmail");
  assert.deepEqual([request.kind, request.state], ["approval", "waiting"]);
  assert.equal(request.origin.by, "unknown");

  now += 48 * HOUR;
  const [lapsed] = (await look(app)).items as [Entry];
  assert.deepEqual([lapsed.key, lapsed.status, lapsed.state], [request.key, "expired", "ended"]);
  now = Date.now();

  const id = request.key.split(":")[1]!;
  const { requests } = (await (await get(app, "/connections/state")).json()) as {
    requests: { digest: string }[];
  };
  const { digest } = requests[0]!;
  assert.equal((await post(app, "/connections/decide", { id, digest, decision: "approve" })).status, 200);
  const done = await until(async () => {
    now = Date.now();
    const data = await look(app, "?kind=action&state=done");
    return data.total === 1 && data;
  });
  assert.deepEqual(linked(done.items[0]!), [request.key]);
  assert.equal(done.items[0]!.summary, "The connector reported success.");
});

test("commands and browser steps keep decision and result apart, without what was typed", async (t) => {
  const command = (id: string, status: string, more: object = {}) => ({
    id,
    command: PRIVATE,
    reason: PRIVATE,
    status,
    createdAt: NOW - HOUR,
    updatedAt: NOW,
    ...more,
  });
  const step = (id: string, status: string, more: object = {}) => ({
    id,
    at: NOW,
    kind: "type",
    site: "https://shop.example.com",
    summary: PRIVATE,
    detail: PRIVATE,
    reason: PRIVATE,
    outcome: PRIVATE,
    status,
    ...more,
  });
  const { app } = await start(t, {
    workspace: serving({
      "/workspace/activity": {
        commands: {
          enabled: false,
          runs: [
            command("ran", "failed", { exitCode: 3, output: PRIVATE, error: PRIVATE }),
            command("cut", "interrupted", { output: "" }),
            command("never", "interrupted"),
            command("refused", "denied"),
          ],
        },
      },
    }),
    computer: serving({
      "/computer/state": {
        enabled: true,
        tasks: [{ id: "t", text: PRIVATE, result: PRIVATE }],
        log: [step("a", "waiting"), step("b", "done", { allowed: "standing permission" })],
      },
    }),
  });
  const data = await look(app);
  assert.deepEqual(Object.fromEntries(data.items.map(({ key, kind, state }) => [key, `${kind} ${state}`])), {
    "workspace:ran:approval": "approval done",
    "workspace:ran:result": "action attention",
    "workspace:cut:approval": "approval done",
    "workspace:cut:result": "action attention",
    "workspace:never:approval": "approval attention",
    "workspace:refused:approval": "approval ended",
    "computer:a:approval": "approval waiting",
    "computer:b:approval": "action done",
  });
  assert.equal(evidenceValue(find(data, "workspace:ran:result"), "Exit code"), 3);
  assert.equal(evidenceValue(find(data, "computer:b:approval"), "Allowed by"), "standing permission");
});

// ---- Notices and specialists ----

test("notices, alerts and specialists say what is recorded and leave out what they were about", async (t) => {
  const { app, seed } = await start(t, { notify, specialists });
  const nudge: Nudge = {
    id: `channel:gmail:${PRIVATE}`,
    title: PRIVATE,
    detail: PRIVATE,
    source: PRIVATE,
    category: "email",
    url: `https://example.com/${PRIVATE}`,
    observedAt: NOW - 5_000,
    text: PRIVATE,
    sentAt: NOW - 4_000,
    submissionId: 41 as Nudge["submissionId"],
    entryId: 42 as NonNullable<Nudge["entryId"]>,
  };
  const delivery: Delivery = {
    id: "d",
    kind: "approval",
    status: "unknown",
    createdAt: NOW - 3_000,
    queuedAt: NOW - 3_000,
    attempts: 1,
    triesLeft: 7,
    lastAttemptAt: NOW - 2_500,
    error: PRIVATE,
  };
  const assignment = (id: string, more: Partial<Assignment>): Assignment => ({
    id,
    role: "research",
    task: PRIVATE,
    brief: PRIVATE,
    access: "web",
    status: "done",
    result: PRIVATE,
    at: NOW - 2_000,
    starts: 1,
    webCalls: 4,
    sources: [`https://example.com/${PRIVATE}`],
    ...more,
  });
  await seed(async (tx) => {
    (await tx.doc(Feedback)).nudges.push(nudge);
    (await tx.doc(Outbox)).deliveries.push(delivery);
    const { jobs } = await tx.doc(Jobs);
    jobs.done = assignment("done", {});
    // Its call is gone, so it cannot be at work, whatever its record says.
    jobs.lost = assignment("lost", { status: "running", at: NOW - 1_000 });
  });
  const data = await look(app);
  assert.deepEqual(keysOf(data), ["specialists:lost", "specialists:done", "alerts:d", "notices:41"]);

  const [lost, done, alert, notice] = data.items as [Entry, Entry, Entry, Entry];
  assert.deepEqual([lost.status, lost.state], ["cancelled", "ended"]);
  assert.deepEqual([done.title, done.state], ["Research by a specialist", "done"]);
  assert.equal(evidenceValue(done, "Web requests"), 4);
  assert.deepEqual([alert.kind, alert.state], ["notice", "attention"]);
  assert.match(alert.summary, /may or may not have arrived/);
  assert.deepEqual([notice.title, notice.origin.by], ["Message to you: Email", "zorro"]);
  assert.deepEqual(notice.links[0], {
    type: "page",
    label: "The message",
    href: "/#thread/main/message/42",
  });
});

test("a specialist that has not begun is waiting, not at work", async (t) => {
  const item = { role: "review", status: "running", at: NOW, webCalls: 0, task: PRIVATE };
  const { app } = await start(t, {
    specialists: serving({
      "/specialists": {
        items: [
          { ...item, id: "queued", starts: 0 },
          { ...item, id: "begun", starts: 1 },
        ],
      },
    }),
  });
  const data = await look(app);
  assert.equal(find(data, "specialists:queued").state, "waiting");
  assert.equal(find(data, "specialists:begun").state, "active");
});

// ---- Filters and pages ----

test("filters combine, and pages neither repeat nor skip while entries are added", async (t) => {
  const { app, seed } = await start(t);
  await seed(async (tx) => {
    const { runs } = await tx.doc(History);
    // Three at each moment, so that pages end between entries of the same time.
    for (let i = 0; i < 12; i++)
      runs.push(
        run(String.fromCharCode(97 + i), NOW - HOUR + Math.floor(i / 3) * 1_000, {
          outcome: i % 2 ? "failed" : "done",
        }),
      );
  });
  const everything = keysOf(await look(app));
  assert.equal(everything.length, 12);

  const seen: string[] = [];
  let next: string | undefined;
  let pages = 0;
  do {
    const data = await look(app, `?limit=5${next ? `&cursor=${encodeURIComponent(next)}` : ""}`);
    seen.push(...keysOf(data));
    assert.equal(data.total, 12 + pages);
    next = data.next;
    pages++;
    await seed(async (tx) => {
      (await tx.doc(History)).runs.push(run(`new${pages}`, NOW + pages));
    });
  } while (next);
  assert.deepEqual(seen, everything);
  assert.equal(pages, 3);

  const failed = await look(app, "?kind=job,notice&state=attention&source=jobs");
  assert.equal(failed.total, 6);
  assert.ok(failed.items.every(({ status }) => status === "failed"));
  assert.equal((await look(app, "?kind=approval")).total, 0);
  assert.equal((await look(app, `?from=${NOW - HOUR + 1_000}&to=${NOW - HOUR + 2_000}`)).total, 6);
  assert.deepEqual(keysOf(await look(app, "?key=jobs:run:a")), ["jobs:run:a"]);
  assert.equal((await look(app, "?limit=100")).next, undefined);
});

test("a wrong filter is refused instead of ignored", async (t) => {
  const { app } = await start(t);
  for (const query of [
    "kind=email",
    "kind=",
    "state=done,open",
    "source=mail",
    "from=yesterday",
    "to=-1",
    "key=",
    "cursor=12",
    "limit=0",
    "limit=101",
    "limit=ten",
    "limit=1&limit=2",
    "status=done",
  ]) {
    const response = await get(app, `/activity/data?${query}`);
    assert.equal(response.status, 400, query);
    assert.ok(((await response.json()) as { error: string }).error, query);
  }
});

// ---- What cannot be read ----

test("a source that is off, missing, failing or stuck is named and does not hide the others", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { app, seed } = await start(
    t,
    {
      notify: serving({ "/notify/deliveries": () => new Response(PRIVATE, { status: 500 }) }),
      actions: serving({
        "/actions": () => {
          throw new Error(PRIVATE);
        },
      }),
      workspace: serving({ "/workspace/activity": { commands: { enabled: false, runs: [] } } }),
      computer: serving({ "/computer/state": () => new Promise(() => {}) }),
    },
    { settings: { proactive: false }, patience: 100 },
  );
  await seed(async (tx) => {
    (await tx.doc(History)).runs.push(run("kept", NOW));
    // From when the plugin was still on.
    (await tx.doc(Feedback)).nudges.push({
      id: "old",
      title: PRIVATE,
      detail: PRIVATE,
      source: "conversation",
      category: "conversation",
      observedAt: NOW,
      text: PRIVATE,
      sentAt: NOW,
      submissionId: 1 as Nudge["submissionId"],
    });
  });
  const data = await look(app);
  assert.deepEqual(statesOf(data), {
    jobs: "on",
    notices: "off",
    alerts: "error",
    specialists: "missing",
    actions: "error",
    connections: "on",
    workspace: "off",
    computer: "error",
    machines: "missing",
  });
  assert.equal(data.complete, false);
  assert.deepEqual(keysOf(data), ["jobs:run:kept"]);

  await look(app);
  const logged = log.mock.calls.map((call) => String(call.arguments[0]));
  assert.equal(logged.filter((line) => line.includes("could not read actions")).length, 1);
  assert.equal(logged.join("\n").includes(PRIVATE), false);
});

test("sources that are only switched off or not there leave the answer complete", async (t) => {
  const { app } = await start(t, {}, { settings: { schedule: false, connections: false, actions: false } });
  const data = await look(app);
  assert.equal(data.complete, true);
  const { jobs, connections, actions, specialists: work } = statesOf(data);
  assert.deepEqual([jobs, connections, actions, work], ["off", "off", "off", "missing"]);
});

test("a record without a time, or with a status it does not know, is not dressed up", async (t) => {
  t.mock.method(console, "log", () => {});
  const item = { id: "x", role: "poetry", starts: 1, webCalls: 0 };
  const { app } = await start(t, {
    specialists: serving({ "/specialists": { items: [{ ...item, status: "paused", at: NOW }] } }),
    notify: serving({
      "/notify/deliveries": { deliveries: [{ id: "y", kind: "chat", status: "sent", attempts: 1 }] },
    }),
  });
  const data = await look(app);
  assert.equal(statesOf(data).alerts, "error");
  const [entry] = data.items as [Entry];
  assert.deepEqual([entry.title, entry.status], ["Work by a specialist", "paused"]);
  assert.match(entry.summary, /does not know this status/);
});

// ---- The page ----

test("the page is self-contained and allows only its own script", async (t) => {
  const { app } = await start(t);
  const response = await get(app, "/activity");
  assert.match(response.headers.get("content-type") ?? "", /^text\/html/);
  const html = await response.text();
  assert.match(html, /<a href="\/">/);
  assert.match(html, /name="viewport"/);
  assert.doesNotMatch(html, /https?:\/\/|innerHTML/);
  const script = /<script>([\s\S]*)<\/script>/.exec(html)?.[1] ?? "";
  assert.match(script, /\/activity\/data/);
  assert.doesNotThrow(() => new Script(script));
  const hash = createHash("sha256").update(script).digest("base64");
  assert.ok(response.headers.get("content-security-policy")?.includes(`'sha256-${hash}'`));
  assert.equal((await post(app, "/activity/data", {})).status, 404);
});
