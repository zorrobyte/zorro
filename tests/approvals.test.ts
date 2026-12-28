/** The approval inbox: what it reads from the four plugins that ask, where decisions go, and how the client shows it. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { defineTask, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { clientRoutes } from "../app/assets.ts";
import { createActionsPlugin } from "../plugins/actions/index.ts";
import type { Action } from "../plugins/actions/types.ts";
import { createApprovalsPlugin } from "../plugins/approvals/index.ts";
import type { Item } from "../plugins/approvals/sources.ts";
import type { Browser } from "../plugins/computer/browser.ts";
import { createComputerPlugin } from "../plugins/computer/index.ts";
import { createConnectionsPlugin } from "../plugins/connections/index.ts";
import workspace from "../plugins/workspace/index.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin, PluginParts } from "../src/plugin.ts";

process.env.COMPOSIO_API_KEY = "fixture-composio-key";

type App = Awaited<ReturnType<typeof openZorro>>;
type Handler = NonNullable<PluginParts["routes"]>[string];
type Data = {
  sources: { id: string; name: string; state: string; links: { label: string; href: string }[] }[];
  items: Item[];
};

const NOW = Date.now();
const HOUR = 3_600_000;

/** A backend on a temporary home, with the inbox beside `plugins`. */
async function start(
  t: TestContext,
  plugins: Record<string, Plugin>,
  {
    settings = {},
    patience,
    clock,
  }: { settings?: Config["plugins"]; patience?: number; clock?: () => number } = {},
) {
  const home = mkdtempSync(join(tmpdir(), "zorro-approvals-"));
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
  const parts: Record<string, PluginParts> = {};
  const routes: Record<string, Handler> = {};
  const watched = Object.fromEntries(
    Object.entries(plugins).map(([name, plugin]): [string, Plugin] => [
      name,
      async (zorro, options) => {
        const made = await plugin(zorro, options);
        parts[name] = made;
        Object.assign(routes, made.routes);
        return made;
      },
    ]),
  );
  /** Which routes the inbox read. */
  const read: string[] = [];
  const approvals = createApprovalsPlugin({
    patience,
    clock,
    get: (path) => {
      read.push(path);
      return routes[`GET ${path}`]?.(new Request(`http://localhost${path}`));
    },
  });
  const app = await openZorro({ config, home, models, persona: "test", plugins: { ...watched, approvals } });
  t.after(async () => {
    await app.close();
    rmSync(home, { recursive: true, force: true });
  });
  return { app, parts, read, faux };
}

const ask = (app: App, path: string, body?: unknown) =>
  app.fetch(
    new Request(
      `http://localhost${path}`,
      body === undefined
        ? {}
        : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
    ),
  );
async function dataOf(app: App): Promise<Data> {
  const response = await ask(app, "/approvals/data");
  assert.equal(response.status, 200);
  return response.json();
}
const statesOf = ({ sources }: Data) => Object.fromEntries(sources.map(({ id, state }) => [id, state]));
const press = (app: App, item: Item, label: string) => {
  const found = item.decisions.find((decision) => decision.label === label);
  assert.ok(found, `${item.key} offers ${item.decisions.map((decision) => decision.label).join(", ")}`);
  return ask(app, found.path, found.body);
};
async function until<T>(look: () => Promise<T | undefined | false>): Promise<T> {
  for (const end = Date.now() + 8_000; Date.now() < end; await delay(10)) {
    const found = await look();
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

const action = (id: string, more: object = {}) => ({
  id,
  kind: "email_send",
  args: { to: "ann@example.com", subject: "Lunch", body: "Noon?" },
  scope: "ann@example.com",
  summary: "Send “Lunch” to ann@example.com",
  status: "pending",
  connector: "local",
  createdAt: NOW - 4_000,
  updatedAt: NOW - 4_000,
  expiresAt: NOW + HOUR,
  why: "You asked for it",
  origin: { attended: true, task: "request:1", source: "owner", text: "Ask Ann to lunch" },
  ...more,
});
const actionsView = (...actions: object[]) => ({
  actions,
  capabilities: [{ kind: "email_send", connector: "local", available: true }],
  settings: { pendingHours: 24 },
});
const appRequest = (id: string, more: object = {}) => ({
  id,
  slug: "GMAIL_SEND_EMAIL",
  name: "Send email",
  toolkit: "gmail",
  account: "ca_first",
  createdAt: NOW - 3_000,
  expiresAt: NOW + HOUR,
  ...more,
});
const details = (id: string) => ({
  ...appRequest(id),
  status: "pending",
  digest: `digest-of-${id}`,
  payload: '{"to":"bob@example.com"}',
});
const commandsView = (enabled: boolean, ...runs: object[]) => ({
  trash: [],
  events: [],
  commands: { enabled, timeoutSeconds: enabled ? 60 : null, runs },
});
const command = (id: string, more: object = {}) => ({
  id,
  command: "ls -la",
  reason: "See what is there",
  status: "pending",
  createdAt: NOW - 2_000,
  updatedAt: NOW - 2_000,
  ...more,
});
const computerView = (id: string, more: object = {}) => ({
  enabled: true,
  pending: {
    id,
    kind: "approval",
    summary: "Open shop.example.com",
    site: "https://shop.example.com",
    detail: "https://shop.example.com/",
    reason: "To find the price",
    standing: true,
    expiresAt: NOW + HOUR,
    ...more,
  },
  tasks: [{ id: "t1", text: "Find the price of the mug" }],
  log: [{ id, at: NOW - 1_000, taskId: "t1", kind: "navigate", summary: "Open", status: "waiting" }],
});

test("four sources with the same id stay apart, and each decision goes to the plugin that asked", async (t) => {
  const got: { path: string; body: unknown }[] = [];
  const deciding = (path: string, answers: Record<string, unknown>): Plugin => {
    const reads = serving(answers);
    return async (zorro, options) => ({
      routes: {
        ...(await reads(zorro, options)).routes,
        [`POST ${path}`]: async (request) => {
          got.push({ path, body: await request.json() });
          return Response.json({ ok: true });
        },
      },
    });
  };
  const { app } = await start(t, {
    actions: deciding("/actions/decide", { "/actions": actionsView(action("same")) }),
    connections: deciding("/connections/decide", {
      "/connections/requests": { requests: [appRequest("same")] },
      "/connections/state": { requests: [details("same")] },
    }),
    workspace: deciding("/workspace/commands/decide", {
      "/workspace/activity": commandsView(true, command("same")),
    }),
    computer: deciding("/computer/decide", { "/computer/state": computerView("same") }),
  });

  const data = await dataOf(app);
  assert.deepEqual(statesOf(data), {
    actions: "on",
    connections: "on",
    workspace: "on",
    computer: "on",
    machines: "missing",
  });
  // Oldest first.
  assert.deepEqual(
    data.items.map(({ key }) => key),
    ["actions:same", "connections:same", "workspace:same", "computer:same"],
  );
  const [local, remote, shell, step] = data.items as [Item, Item, Item, Item];
  // These two plugins rely on the approval inbox to register their alert sources.
  // A shared id must not suppress a second notification or expose payloads to the phone.
  assert.deepEqual(await app.zorro.services.pendingApprovals!(), [
    { id: "workspace:same", createdAt: NOW - 2_000 },
    { id: "computer:same", createdAt: NOW - 1_000 },
  ]);

  assert.match(local.consequence, /Sends this email to ann@example\.com\. It cannot be taken back/);
  assert.deepEqual([local.origin, local.quote], ["From your request", "Ask Ann to lunch"]);
  assert.deepEqual([local.createdAt, local.expiresAt], [NOW - 4_000, NOW + HOUR]);
  assert.match(remote.consequence, /GMAIL_SEND_EMAIL once in gmail/);
  assert.deepEqual(remote.fields, [
    ["Account", "ca_first"],
    ["Arguments", '{\n  "to": "bob@example.com"\n}'],
  ]);
  assert.match(shell.consequence, /own system user, for at most 60 seconds.*not a sandbox/);
  assert.deepEqual(shell.fields, [["Command", "ls -la"]]);
  assert.equal(shell.expiresAt, NOW - 2_000 + 24 * HOUR);
  assert.deepEqual([step.quote, step.createdAt], ["Find the price of the mug", NOW - 1_000]);
  assert.deepEqual(
    data.sources.flatMap(({ links }) => links.map(({ href }) => href)),
    ["/desk#actions", "/desk#permissions", "/connections", "/workspace", "/computer", "/machines"],
  );

  for (const [item, label, path, body] of [
    [local, "Approve once", "/actions/decide", { id: "same", decision: "approve" }],
    [remote, "Deny", "/connections/decide", { id: "same", digest: "digest-of-same", decision: "deny" }],
    [shell, "Run once as my user", "/workspace/commands/decide", { id: "same", decision: "approve" }],
    [step, "Approve this step", "/computer/decide", { id: "same", decision: "once" }],
    [step, "Allow on this site for this task", "/computer/decide", { id: "same", decision: "task" }],
  ] as const) {
    assert.equal((await press(app, item, label)).status, 200);
    assert.deepEqual(got.at(-1), { path, body });
  }
  assert.equal(got.length, 5);
});

test("what is expired, settled or already running is not offered", async (t) => {
  const { app } = await start(t, {
    actions: serving({
      "/actions": actionsView(
        action("late", { expiresAt: NOW - 1 }),
        // Saved by an earlier version, without an expiry of its own.
        action("old", { expiresAt: undefined, createdAt: NOW - 25 * HOUR }),
        ...["expired", "approved", "running", "succeeded", "denied"].map((status) =>
          action(status, { status }),
        ),
      ),
    }),
    connections: serving({
      "/connections/requests": { requests: [appRequest("late", { expiresAt: NOW - 1 })] },
    }),
    workspace: serving({
      "/workspace/activity": commandsView(
        true,
        command("late", { status: "expired" }),
        command("done", { status: "succeeded" }),
      ),
    }),
    computer: serving({ "/computer/state": computerView("late", { expiresAt: NOW - 1 }) }),
    machines: serving({
      "/machines/requests": {
        enabled: true,
        runs: [
          { id: "late", status: "pending", expiresAt: new Date(NOW).toISOString() },
          ...["approved", "expired", "running", "succeeded", "blocked", "uncertain"].map((status) => ({
            status,
          })),
        ],
      },
    }),
  });
  const data = await dataOf(app);
  assert.deepEqual(data.items, []);
  assert.deepEqual([...new Set(Object.values(statesOf(data)))], ["on"]);
});

test("a source that is missing, off, failing or stuck does not hide the others or say why", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const secret = "sk-very-secret";
  const { app } = await start(
    t,
    {
      connections: serving({
        "/connections/requests": () => {
          throw new Error(`Composio refused ${secret}`);
        },
      }),
      workspace: serving({ "/workspace/activity": commandsView(false, command("left")) }),
      computer: serving({ "/computer/state": computerView("c") }),
    },
    { patience: 200 },
  );
  const response = await ask(app, "/approvals/data");
  const text = await response.text();
  const data = JSON.parse(text) as Data;
  assert.deepEqual(statesOf(data), {
    actions: "missing",
    connections: "error",
    workspace: "off",
    computer: "on",
    machines: "missing",
  });
  assert.deepEqual(
    data.items.map(({ key }) => key),
    ["computer:c"],
  );
  await dataOf(app);
  const logged = log.mock.calls.map((call) => String(call.arguments[0]));
  assert.equal(logged.filter((line) => line.includes("could not read connections")).length, 1);
  assert.doesNotMatch(text + logged.join("\n"), new RegExp(secret));

  const others = await start(
    t,
    {
      actions: serving({ "/actions": () => new Promise(() => {}) }),
      connections: serving({ "/connections/requests": () => new Response(secret, { status: 500 }) }),
      workspace: serving({ "/workspace/activity": { surprise: secret } }),
      computer: serving({ "/computer/state": { enabled: false, problem: secret } }),
    },
    { patience: 50 },
  );
  const second = await dataOf(others.app);
  assert.deepEqual(statesOf(second), {
    actions: "error",
    connections: "error",
    workspace: "error",
    computer: "off",
    machines: "missing",
  });
  assert.doesNotMatch(JSON.stringify(second), new RegExp(secret));
});

test("without a way to read other plugins, every source says it could not be checked", async (t) => {
  t.mock.method(console, "log", () => {});
  const { app } = await start(t, {});
  const bare = { ...app.zorro, get: undefined, services: {}, log: () => {} } as unknown as typeof app.zorro;
  const { routes } = await createApprovalsPlugin()(bare, {});
  const data: Data = await (
    await routes!["GET /approvals/data"]!(new Request("http://localhost/approvals/data"))
  ).json();
  assert.deepEqual([...new Set(Object.values(statesOf(data)))], ["error"]);
  assert.deepEqual(data.items, []);
});

test("app requests are read in full rarely, and without their contents they cannot be decided here", async (t) => {
  const MINUTE = 60_000;
  let now = NOW;
  const requests = [appRequest("a")];
  const complete = () => Response.json({ requests: requests.map(({ id }) => details(id)) });
  let answer: () => Response | Promise<Response> = () => new Response(null, { status: 502 });
  const { app, read } = await start(
    t,
    {
      connections: serving({
        "/connections/requests": () => Response.json({ requests }),
        "/connections/state": () => answer(),
      }),
    },
    { clock: () => now },
  );
  const full = () => read.filter((path) => path === "/connections/state").length;
  const first = async () => (await dataOf(app)).items[0]!;

  const unknown = await first();
  assert.deepEqual(unknown.decisions, []);
  assert.equal(unknown.href, "/connections#request-a");
  assert.match(unknown.consequence, /could not be loaded/);
  answer = complete;
  assert.deepEqual((await first()).decisions, []);
  assert.equal(full(), 1, "a failure is not followed by a new try at every look");

  now += MINUTE;
  answer = () => Response.json({ requests: [{ ...details("a"), digest: undefined }] });
  assert.deepEqual((await first()).decisions, [], "a payload without its digest is not enough");
  now += MINUTE;
  answer = complete;
  assert.equal((await first()).decisions[0]!.body.digest, "digest-of-a");
  await first();
  assert.equal(full(), 3, "the known request is not read again");
  requests.push(appRequest("b"));
  assert.equal((await dataOf(app)).items.length, 2);
  assert.equal(full(), 4, "a new request does not wait for the pause");

  now += 10 * MINUTE;
  await dataOf(app);
  assert.equal(full(), 5, "contents are kept only for a while");

  const slow = Promise.withResolvers<Response>();
  answer = () => slow.promise;
  requests.push(appRequest("c"));
  const looks = [dataOf(app), dataOf(app)];
  await until(async () => full() === 6);
  slow.resolve(complete());
  for (const { items } of await Promise.all(looks))
    assert.deepEqual(
      items.map(({ decisions }) => decisions.length),
      [2, 2, 2],
    );
  assert.equal(full(), 6, "looks at the same time share one read");
});

test("a changed connector and a question in the browser leave only what is possible", async (t) => {
  const { app } = await start(t, {
    actions: serving({ "/actions": { ...actionsView(action("a")), capabilities: [] } }),
    computer: serving({ "/computer/state": computerView("q", { kind: "question", summary: "Which mug?" }) }),
  });
  const [changed, question] = (await dataOf(app)).items as [Item, Item];
  assert.deepEqual(
    changed.decisions.map(({ label }) => label),
    ["Deny"],
  );
  assert.match(changed.consequence, /only be declined/);
  assert.deepEqual(question.decisions, []);
  assert.equal(question.href, "/computer");
  assert.deepEqual(await app.zorro.services.pendingApprovals!(), []);
});

test("expired, disabled and decided browser and workspace steps leave no alert", async (t) => {
  const { app } = await start(t, {
    workspace: serving({
      "/workspace/activity": commandsView(
        true,
        command("closed", { status: "denied" }),
        command("old", { status: "expired" }),
      ),
    }),
    computer: serving({ "/computer/state": computerView("gone", { expiresAt: NOW - 1 }) }),
  });
  assert.deepEqual(await app.zorro.services.pendingApprovals!(), []);
});

// ---- The real plugins, with fakes only for what lies outside Zorro ----

const placeholder = defineTask({
  name: "test.approvals-call",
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

/** A browser that only lists what reached it. */
function fakeBrowser(done: string[]): Browser {
  let url = "about:blank";
  return {
    url: () => url,
    title: async () => "",
    navigate: async (to) => {
      done.push(to);
      url = to;
    },
    inspect: async () => ({ url, title: "", text: "", targets: [], more: false, captcha: false }),
    target: async () => undefined,
    click: async () => {},
    type: async () => {},
    download: () => Promise.reject(new Error("Not here")),
    screenshot: async () => Buffer.from("picture"),
    input: async () => {},
    importCookies: async () => 0,
    notes: () => [],
    save: async () => {},
    close: async () => {},
  };
}

test("the real plugins list, decide and refuse through the inbox", {
  // Workspace commands do not run on Windows or as root.
  skip: process.platform === "win32" || process.getuid?.() === 0,
  timeout: 30_000,
}, async (t) => {
  const ran: Action[] = [];
  const sent: unknown[] = [];
  const visited: string[] = [];
  const finish = Promise.withResolvers<void>();
  const { app, parts, faux } = await start(
    t,
    {
      actions: createActionsPlugin({
        available: () => true,
        execute: async (performed, signal) => {
          ran.push(performed);
          // So that closing does not wait for a test that failed halfway.
          signal.addEventListener("abort", () => finish.resolve());
          await finish.promise;
          return { status: "failed", error: "Mail is not set up." };
        },
      }),
      connections: createConnectionsPlugin(() => ({
        connections: async (toolkits) =>
          toolkits.map((toolkit) => ({ toolkit, name: toolkit, connected: true, account: "ca_first" })),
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
        execute: async (_slug, args) => {
          sent.push(args);
          return { status: "succeeded", data: {} };
        },
      })),
      workspace,
      computer: createComputerPlugin(async () => fakeBrowser(visited)),
    },
    {
      settings: {
        connections: { userId: "owner-1", toolkits: ["gmail"] },
        workspace: { commands: { enabled: true } },
        computer: { enabled: true, executable: "/opt/chromium/chrome" },
      },
    },
  );

  const call = (name: string, input: Parameters<typeof fauxToolCall>[1]) =>
    fauxAssistantMessage(fauxToolCall(name, input), { stopReason: "toolUse" });
  const chat = [call("browser_task", { task: "Look at the shop." }), fauxAssistantMessage("On it.")];
  const worker = [call("browser_navigate", { url: "https://shop.example.com/", why: "To look" })];
  faux.setResponses(
    Array.from({ length: 40 }, () => (context: unknown) => {
      // Only the conversation that works in the browser is offered this tool.
      const script = JSON.stringify(context).includes('"browser_navigate"') ? worker : chat;
      return script.shift() ?? fauxAssistantMessage("Nothing more.");
    }),
  );

  const email = { to: "test@example.com", subject: "Test", body: "Only simulated." };
  await use(app, parts.actions!, "email_send", { ...email, why: "A test" });
  await use(app, parts.connections!, "connection_run", { tool: "GMAIL_SEND_EMAIL", arguments: email });
  await use(app, parts.workspace!, "workspace_run", { command: "exit 1", reason: "A test" });
  const { main, ctx, message } = app.zorro;
  await (await main.submit(message("Look at the shop.", "owner"), ctx)).wait(ctx);

  const items = await until(async () => {
    const found = (await dataOf(app)).items;
    return found.length === 4 && new Map(found.map((item) => [item.source, item]));
  });
  assert.equal(items.get("computer")!.quote, "Look at the shop.");
  const alerts = await app.zorro.services.pendingApprovals!();
  assert.equal(alerts.length, 4);
  for (const source of ["workspace", "computer"] as const) {
    const requested = items.get(source)!;
    assert.ok(alerts.some(({ id, createdAt }) => id === requested.key && createdAt === requested.createdAt));
  }
  assert.deepEqual([ran, sent, visited], [[], [], []]);

  const local = items.get("actions")!;
  assert.equal((await press(app, local, "Approve once")).status, 200);
  await until(async () => ran.length > 0);
  // It is running, and will fail. Nothing in the inbox may call it done.
  const meanwhile = await dataOf(app);
  assert.ok(!meanwhile.items.some(({ source }) => source === "actions"));
  assert.doesNotMatch(JSON.stringify(meanwhile), /succeeded|completed|\bdone\b/i);
  assert.equal((await press(app, local, "Approve once")).status, 409);
  finish.resolve();
  await until(async () => {
    const { actions } = (await (await ask(app, "/actions")).json()) as { actions: { status: string }[] };
    return actions[0]!.status === "failed";
  });
  assert.equal(ran.length, 1);

  assert.equal((await press(app, items.get("connections")!, "Approve once")).status, 200);
  await until(async () => sent.length > 0);
  assert.deepEqual(sent, [email]);
  assert.equal((await press(app, items.get("workspace")!, "Deny")).status, 200);
  assert.equal((await press(app, items.get("workspace")!, "Run once as my user")).status, 409);
  assert.equal((await press(app, items.get("computer")!, "Deny")).status, 200);
  assert.equal((await press(app, items.get("computer")!, "Approve this step")).status, 409);
  assert.deepEqual(visited, []);
  assert.deepEqual((await dataOf(app)).items, []);
  assert.deepEqual(await app.zorro.services.pendingApprovals!(), []);
});

test("the page allows only the client's script and can be asked for without running anything", async (t) => {
  const { app, read, parts } = await start(t, {});
  const response = await ask(app, "/approvals");
  assert.match(response.headers.get("content-type")!, /text\/html/);
  assert.match(response.headers.get("content-security-policy")!, /default-src 'none'; script-src 'self';/);
  const html = await response.text();
  assert.match(html, /<a href="\/">/);
  assert.doesNotMatch(html, /(src|href)="(https?:)?\/\/|<script>/);
  const routes = clientRoutes();
  for (const [, path] of html.matchAll(/(?:src|href)="(\/[\w.]+)"/g))
    if (/\.\w+$/.test(path!)) assert.ok(`GET ${path}` in routes, path);
  const head = await app.fetch(new Request("http://localhost/approvals/data", { method: "HEAD" }));
  assert.equal(head.status, 200);
  assert.deepEqual([read, parts], [[], {}]);
  assert.equal((await ask(app, "/approvals", {})).status, 404);
});

// ---- The client, on a small stand-in for the browser ----

const PUBLIC = join(import.meta.dirname, "../app/public");
const script = readFileSync(join(PUBLIC, "approvals.js"), "utf8");
const chatPage = readFileSync(join(PUBLIC, "page.html"), "utf8");

type Doc = { activeElement: Element };

/** Just enough of an element. Setting markup is an error: everything must arrive as text. */
class Element {
  [property: string]: unknown;
  readonly tag: string;
  readonly doc: Doc;
  parent: Element | undefined;
  childNodes: (Element | string)[] = [];
  attributes = new Map<string, string>();
  hidden = false;
  disabled = false;
  open = false;
  href = "";
  constructor(tag: string, doc: Doc) {
    this.tag = tag;
    this.doc = doc;
  }
  set innerHTML(_: string) {
    throw new Error("The inbox must not set markup");
  }
  get textContent(): string {
    return this.childNodes.map((node) => (typeof node === "string" ? node : node.textContent)).join(" ");
  }
  set textContent(text: string) {
    this.childNodes = text ? [text] : [];
  }
  get children(): Element[] {
    return this.childNodes.filter((node) => typeof node !== "string");
  }
  get firstElementChild(): Element | null {
    return this.children[0] ?? null;
  }
  get nextElementSibling(): Element | null {
    const siblings = this.parent?.children ?? [];
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }
  append(...nodes: (Element | string)[]) {
    for (const node of nodes)
      if (typeof node === "string") this.childNodes.push(node);
      else this.insertBefore(node, null);
  }
  insertBefore(node: Element, at: Element | null) {
    node.remove();
    node.parent = this;
    this.childNodes.splice(at ? this.childNodes.indexOf(at) : this.childNodes.length, 0, node);
  }
  replaceChildren(...nodes: (Element | string)[]) {
    for (const child of this.children) child.remove();
    this.childNodes = [];
    this.append(...nodes);
  }
  remove() {
    if (!this.parent) return;
    // As in a browser, an element that leaves the page loses the focus.
    if (this.contains(this.doc.activeElement)) this.doc.activeElement = this.root();
    this.parent.childNodes = this.parent.childNodes.filter((node) => node !== this);
    this.parent = undefined;
  }
  root(): Element {
    return this.parent ? this.parent.root() : this;
  }
  contains(other: Element | undefined): boolean {
    return other !== undefined && (other === this || this.contains(other.parent));
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  focus() {
    this.doc.activeElement = this;
  }
  all(tag: string): Element[] {
    return this.children.flatMap((child) => [...(child.tag === tag ? [child] : []), ...child.all(tag)]);
  }
  querySelectorAll(tag: string) {
    return this.all(tag);
  }
}

type Answer = (path: string, init?: RequestInit) => Response | Promise<Response>;

/** Runs approvals.js on the chat page or the inbox. Timers wait until the test runs them. */
async function client(where: "approval-cards" | "approval-inbox", answer: Answer) {
  const doc = {} as Doc;
  const body = new Element("body", doc);
  const head = new Element("head", doc);
  doc.activeElement = body;
  const root = new Element("section", doc);
  root.hidden = where === "approval-cards";
  body.append(root);
  const listeners = new Map<string, (event: object) => void>();
  const timers = new Map<number, { run: () => void; ms: number }>();
  let made = 0;
  const asked: { path: string; body?: unknown }[] = [];
  const document = {
    head,
    body,
    hidden: false,
    get activeElement() {
      return doc.activeElement;
    },
    getElementById: (id: string) => (id === where ? root : null),
    createElement: (tag: string) => new Element(tag, doc),
    addEventListener: (type: string, listener: (event: object) => void) => void listeners.set(type, listener),
  };
  /** What nav.js could read at each announcement. */
  const told: object[] = [];
  const window: Record<string, unknown> = {
    addEventListener: document.addEventListener,
    dispatchEvent: ({ type }: Event) => {
      assert.equal(type, "zorro-approvals");
      told.push({ ...(window.zorroApprovals as object) });
    },
  };
  runInNewContext(script, {
    document,
    window,
    CustomEvent,
    AbortSignal,
    setTimeout: (run: () => void, ms: number) => {
      timers.set(++made, { run, ms });
      return made;
    },
    clearTimeout: (id: number) => void timers.delete(id),
    fetch: async (path: string, init?: RequestInit) => {
      asked.push({ path, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
      return answer(path, init);
    },
  });
  await delay(20);
  return {
    root,
    body,
    doc,
    asked,
    told,
    looks: () => asked.filter(({ path }) => path === "/approvals/data").length,
    /** How long each waiting timer waits. */
    waits: () => [...timers.values()].map(({ ms }) => ms),
    cards: () => root.all("details"),
    button: (label: string) => {
      const found = root.all("button").find(({ textContent }) => textContent === label);
      assert.ok(found, `There is no ${label} in: ${root.textContent}`);
      return found;
    },
    async tick() {
      for (const [id, { run }] of [...timers]) {
        timers.delete(id);
        run();
      }
      await delay(20);
    },
    async press(found: Element) {
      found.focus();
      (found.onclick as () => void)();
      await delay(20);
    },
    async show(visible: boolean) {
      document.hidden = !visible;
      listeners.get("visibilitychange")!({});
      await delay(20);
    },
  };
}

const card = (key: string, more: Partial<Item> = {}): Item => ({
  key,
  source: key.split(":")[0] as Item["source"],
  id: key.split(":")[1]!,
  title: `Title ${key}`,
  consequence: "Does one thing.",
  origin: "From your request",
  fields: [["To", "<b>ann</b>"]],
  createdAt: NOW,
  expiresAt: NOW + HOUR,
  decisions: [
    {
      label: "Approve once",
      approves: true,
      path: "/actions/decide",
      body: { id: key, decision: "approve" },
    },
    { label: "Deny", approves: false, path: "/actions/decide", body: { id: key, decision: "deny" } },
  ],
  href: "/desk#actions/1",
  ...more,
});
const listing = (items: Item[], state = "on"): Data => ({
  sources: [
    { id: "actions", name: "Local actions", state, links: [{ label: "History", href: "/desk#actions" }] },
  ],
  items,
});

test("the chat shows folded cards and leaves the count of all requests to the line below them", async () => {
  let items: Item[] = [];
  const page = await client("approval-cards", () => Response.json(listing(items)));
  assert.equal(page.root.hidden, true, "nothing waits, so nothing shows");

  items = ["a", "b", "c", "d"].map((id) => card(`actions:${id}`));
  await page.tick();
  assert.equal(page.root.hidden, false);
  assert.equal(page.cards().length, 3);
  assert.ok(page.cards().every(({ open }) => !open));
  assert.deepEqual(page.told, [{ served: true, count: 4 }], "the one without a card counts too");
  // nav.js shows that number with a link to the page. The cards do not repeat either.
  assert.ok(page.root.all("a").every(({ href }) => href !== "/approvals"));
  assert.ok(page.root.all("a").every(({ textContent }) => !/\d/.test(textContent)));
  assert.equal(page.root.children[1]!.textContent, "");
  assert.match(page.root.textContent, /<b>ann<\/b>/, "text from the server stays text");
  assert.equal(
    page.root.all("button")[0]!.attributes.get("aria-label"),
    "Approve once: Title actions:a",
    "a button says what it is about",
  );

  // The cards come right after the conversation, and the line right after them.
  assert.match(
    chatPage,
    /<div id="log"[^\n]*\n[^\n]*id="latest"[^\n]*\n\s*<section id="approval-cards" [^>]*hidden><\/section>\n\s*<a id="waiting"/,
  );
});

test("the chat hands the count back when the inbox is off or can read nothing", async () => {
  let reply = () => Response.json(listing([card("actions:a")]));
  const page = await client("approval-cards", () => reply());
  reply = () => Response.json(listing([], "error"));
  await page.tick();
  reply = () => Response.json(listing([card("actions:b")]));
  await page.tick();
  reply = () => new Response(null, { status: 503 });
  await page.tick();
  assert.equal(page.told.length, 3, "a failed look says nothing about the count");
  reply = () => new Response(null, { status: 404 });
  await page.tick();
  assert.deepEqual(page.told, [
    { served: true, count: 1 },
    { served: false, count: 0 },
    { served: true, count: 1 },
    { served: false, count: 0 },
  ]);
  assert.deepEqual([page.root.hidden, page.waits()], [true, []]);
});

test("an approval is sent once, as offered, and is never called a result", async () => {
  let items = [card("actions:a"), card("actions:b")];
  const page = await client("approval-cards", (path) => {
    if (path !== "/approvals/data") items = items.slice(1);
    // What the plugin answers can already look finished. The page does not take its word for it.
    return Response.json(path === "/approvals/data" ? listing(items) : { status: "succeeded" });
  });
  const kept = page.cards()[1]!;
  kept.open = true;
  await page.press(page.button("Approve once"));
  assert.deepEqual(
    page.asked.filter(({ path }) => path === "/actions/decide"),
    [{ path: "/actions/decide", body: { id: "actions:a", decision: "approve" } }],
  );
  const note = page.root.children[0]!;
  assert.match(note.textContent, /Approved\. This is not the result yet/);
  assert.doesNotMatch(page.root.textContent, /succeeded|completed|\bdone\b/i);
  assert.deepEqual(
    note.all("a").map(({ href }) => href),
    ["/desk#actions/1", "/desk#actions"],
    "first the request itself, then the history",
  );
  assert.deepEqual(page.told.at(-1), { served: true, count: 1 }, "the count follows the decision at once");
  assert.equal(page.doc.activeElement, note, "the focus goes on from the message");
  assert.deepEqual(page.cards(), [kept], "the other card is still the same one");
  assert.equal(kept.open, true);

  await page.press(page.button("Deny"));
  assert.match(note.textContent, /Declined/);
  assert.equal(page.root.hidden, false, "the message can still be read");
});

test("a refused or lost decision says so and is not repeated", async () => {
  let reply: () => Response = () => Response.json({ error: "This request expired." }, { status: 409 });
  const page = await client("approval-inbox", (path) =>
    path === "/approvals/data" ? Response.json(listing([card("actions:a")])) : reply(),
  );
  assert.equal(page.cards()[0]!.open, true, "the page itself shows everything");
  await page.press(page.button("Approve once"));
  assert.match(page.root.textContent, /This request expired\./);
  assert.equal(page.button("Approve once").disabled, false);

  reply = () => {
    throw new Error("offline");
  };
  await page.press(page.button("Approve once"));
  assert.match(page.root.textContent, /Couldn’t confirm that your decision arrived/);
  await page.tick();
  assert.equal(page.asked.filter(({ path }) => path === "/actions/decide").length, 2);
});

test("it looks again only while the page is visible, and less often when that fails", async () => {
  let reply: () => Response = () => Response.json(listing([card("actions:a")]));
  const page = await client("approval-inbox", () => reply());
  assert.deepEqual([page.looks(), page.waits()], [1, [10_000]]);
  const first = page.cards()[0];
  await page.tick();
  assert.deepEqual([page.looks(), page.waits()], [2, [10_000]]);
  assert.equal(page.cards()[0], first, "an unchanged card is not drawn again");

  await page.show(false);
  assert.deepEqual([page.looks(), page.waits()], [2, []]);
  await page.show(true);
  assert.equal(page.looks(), 3);

  reply = () => new Response("Broken", { status: 503 });
  for (const wait of [20_000, 40_000, 80_000, 120_000, 120_000]) {
    await page.tick();
    assert.deepEqual(page.waits(), [wait]);
  }
  assert.match(page.root.textContent, /may be out of date/);
  assert.equal(page.cards().length, 1, "what was shown stays");

  reply = () => new Response("Not found", { status: 404 });
  await page.tick();
  assert.deepEqual([page.waits(), page.cards()], [[], []]);
  assert.match(page.root.textContent, /switched off/);
});

test("the inbox names a source it could not check instead of saying that nothing waits", async () => {
  const page = await client("approval-inbox", () => Response.json(listing([], "error")));
  assert.match(page.root.textContent, /Could not be checked: Local actions\. More may be waiting there\./);
  assert.doesNotMatch(page.root.textContent, /Nothing waits for you/);
  assert.ok(page.root.all("a").some(({ href }) => href === "/desk#actions"));

  const calm = await client("approval-inbox", () => Response.json(listing([])));
  assert.match(calm.root.textContent, /Nothing waits for you\./);
  const chat = await client("approval-cards", () => Response.json(listing([], "error")));
  assert.equal(chat.root.hidden, true);
});

test("workspace approval inbox displays isolated execution targets rather than host execution", async (t) => {
  const { app } = await start(t, {
    workspace: serving({
      "/workspace/activity": commandsView(
        true,
        { ...command("sandbox"), isolation: "bubblewrap" },
        { ...command("isolated"), isolation: "computer" },
      ),
    }),
  });
  const data = await dataOf(app);
  const sandbox = data.items.find((entry) => entry.id === "sandbox")!;
  const isolated = data.items.find((entry) => entry.id === "isolated")!;
  assert.match(sandbox.consequence, /Linux sandbox/);
  assert.match(isolated.consequence, /separate offline computer/);
  assert.match(isolated.consequence, /not the shared workspace or core data/);
  assert.ok(sandbox.decisions.some((entry) => entry.label === "Run once in the sandbox"));
  assert.ok(isolated.decisions.some((entry) => entry.label === "Run once in the dedicated computer"));
});
