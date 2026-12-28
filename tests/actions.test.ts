import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { defineTask, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { createWorker } from "../plugins/actions/approvals.ts";
import { createActionsPlugin } from "../plugins/actions/index.ts";
import type { ActionAdapter } from "../plugins/actions/local.ts";
import type { Action, ActionKind } from "../plugins/actions/types.ts";
import { loadConfig } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import { buildModels } from "../src/models.ts";
import type { Plugin, PluginParts } from "../src/plugin.ts";

const fixture = (t: TestContext, adapter: ActionAdapter) => {
  const home = mkdtempSync(join(tmpdir(), "zorro-actions-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { config } = loadConfig(home);
  const create = createActionsPlugin(adapter);
  let installed: PluginParts;
  const actions: Plugin = async (...args) => {
    installed = await create(...args);
    return installed;
  };
  return {
    home,
    config,
    models: buildModels({ ...config, providers: {} }),
    persona: "test",
    plugins: { actions },
    parts: () => installed,
  };
};

const mockAdapter = (effects: Action[]): ActionAdapter => ({
  available: () => true,
  execute: async (action) => {
    effects.push(action);
    return { status: "succeeded", result: "Simulated action." };
  },
});

const placeholder = defineTask({
  name: "test.action-proposal",
  version: 1,
  initial: () => ({ phase: "start" as const }),
  phases: { start: async () => {} },
  abort: async () => {},
});

type App = Awaited<ReturnType<typeof openZorro>>;
type View = {
  actions: Array<Action & { id: string; status: string; permissionId?: string }>;
  permissions: Array<{ id: string; kind: ActionKind; scope: string; revokedAt?: number }>;
};

async function newInvocation(app: App) {
  const { main, ctx } = app.zorro;
  const taskId = await main.commit(
    (tx) => tx.createTask(placeholder, null, { ownership: { kind: "conversation" } }),
    ctx,
  );
  return { taskId, commit: main.commit.bind(main) } as ToolExecutionApi;
}

async function propose(app: App, parts: PluginParts, action: Action, api?: ToolExecutionApi) {
  const tool = parts.extension?.tools?.find((entry) => entry.name === action.kind);
  assert.ok(tool);
  assert.equal(tool.replay, "safe");
  return tool.execute(action.args, api ?? (await newInvocation(app)), app.zorro.ctx);
}

async function route(app: App, path: string, body?: unknown) {
  return app.fetch(
    new Request(
      `http://localhost${path}`,
      body === undefined
        ? {}
        : {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          },
    ),
  );
}

async function view(app: App): Promise<View> {
  const result = await route(app, "/actions");
  assert.equal(result.status, 200);
  return result.json();
}

async function decide(app: App, id: string, decision: "approve" | "deny", standing?: boolean) {
  return route(app, "/actions/decide", { id, decision, standing });
}

async function status(app: App, id: string, expected: string) {
  const end = Date.now() + 3_000;
  while (Date.now() < end) {
    const action = (await view(app)).actions.find((item) => item.id === id);
    if (action?.status === expected) return;
    await delay(10);
  }
  assert.fail(`Expected ${id} to reach ${expected}. Current state: ${JSON.stringify(await view(app))}`);
}

test("proposals survive reopen, replay once, and execute only following owner approval", async (t) => {
  const effects: Action[] = [];
  const fixtureOptions = fixture(t, mockAdapter(effects));
  const app = await openZorro(fixtureOptions);
  try {
    const invocation = await newInvocation(app);
    const action: Action = {
      kind: "email_send",
      args: { to: "test@example.com", subject: "Test", body: "Only simulated." },
    };
    await propose(app, fixtureOptions.parts(), action, invocation);
    await propose(app, fixtureOptions.parts(), action, invocation);
    const pending = (await view(app)).actions;
    assert.equal(pending.length, 1);
    assert.equal(pending[0]?.status, "pending");
    assert.equal(effects.length, 0);
    assert.equal((await decide(app, pending[0]!.id, "approve", true)).status, 400);
  } finally {
    await app.close();
  }

  const reopened = await openZorro(fixtureOptions);
  t.after(() => reopened.close());
  const pending = (await view(reopened)).actions[0]!;
  assert.equal(pending.status, "pending");
  assert.equal((await decide(reopened, pending.id, "approve")).status, 200);
  await status(reopened, pending.id, "succeeded");
  assert.equal((await decide(reopened, pending.id, "approve")).status, 409);
  assert.equal(effects.length, 1);
});

test("a standing permission covers exactly its origin and revocation returns queued work to review", async (t) => {
  const effects: Action[] = [];
  const adapter = mockAdapter(effects);
  adapter.execute = async (action, signal) => {
    effects.push(action);
    if (action.kind === "browser_open" && new URL(action.args.url).pathname === "/hold") {
      await delay(30_000, undefined, { signal });
    }
    return { status: "succeeded", result: "Simulated action." };
  };
  const options = fixture(t, adapter);
  const app = await openZorro(options);
  t.after(() => app.close());
  const open = (url: string) => propose(app, options.parts(), { kind: "browser_open", args: { url } });
  await open("https://example.com/first");
  const first = (await view(app)).actions[0]!;
  assert.equal((await decide(app, first.id, "approve", true)).status, 200);
  await status(app, first.id, "succeeded");

  await open("https://example.com/hold");
  const held = (await view(app)).actions[0]!;
  await status(app, held.id, "running");

  await open("https://example.com/queued");
  const queued = (await view(app)).actions[0]!;
  assert.equal(queued.status, "approved");
  await open("https://sub.example.com/");
  const other = (await view(app)).actions[0]!;
  assert.equal(other.status, "pending");
  assert.equal((await decide(app, other.id, "deny")).status, 200);
  await status(app, other.id, "denied");

  const { permissions } = await view(app);
  assert.deepEqual(
    permissions.map(({ kind, scope }) => ({ kind, scope })),
    [{ kind: "browser_open", scope: "https://example.com" }],
  );
  assert.equal((await route(app, "/actions/revoke", { id: permissions[0]!.id })).status, 200);
  await status(app, queued.id, "pending");
  await open("https://example.com/after-revocation");
  assert.equal((await view(app)).actions[0]?.status, "pending");
  assert.equal(effects.length, 2);
});

test("after SIGKILL, an in-flight action is marked uncertain while approved work resumes", async (t) => {
  const effects: Action[] = [];
  const options = fixture(t, mockAdapter(effects));
  const source = `
    import { setTimeout } from "node:timers/promises";
    import { defineTask } from "@earendil-works/pi-durable";
    import { createActionsPlugin } from "./plugins/actions/index.ts";
    import { loadConfig } from "./src/config.ts";
    import { openZorro } from "./src/kernel.ts";
    import { buildModels } from "./src/models.ts";

    const { home, config } = loadConfig(process.argv[1]);
    const actions = createActionsPlugin({ available: () => true, async execute() {
      console.log("executing");
      await setTimeout(30_000);
    } });
    const app = await openZorro({ home, config, models: buildModels({ ...config, providers: {} }),
      persona: "test", plugins: { actions } });
    const { main, ctx } = app.zorro;
    const { extension } = await actions(app.zorro, {});
    const tool = extension.tools.find((entry) => entry.name === "browser_open");
    const task = defineTask({ name: "test.crash-proposal", version: 1, initial: () => ({ phase: "start" }),
      phases: { start: async () => {} }, abort: async () => {} });
    const get = async () => (await app.fetch(new Request("http://localhost/actions"))).json();

    for (const suffix of ["in-flight", "queued"]) {
      const taskId = await main.commit((tx) => tx.createTask(task, null, { ownership: { kind: "conversation" } }), ctx);
      await tool.execute({ url: "https://example.com/" + suffix }, { taskId, commit: main.commit.bind(main) }, ctx);
      const { actions: [entry] } = await get();
      const response = await app.fetch(new Request("http://localhost/actions/decide", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: entry.id, decision: "approve" }),
      }));
      if (!response.ok) throw Error(await response.text());
    }
    while (!(await get()).actions.some((entry) => entry.status === "running")) await setTimeout(10);
    process.kill(process.pid, "SIGKILL");
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", source, options.home], {
    cwd: new URL("..", import.meta.url),
    timeout: 8_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  child.stdout?.on("data", (data) => {
    logs += data;
  });
  child.stderr?.on("data", (data) => {
    logs += data;
  });
  const [, signal] = await once(child, "close");
  assert.equal(signal, "SIGKILL", logs);
  assert.match(logs, /executing/);

  const reopened = await openZorro(options);
  t.after(() => reopened.close());
  const all = (await view(reopened)).actions;
  const first = all.find(
    (action) => action.kind === "browser_open" && action.args.url.endsWith("/in-flight"),
  )!;
  const second = all.find((action) => action.kind === "browser_open" && action.args.url.endsWith("/queued"))!;
  assert.equal(first.status, "uncertain");
  await status(reopened, second.id, "succeeded");
  assert.deepEqual(effects, [{ kind: "browser_open", args: { url: "https://example.com/queued" } }]);
});

test("the HTTPS relay sends only delegated typed actions with auth and a stable id", async (t) => {
  const effects: Action[] = [];
  const { connectorAdapter } = await import("../plugins/actions/relay.ts");
  const native = mockAdapter(effects);
  assert.throws(
    () =>
      connectorAdapter(native, {
        url: "http://relay.example.test/actions",
        tokenEnv: "ZORRO_TEST_RELAY",
        kinds: ["calendar_create"],
      }),
    /HTTPS/,
  );
  const tokenEnv = "ZORRO_TEST_RELAY_CREDENTIAL";
  const prior = process.env[tokenEnv];
  t.after(() => {
    if (prior === undefined) delete process.env[tokenEnv];
    else process.env[tokenEnv] = prior;
  });
  delete process.env[tokenEnv];
  const relay = connectorAdapter(native, {
    url: "https://relay.example.test/actions",
    tokenEnv,
    kinds: ["calendar_create"],
  });
  assert.equal(relay.available("calendar_create"), false);
  assert.equal(relay.available("browser_open"), true);

  process.env[tokenEnv] = "fixture-token";
  const fetch = t.mock.method(globalThis, "fetch", async (input: string | URL, init: RequestInit) => {
    assert.equal(String(input), "https://relay.example.test/actions");
    assert.equal(init.redirect, "error");
    assert.equal(init.method, "POST");
    assert.ok(init.signal instanceof AbortSignal);
    const headers = new Headers(init.headers);
    assert.equal(headers.get("authorization"), "Bearer fixture-token");
    assert.equal(headers.get("idempotency-key"), "test-action-id");
    assert.deepEqual(JSON.parse(String(init.body)), { id: "test-action-id", ...calendar });
    return Response.json({ status: "succeeded", result: "Simulated relay." });
  });
  const calendar: Action = {
    kind: "calendar_create",
    args: { calendar: "Test", title: "Example", start: "2026-12-27T17:00:00Z", end: "2026-12-27T18:00:00Z" },
  };
  const signal = new AbortController().signal;
  assert.equal(relay.destination?.("calendar_create"), "https://relay.example.test/actions");
  assert.equal(relay.available("calendar_create"), true);
  assert.deepEqual(await relay.execute(calendar, signal, "test-action-id"), {
    status: "succeeded",
    result: "Simulated relay.",
  });
  const browser: Action = { kind: "browser_open", args: { url: "https://example.test/" } };
  await relay.execute(browser, signal, "native");
  assert.deepEqual(effects, [browser]);
  assert.equal(fetch.mock.calls.length, 1);
});

test("only the kinds the owner lists are offered to the model", async (t) => {
  const { connectorAdapter, optIn } = await import("../plugins/actions/relay.ts");
  const native = mockAdapter([]);
  const relay = {
    url: "https://relay.example.test/actions",
    tokenEnv: "ZORRO_TEST_RELAY",
    kinds: ["calendar_create"],
  };
  const offered = async (adapter: ActionAdapter) => {
    const options = fixture(t, adapter);
    const app = await openZorro(options);
    t.after(() => app.close());
    const { capabilities } = await (await route(app, "/actions")).json();
    return {
      tools: options.parts().extension?.tools?.map(({ name }) => name),
      kinds: capabilities.map(({ kind }: { kind: ActionKind }) => kind),
    };
  };

  assert.deepEqual(await offered(connectorAdapter(optIn(native, undefined), undefined)), {
    tools: undefined,
    kinds: [],
  });
  assert.deepEqual(await offered(connectorAdapter(optIn(native, undefined), relay)), {
    tools: ["calendar_create", "action_status"],
    kinds: ["calendar_create"],
  });
  const both = connectorAdapter(optIn(native, ["browser_open"]), relay);
  assert.deepEqual(await offered(both), {
    tools: ["calendar_create", "browser_open", "action_status"],
    kinds: ["calendar_create", "browser_open"],
  });
  assert.equal(both.available("browser_open"), true);
  assert.equal(both.available("email_send"), false, "a kind left out never reaches this computer");
  for (const kinds of ["browser_open", ["unknown"], [1], {}])
    assert.throws(() => optIn(native, kinds), /actions\.local/);

  const { default: bundled } = await import("../plugins/actions/index.ts");
  const app = await openZorro({ ...fixture(t, native), plugins: { actions: bundled } });
  t.after(() => app.close());
  assert.deepEqual((await (await route(app, "/actions")).json()).capabilities, [], "off by default");
});

test("switching a kind off stops requests that were already waiting", async (t) => {
  const { optIn } = await import("../plugins/actions/relay.ts");
  const effects: Action[] = [];
  const options = fixture(t, mockAdapter(effects));
  const app = await openZorro(options);
  await propose(app, options.parts(), { kind: "app_open", args: { app: "Finder" } });
  const { id } = (await view(app)).actions[0]!;
  await app.close();

  const actions = createActionsPlugin(optIn(mockAdapter(effects), []));
  const reopened = await openZorro({ ...options, plugins: { actions } });
  t.after(() => reopened.close());
  assert.equal((await decide(reopened, id, "approve")).status, 409);
  assert.equal((await decide(reopened, id, "deny")).status, 200);
  assert.equal(effects.length, 0);
});

test("approved work runs one at a time, and neither a failure nor a late request is lost", async () => {
  const queue = ["first", "bad", "last"];
  const seen: string[] = [];
  const errors: unknown[] = [];
  const shutdown = new AbortController();
  let active = 0;
  const worker = createWorker({
    signal: shutdown.signal,
    claim: async () => queue.shift(),
    run: async (item) => {
      assert.equal(++active, 1);
      await delay(5);
      active--;
      if (item === "bad") throw new Error("Simulated.");
      seen.push(item);
    },
    failed: (error) => errors.push(error),
  });
  worker.kick();
  worker.kick();
  await worker.idle();
  assert.deepEqual(seen, ["first", "last"]);
  assert.equal(errors.length, 1);

  shutdown.abort();
  queue.push("after shutdown");
  worker.kick();
  await worker.idle();
  assert.deepEqual(queue, ["after shutdown"]);
});

test("changing connectors cannot authorize old proposals or carry over standing permissions", async (t) => {
  const effects: Action[] = [];
  const adapter = mockAdapter(effects);
  let destination = "local";
  adapter.destination = () => destination;
  const options = fixture(t, adapter);
  const app = await openZorro(options);
  t.after(() => app.close());

  const request = (url: string) => propose(app, options.parts(), { kind: "browser_open", args: { url } });
  await request("https://example.test/once");
  const first = (await view(app)).actions[0]!;
  assert.equal((await decide(app, first.id, "approve", true)).status, 200);
  await status(app, first.id, "succeeded");

  await request("https://other.example.test/");
  const pending = (await view(app)).actions[0]!;
  destination = "https://relay.example.test/actions";
  assert.equal((await decide(app, pending.id, "approve")).status, 409);
  assert.equal((await decide(app, pending.id, "deny")).status, 200);

  await request("https://example.test/after-switch");
  assert.equal((await view(app)).actions[0]?.status, "pending");
  assert.equal(effects.length, 1);
});

test("the relay listener authenticates, validates, and persists an idempotent typed result", async (t) => {
  const effects: Action[] = [];
  const options = fixture(t, mockAdapter(effects));
  const { openActionRelay } = await import("../plugins/actions/relay-server.ts");
  const relayOptions = {
    database: join(options.home, "relay.sqlite"),
    token: "fixture-secret",
    kinds: ["browser_open"] as const,
    adapter: mockAdapter(effects),
  };
  let relay = openActionRelay(relayOptions);
  t.after(() => relay.close());
  const post = (action: object, token = relayOptions.token, id = "test-id") =>
    relay.fetch(
      new Request("http://localhost/actions", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "idempotency-key": id,
        },
        body: JSON.stringify({ id, ...action }),
      }),
    );

  const action: Action = { kind: "browser_open", args: { url: "https://example.test/" } };
  assert.equal((await post(action, "bad-token")).status, 401);
  assert.equal((await post({ kind: "app_open", args: { app: "Finder" } })).status, 403);
  assert.equal((await post({ kind: "browser_open", args: { url: "file:///tmp/example" } })).status, 400);
  assert.equal(
    (await post({ kind: "browser_open", args: { url: action.args.url, script: "unsafe" } })).status,
    400,
  );

  const replies = await Promise.all([post(action), post(action)]);
  assert.deepEqual(await replies[0]!.json(), { status: "succeeded", result: "Simulated action." });
  assert.deepEqual(await replies[1]!.json(), { status: "succeeded", result: "Simulated action." });
  assert.deepEqual(effects, [action]);
  await relay.close();
  relay = openActionRelay(relayOptions);

  assert.deepEqual(await (await post(action)).json(), { status: "succeeded", result: "Simulated action." });
  assert.equal((await post({ ...action, args: { url: "https://different.example.test/" } })).status, 409);
  assert.equal(effects.length, 1);
});

test("the relay listener reports uncertainty after a crash without re-executing the action", async (t) => {
  const effects: Action[] = [];
  const options = fixture(t, mockAdapter(effects));
  const database = join(options.home, "relay-crash.sqlite");
  const source = `
    import { openActionRelay } from "./plugins/actions/relay-server.ts";
    const relay = openActionRelay({
      database: process.argv[1], token: "fixture-secret", kinds: ["browser_open"],
      adapter: { available: () => true, async execute() { process.kill(process.pid, "SIGKILL"); } },
    });
    await relay.fetch(new Request("http://localhost/actions", {
      method: "POST",
      headers: {
        authorization: "Bearer fixture-secret",
        "content-type": "application/json",
        "idempotency-key": "crash-id",
      },
      body: JSON.stringify({ id: "crash-id", kind: "browser_open", args: { url: "https://example.test/" } }),
    }));
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", source, database], {
    cwd: new URL("..", import.meta.url),
    timeout: 5_000,
    stdio: "ignore",
  });
  const [, signal] = await once(child, "close");
  assert.equal(signal, "SIGKILL");

  const { openActionRelay } = await import("../plugins/actions/relay-server.ts");
  const relay = openActionRelay({
    database,
    token: "fixture-secret",
    kinds: ["browser_open"],
    adapter: mockAdapter(effects),
  });
  t.after(() => relay.close());
  const replay = await relay.fetch(
    new Request("http://localhost/actions", {
      method: "POST",
      headers: {
        authorization: "Bearer fixture-secret",
        "content-type": "application/json",
        "idempotency-key": "crash-id",
      },
      body: JSON.stringify({ id: "crash-id", kind: "browser_open", args: { url: "https://example.test/" } }),
    }),
  );
  assert.equal((await replay.json()).status, "uncertain");
  assert.equal(effects.length, 0);
});
