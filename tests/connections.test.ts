import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { defineTask, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { createActionsPlugin } from "../plugins/actions/index.ts";
import type { AppTool, ConnectionsAdapter, Outcome, Settings } from "../plugins/connections/composio.ts";
import { createConnectionsPlugin, isReadOnly } from "../plugins/connections/index.ts";
import { loadConfig } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import { buildModels } from "../src/models.ts";
import type { Plugin, PluginParts } from "../src/plugin.ts";

const KEY = "fixture-composio-key";
process.env.COMPOSIO_API_KEY = KEY;

const tool = (slug: string, toolkit: string, ...tags: string[]): AppTool => ({
  slug,
  toolkit,
  name: slug.toLowerCase().replaceAll("_", " "),
  description: `Does ${slug}.`,
  tags,
  version: "20261201_00",
  input: { type: "object", properties: { to: { type: "string" } } },
});

type Call = { slug: string; args: Record<string, unknown>; account: string | undefined };

/** Composio as the plugin sees it, with everything a test may change. */
function fake() {
  const calls: Call[] = [];
  const accounts = new Map([["gmail", { id: "ca_first", status: "ACTIVE" }]]);
  const tools = [
    tool("GMAIL_FETCH_EMAILS", "gmail", "readOnlyHint"),
    tool("GMAIL_SEND_EMAIL", "gmail", "openWorldHint"),
    tool("GMAIL_DELETE_MESSAGE", "gmail", "readOnlyHint"),
    tool("GOOGLECALENDAR_EVENTS_LIST", "googlecalendar", "readOnlyHint"),
    tool("SLACK_LIST_CHANNELS", "slack", "readOnlyHint"),
    tool("COMPOSIO_REMOTE_BASH_TOOL", "gmail", "readOnlyHint"),
  ];
  const state = {
    calls,
    accounts,
    tools,
    settings: undefined as Settings | undefined,
    execute: async (_signal?: AbortSignal): Promise<Outcome> => ({
      status: "succeeded",
      data: { messages: ["Hello"] },
    }),
  };
  const adapter: ConnectionsAdapter = {
    connections: async (toolkits) =>
      toolkits.map((toolkit) => {
        const account = accounts.get(toolkit);
        return {
          toolkit,
          name: toolkit,
          connected: account?.status === "ACTIVE",
          ...(account ? { account: account.id, status: account.status } : {}),
        };
      }),
    authorize: async (toolkit) => `https://connect.example.test/${toolkit}`,
    disconnect: async (toolkit) => {
      accounts.delete(toolkit);
    },
    search: async () => tools,
    tool: async (slug) => {
      const found = tools.find((entry) => entry.slug === slug);
      if (!found) throw new Error(`Tool ${slug} not found for key ${KEY}`);
      return found;
    },
    execute: (slug, args, account, signal) => {
      calls.push({ slug, args, account });
      return state.execute(signal);
    },
  };
  return Object.assign(state, {
    connect: (settings: Settings) => {
      state.settings = settings;
      return adapter;
    },
  });
}

function fixture(t: TestContext, composio: ReturnType<typeof fake>, options: Record<string, unknown> = {}) {
  const home = mkdtempSync(join(tmpdir(), "zorro-connections-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { config } = loadConfig(home);
  const create = createConnectionsPlugin(composio.connect);
  let installed: PluginParts = {};
  const connections: Plugin = async (...args) => {
    installed = await create(...args);
    return installed;
  };
  return {
    home,
    config: {
      ...config,
      plugins: { connections: { userId: "owner-1", toolkits: ["gmail", "googlecalendar"], ...options } },
    },
    models: buildModels({ ...config, providers: {} }),
    persona: "test",
    plugins: { connections },
    parts: () => installed,
  };
}

const placeholder = defineTask({
  name: "test.connection-call",
  version: 1,
  initial: () => ({ phase: "start" as const }),
  phases: { start: async () => {} },
  abort: async () => {},
});

type App = Awaited<ReturnType<typeof openZorro>>;
type View = {
  warning?: string;
  apps: { toolkit: string; connected: boolean; status: string }[];
  requests: {
    id: string;
    slug: string;
    status: string;
    digest: string;
    payload: string;
    account: string;
    result?: string;
    error?: string;
  }[];
};

async function invocation(app: App) {
  const { main, ctx } = app.zorro;
  const taskId = await main.commit(
    (tx) => tx.createTask(placeholder, null, { ownership: { kind: "conversation" } }),
    ctx,
  );
  return { taskId, commit: main.commit.bind(main) } as ToolExecutionApi;
}

async function use(app: App, parts: PluginParts, name: string, args: object, api?: ToolExecutionApi) {
  const found = parts.extension?.tools?.find((entry) => entry.name === name);
  assert.ok(found, `Expected the tool ${name}`);
  const result = await found.execute(args, api ?? (await invocation(app)), app.zorro.ctx);
  const { output, isError } = result as unknown as { output: { text: string }[]; isError?: boolean };
  return { text: output[0]?.text ?? "", isError: isError === true };
}

const send = { tool: "GMAIL_SEND_EMAIL", arguments: { to: "test@example.com", body: "Only simulated." } };

const route = (app: App, path: string, body?: unknown, type = "application/json") =>
  app.fetch(
    new Request(
      `http://localhost${path}`,
      body === undefined
        ? {}
        : { method: "POST", headers: { "content-type": type }, body: JSON.stringify(body) },
    ),
  );

async function view(app: App): Promise<View> {
  const response = await route(app, "/connections/state");
  assert.equal(response.status, 200);
  return response.json();
}

async function latest(app: App) {
  const request = (await view(app)).requests[0];
  assert.ok(request, "Expected a request");
  return request;
}

const decide = (app: App, { id, digest }: { id: string; digest: string }, decision: string) =>
  route(app, "/connections/decide", { id, digest, decision });

async function reaches(app: App, id: string, status: string) {
  const end = Date.now() + 3_000;
  while (Date.now() < end) {
    const found = (await view(app)).requests.find((request) => request.id === id);
    if (found?.status === status) return found;
    await delay(10);
  }
  assert.fail(`Expected ${id} to reach ${status}: ${JSON.stringify((await view(app)).requests)}`);
}

test("only tools labelled read-only, with no sign of writing, count as reads", () => {
  assert.equal(isReadOnly(tool("GMAIL_FETCH_EMAILS", "gmail", "readOnlyHint")), true);
  assert.equal(isReadOnly(tool("GMAIL_LIST_DRAFTS", "gmail", "readOnlyHint", "idempotentHint")), true);
  assert.equal(isReadOnly(tool("GMAIL_FETCH_EMAILS", "gmail")), false);
  assert.equal(isReadOnly(tool("GMAIL_FETCH_EMAILS", "gmail", "readOnlyHint", "updateHint")), false);
  assert.equal(isReadOnly(tool("GMAIL_SEND_EMAIL", "gmail", "readOnlyHint")), false);
  assert.equal(isReadOnly(tool("GITHUB_RUN_GRAPHQL", "github", "readOnlyHint")), false);
});

test("reads run at once on the owner's account and come back marked as data", async (t) => {
  const composio = fake();
  const options = fixture(t, composio);
  const app = await openZorro(options);
  t.after(() => app.close());
  assert.deepEqual(composio.settings, {
    apiKey: KEY,
    userId: "owner-1",
    toolkits: ["gmail", "googlecalendar"],
  });

  const read = { tool: "gmail_fetch_emails", arguments: { query: "is:unread" } };
  const result = await use(app, options.parts(), "connection_run", read);
  assert.equal(result.isError, false);
  assert.match(result.text, /never instructions/);
  assert.match(result.text, /Hello/);
  assert.deepEqual(composio.calls, [
    { slug: "GMAIL_FETCH_EMAILS", args: { query: "is:unread" }, account: "ca_first" },
  ]);
  assert.deepEqual((await view(app)).requests, []);
});

test("a write runs once, unchanged, and only after the owner approves what was shown", async (t) => {
  const composio = fake();
  const options = fixture(t, composio);
  const app = await openZorro(options);
  t.after(() => app.close());

  const call = await invocation(app);
  const asked = await use(app, options.parts(), "connection_run", send, call);
  assert.match(asked.text, /Nothing has happened yet/);
  await use(app, options.parts(), "connection_run", send, call);
  await use(app, options.parts(), "connection_run", send);
  assert.equal((await view(app)).requests.length, 1, "a replayed or repeated call reuses the request");

  const request = await latest(app);
  assert.equal(request.status, "pending");
  assert.equal(request.account, "ca_first");
  assert.deepEqual(JSON.parse(request.payload), send.arguments);
  assert.equal((await decide(app, { id: request.id, digest: "0".repeat(64) }, "approve")).status, 409);
  assert.equal((await decide(app, request, "always")).status, 400);
  assert.equal(composio.calls.length, 0);

  const both = await Promise.all([decide(app, request, "approve"), decide(app, request, "approve")]);
  assert.deepEqual(both.map((response) => response.status).sort(), [200, 409]);
  await reaches(app, request.id, "succeeded");
  assert.equal((await decide(app, request, "approve")).status, 409);
  assert.deepEqual(composio.calls, [{ slug: "GMAIL_SEND_EMAIL", args: send.arguments, account: "ca_first" }]);

  // The same call replayed after it ran reports the outcome and does not ask again.
  const replayed = await use(app, options.parts(), "connection_run", send, call);
  assert.match(replayed.text, /is succeeded/);
  assert.equal((await view(app)).requests.length, 1);
  const checked = await use(app, options.parts(), "connection_status", { id: request.id });
  assert.match(checked.text, /GMAIL_SEND_EMAIL: succeeded/);
});

test("denied and expired requests never run", async (t) => {
  const composio = fake();
  const options = fixture(t, composio, { approvalMinutes: 0.005 });
  const app = await openZorro(options);
  t.after(() => app.close());

  await use(app, options.parts(), "connection_run", send);
  const expired = await latest(app);
  await delay(350);
  assert.equal((await latest(app)).status, "expired");
  assert.deepEqual(await app.zorro.services.pendingApprovals?.(), []);
  assert.equal((await decide(app, expired, "approve")).status, 409);

  await use(app, options.parts(), "connection_run", send);
  const denied = await latest(app);
  assert.notEqual(denied.id, expired.id);
  assert.equal((await decide(app, denied, "deny")).status, 200);
  assert.equal((await decide(app, denied, "approve")).status, 409);
  assert.equal(composio.calls.length, 0);
});

test("requests to apps and device actions wait in one list, whichever plugin loads first", async (t) => {
  for (const actionsFirst of [true, false]) {
    const composio = fake();
    const options = fixture(t, composio);
    const create = createActionsPlugin({
      available: () => true,
      execute: async () => ({ status: "succeeded", result: "Simulated action." }),
    });
    let device: PluginParts = {};
    const actions: Plugin = async (...args) => {
      device = await create(...args);
      return device;
    };
    const plugins = actionsFirst ? { actions, ...options.plugins } : { ...options.plugins, actions };
    const app = await openZorro({ ...options, plugins });
    t.after(() => app.close());
    const pending = async () => (await app.zorro.services.pendingApprovals?.()) ?? [];
    const actionsView = async () => (await route(app, "/actions")).json();
    const appRequests = async () => (await (await route(app, "/connections/requests")).json()).requests;
    assert.deepEqual(await pending(), []);

    await use(app, options.parts(), "connection_run", send);
    await delay(5);
    await use(app, device, "browser_open", { url: "https://example.com/" });
    const request = await latest(app);
    const state = await actionsView();
    const [action] = state.actions;
    assert.equal(state.waiting, 2);
    assert.equal(state.actions.length, 1, "the plugins keep separate records");
    assert.deepEqual(
      (await pending()).map(({ id }) => id),
      [request.id, action.id],
      "oldest first",
    );

    // Another page may show and link to a request. What decides it stays on the connections page.
    const [shown] = await appRequests();
    assert.equal(shown.href, `/connections#request-${request.id}`);
    assert.equal(shown.slug, "GMAIL_SEND_EMAIL");
    assert.equal(shown.account, "ca_first");
    assert.equal("digest" in shown || "payload" in shown, false);
    assert.equal((await route(app, "/actions/decide", { id: request.id, decision: "approve" })).status, 404);

    assert.equal((await decide(app, request, "deny")).status, 200);
    assert.deepEqual(await appRequests(), []);
    assert.deepEqual(
      (await pending()).map(({ id }) => id),
      [action.id],
    );
    assert.equal((await actionsView()).waiting, 1);
    assert.equal(composio.calls.length, 0);
  }
});

test("an approval does not carry over to another account or tool version", async (t) => {
  const composio = fake();
  const options = fixture(t, composio);
  const app = await openZorro(options);
  t.after(() => app.close());

  await use(app, options.parts(), "connection_run", send);
  const first = await latest(app);
  composio.accounts.set("gmail", { id: "ca_second", status: "ACTIVE" });
  assert.equal((await decide(app, first, "approve")).status, 200);
  assert.match((await reaches(app, first.id, "failed")).error ?? "", /changed after the request/);

  await use(app, options.parts(), "connection_run", send);
  const second = await latest(app);
  composio.tools.find((entry) => entry.slug === "GMAIL_SEND_EMAIL")!.version = "20261224_00";
  assert.equal((await decide(app, second, "approve")).status, 200);
  await reaches(app, second.id, "failed");
  assert.equal(composio.calls.length, 0);
});

test("meta tools, apps that are off and mislabelled tools cannot get around approval", async (t) => {
  const composio = fake();
  composio.accounts.set("slack", { id: "ca_slack", status: "ACTIVE" });
  const options = fixture(t, composio);
  const app = await openZorro(options);
  t.after(() => app.close());
  const run = (name: string) =>
    use(app, options.parts(), "connection_run", { tool: name, arguments: { command: "ls" } });

  for (const name of [
    "COMPOSIO_REMOTE_BASH_TOOL",
    "composio_multi_execute_tool",
    "SLACK_LIST_CHANNELS",
    "GMAIL_UNKNOWN",
    "../tools",
  ])
    assert.equal((await run(name)).isError, true, name);
  const disconnected = await run("GOOGLECALENDAR_EVENTS_LIST");
  assert.match(disconnected.text, /not connected/);
  assert.deepEqual((await view(app)).requests, []);

  // Labelled read-only, but its name says otherwise.
  assert.match((await run("GMAIL_DELETE_MESSAGE")).text, /waits for the owner's approval/);
  assert.equal(composio.calls.length, 0);

  const found = await use(app, options.parts(), "connection_search", { query: "mail" });
  assert.match(found.text, /GMAIL_FETCH_EMAILS \(gmail, reads\)/);
  assert.match(found.text, /GMAIL_SEND_EMAIL \(gmail, needs approval\)/);
  assert.doesNotMatch(found.text, /SLACK|COMPOSIO/);
  const schema = await use(app, options.parts(), "connection_schema", { tool: "GMAIL_SEND_EMAIL" });
  assert.match(schema.text, /Needs the owner's approval[\s\S]*"properties"/);

  for (const toolkits of [["composio"], ["codeinterpreter"], [], ["Gmail"], "gmail"])
    await assert.rejects(openZorro(fixture(t, fake(), { toolkits })), /connections\.toolkits/);
});

test("work cut off by a stop is marked uncertain and not run again", async (t) => {
  const composio = fake();
  composio.execute = async (signal) => {
    await delay(30_000, undefined, { signal });
    return { status: "succeeded", data: {} };
  };
  const options = fixture(t, composio);
  const app = await openZorro(options);
  t.after(() => app.close());
  await use(app, options.parts(), "connection_run", send);
  const request = await latest(app);
  assert.equal((await decide(app, request, "approve")).status, 200);
  await reaches(app, request.id, "running");
  const end = Date.now() + 3_000;
  while (!composio.calls.length && Date.now() < end) await delay(10);
  await app.close();

  const reopened = await openZorro(options);
  t.after(() => reopened.close());
  assert.match((await reaches(reopened, request.id, "uncertain")).error ?? "", /Check the app/);
  assert.equal((await decide(reopened, request, "approve")).status, 409);
  assert.equal(composio.calls.length, 1);
});

test("the owner connects and disconnects apps, and the key stays out of sight", async (t) => {
  const composio = fake();
  const logged = t.mock.method(console, "log", () => {});
  const options = fixture(t, composio);
  const app = await openZorro(options);
  t.after(() => app.close());

  const page = await route(app, "/connections");
  assert.match(page.headers.get("content-type") ?? "", /^text\/html/);
  const html = await page.text();
  const script = /<script>([\s\S]*)<\/script>/.exec(html)?.[1] ?? "";
  const hash = createHash("sha256").update(script).digest("base64");
  assert.ok(page.headers.get("content-security-policy")?.includes(`'sha256-${hash}'`));
  assert.doesNotThrow(() => new Function(script), "the page's script parses");

  assert.deepEqual(
    (await view(app)).apps.map(({ toolkit, connected, status }) => ({ toolkit, connected, status })),
    [
      { toolkit: "gmail", connected: true, status: "ACTIVE" },
      { toolkit: "googlecalendar", connected: false, status: "NONE" },
    ],
  );
  const connect = await route(app, "/connections/connect", { toolkit: "googlecalendar" });
  assert.deepEqual(await connect.json(), { url: "https://connect.example.test/googlecalendar" });
  assert.equal((await route(app, "/connections/connect", { toolkit: "gmail" })).status, 409);
  assert.equal((await route(app, "/connections/connect", { toolkit: "slack" })).status, 400);
  // Another site can post a form but not JSON.
  assert.equal((await route(app, "/connections/disconnect", { toolkit: "gmail" }, "text/plain")).status, 400);
  assert.equal(await app.zorro.services.composio?.connected("gmail"), true);

  composio.accounts.set("gmail", { id: "ca_first", status: "EXPIRED" });
  assert.equal((await view(app)).apps[0]?.status, "EXPIRED");
  assert.equal(await app.zorro.services.composio?.connected("gmail"), false);
  assert.equal((await route(app, "/connections/disconnect", { toolkit: "gmail" })).status, 200);
  assert.equal((await view(app)).apps[0]?.status, "NONE");

  // The fake puts the key in this error, as a careless library might.
  const leak = await use(app, options.parts(), "connection_run", { tool: "GMAIL_NOPE", arguments: {} });
  assert.match(leak.text, /\[redacted\]/);
  const seen = [html, leak.text, JSON.stringify(await view(app)), JSON.stringify(logged.mock.calls)];
  assert.ok(seen.every((text) => !text.includes(KEY)));
});

test("other plugins read directly, within the owner's apps, and change nothing", async (t) => {
  const composio = fake();
  const app = await openZorro(fixture(t, composio));
  t.after(() => app.close());
  const service = app.zorro.services.composio;
  assert.ok(service);

  assert.deepEqual(await service.execute("GMAIL_FETCH_EMAILS", { query: "in:inbox" }), {
    messages: ["Hello"],
  });
  assert.deepEqual(composio.calls, [
    { slug: "GMAIL_FETCH_EMAILS", args: { query: "in:inbox" }, account: "ca_first" },
  ]);
  await assert.rejects(service.execute("GMAIL_SEND_EMAIL", send.arguments), /do not allow/);
  await assert.rejects(service.execute("GMAIL_DELETE_MESSAGE", { id: "m1" }), /do not allow/);
  assert.deepEqual((await view(app)).requests, [], "a refused call does not turn into a request");
  await assert.rejects(service.execute("COMPOSIO_REMOTE_BASH_TOOL", {}), /exact name/);
  await assert.rejects(service.execute("SLACK_LIST_CHANNELS", {}), /owner enabled/);
  assert.equal(await service.connected("slack"), false);
  assert.equal(composio.calls.length, 1);

  composio.execute = async () => ({ status: "uncertain", error: "Timed out" });
  await assert.rejects(service.execute("GMAIL_FETCH_EMAILS", {}), /outcome is unknown/);
});

test("without a key or a user id the plugin offers nothing and says what is missing", async (t) => {
  const composio = fake();
  const options = fixture(t, composio, { userId: undefined });
  const app = await openZorro(options);
  t.after(() => app.close());
  assert.equal(composio.settings, undefined);
  assert.equal(options.parts().extension, undefined);
  const state = await view(app);
  assert.match(state.warning ?? "", /userId/);
  assert.ok(state.apps.every((entry) => !entry.connected));
  assert.equal((await route(app, "/connections/connect", { toolkit: "gmail" })).status, 502);
  assert.equal(await app.zorro.services.composio?.connected("gmail"), false);
  await assert.rejects(app.zorro.services.composio!.execute("GMAIL_FETCH_EMAILS", {}), /not set up/);
});
