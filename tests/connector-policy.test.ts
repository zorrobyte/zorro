import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { type Conversation, defineTask, type ToolExecutionApi } from "@earendil-works/pi-durable";
import channels from "../plugins/channels/index.ts";
import { channelMatches } from "../plugins/chat/channel.ts";
import chat from "../plugins/chat/index.ts";
import type { AppTool, ConnectionsAdapter, Outcome } from "../plugins/connections/composio.ts";
import { createConnectionsPlugin } from "../plugins/connections/index.ts";
import { applyEdit, decide, policyOf, readEdit, serviceAllows } from "../plugins/connections/policy.ts";
import { loadConfig } from "../src/config.ts";
import { history } from "../src/history.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin, PluginParts } from "../src/plugin.ts";

const KEY = "fixture-composio-key";
process.env.COMPOSIO_API_KEY = KEY;
const OWNER = "4242";
/** The account the fake is signed in to, for each app. */
const accountFor = (toolkit: string) => `ca_${toolkit}`;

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
const MYSTERY = tool("GMAIL_FROBNICATE", "gmail");
const EVENTS = tool("GOOGLECALENDAR_EVENTS_LIST", "googlecalendar", "readOnlyHint");
// Without a reading label, as the catalogue may well have it.
const POLL = tool("TELEGRAM_GET_UPDATES", "telegram");
const REPLY = tool("TELEGRAM_SEND_MESSAGE", "telegram", "openWorldHint");

type Call = { slug: string; args: Record<string, unknown> };
type App = Awaited<ReturnType<typeof openZorro>>;
type Permissions = {
  toolkits: {
    toolkit: string;
    reads: string;
    changes: string;
    background: string;
    exceptions: { tool: string; mode: string }[];
    replies?: boolean;
  }[];
  changes: { at: number; toolkit: string; what: string; from: string; to: string; revoked: number }[];
  error?: string;
};
type Asked = { id: string; slug: string; status: string; digest: string; error?: string };

const placeholder = defineTask({
  name: "test.policy-call",
  version: 1,
  initial: () => ({ phase: "start" as const }),
  phases: { start: async () => {} },
  abort: async () => {},
});

/**
 * A real harness in a temporary home, with a scripted model and an adapter that only takes notes. `extra` are plugins
 * that one test needs besides connections and channels.
 */
async function fixture(t: TestContext, extra: Record<string, Plugin> = {}) {
  const home = mkdtempSync(join(tmpdir(), "zorro-policy-"));
  const calls: Call[] = [];
  const updates: object[] = [];
  const tools = [FETCH, LABELS, SEND, MYSTERY, EVENTS, POLL, REPLY].map((entry) => ({ ...entry }));
  const world = {
    execute: undefined as (() => Promise<Outcome>) | undefined,
    lookedUp: async () => {},
    /** Ends what a test holds up. Closing waits for it. */
    release: () => {},
  };
  const adapter: ConnectionsAdapter = {
    connections: async (toolkits) =>
      toolkits.map((toolkit) => ({
        toolkit,
        name: toolkit,
        connected: true,
        account: accountFor(toolkit),
        status: "ACTIVE",
      })),
    authorize: async () => "https://connect.example.test/start",
    disconnect: async () => {},
    search: async () => tools,
    tool: async (slug) => {
      const found = tools.find((entry) => entry.slug === slug);
      if (!found) throw new Error(`Tool ${slug} not found`);
      await world.lookedUp();
      return found;
    },
    execute: async (slug, args, account) => {
      // Like Composio, it does nothing on an account that the app is not signed in to.
      const toolkit = tools.find((entry) => entry.slug === slug)?.toolkit;
      if (toolkit === undefined || account !== accountFor(toolkit))
        return { status: "failed", error: `${slug} was sent to the wrong account: ${account}` };
      calls.push({ slug, args });
      if (world.execute) return world.execute();
      return { status: "succeeded", data: slug === POLL.slug ? { ok: true, result: updates } : { ok: true } };
    },
  };
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  const create = createConnectionsPlugin(() => adapter);
  let parts: PluginParts = {};
  const connections: Plugin = async (...args) => {
    parts = await create(...args);
    return parts;
  };
  let app: App | undefined;
  t.after(async () => {
    world.release();
    await app?.close();
    rmSync(home, { recursive: true, force: true });
  });
  const opened = () => {
    assert.ok(app);
    return app;
  };
  const open = async () => {
    await app?.close();
    app = await openZorro({
      home,
      models,
      persona: "test",
      plugins: { ...extra, connections, channels },
      config: {
        ...loadConfig(home).config,
        model: `${model.provider}/${model.id}`,
        plugins: {
          connections: { userId: "owner-1", toolkits: ["gmail", "googlecalendar", "telegram"] },
          channels: { telegramSeconds: 0.02 },
        },
      },
    });
  };
  await open();

  const request = async <T>(path: string, body?: unknown): Promise<{ status: number; data: T }> => {
    const response = await opened().fetch(
      new Request(
        `http://localhost${path}`,
        body === undefined
          ? {}
          : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
      ),
    );
    return { status: response.status, data: await response.json() };
  };
  const settings = (body?: object) => request<Permissions>("/connections/policy", body);
  const set = async (body: object) => {
    const { status, data } = await settings(body);
    assert.equal(status, 200, JSON.stringify(data));
    return data;
  };
  const requests = async () => (await request<{ requests: Asked[] }>("/connections/state")).data.requests;
  const reaches = async (id: string, status: string) => {
    for (let attempt = 0; attempt < 300; attempt++) {
      const found = (await requests()).find((entry) => entry.id === id);
      if (found?.status === status) return found;
      await delay(10);
    }
    assert.fail(`Expected ${id} to reach ${status}: ${JSON.stringify(await requests())}`);
  };
  /** Calls the tool as the host would, in the main chat or in another conversation. */
  const run = async (
    slug: string,
    args: object = {},
    conversation?: Conversation,
    api?: ToolExecutionApi,
  ) => {
    const { main, ctx } = opened().zorro;
    const where = conversation ?? main;
    const found = parts.extension?.tools?.find((entry) => entry.name === "connection_run");
    assert.ok(found);
    const call = api ?? (await invocation(where));
    const result = await found.execute({ tool: slug, arguments: args }, call, ctx);
    const { output, isError } = result as unknown as { output: { text: string }[]; isError?: boolean };
    return { text: output[0]?.text ?? "", isError: isError === true };
  };
  const invocation = async (where: Conversation) => {
    const taskId = await where.commit(
      (tx) => tx.createTask(placeholder, null, { ownership: { kind: "conversation" } }),
      opened().zorro.ctx,
    );
    return { taskId, commit: where.commit.bind(where) } as ToolExecutionApi;
  };
  const service = () => {
    const { composio } = opened().zorro.services;
    assert.ok(composio);
    return composio;
  };
  const decision = ({ id, digest }: Asked, decision: string) =>
    request<{ error?: string }>("/connections/decide", { id, digest, decision });
  const of = (slug: string) => calls.filter((call) => call.slug === slug).map(({ args }) => args);
  return {
    calls,
    decision,
    faux,
    invocation,
    of,
    open,
    opened,
    reaches,
    request,
    requests,
    run,
    service,
    set,
    settings,
    tools,
    updates,
    world,
  };
}

test("a change is never allowed outright, whatever is stored, and unknown tools count as changes", () => {
  const standard = policyOf(undefined, "gmail");
  assert.equal(decide(standard, FETCH, "owner"), "allow");
  assert.equal(decide(standard, FETCH, "background"), "allow");
  for (const entry of [SEND, MYSTERY, tool("GMAIL_DELETE_MESSAGE", "gmail", "readOnlyHint")])
    assert.equal(decide(standard, entry, "owner"), "ask", entry.slug);

  const forged = { ...standard, exceptions: { [SEND.slug]: "allow", [MYSTERY.slug]: "allow" } as const };
  assert.equal(decide(forged, SEND, "owner"), "ask");
  assert.equal(decide(forged, MYSTERY, "background"), "ask");
  assert.equal(serviceAllows(forged, SEND, {}, undefined), false);

  // An exception replaces the app's rule in both directions, but background work stays the stricter of the two.
  const strict = { ...standard, reads: "deny", exceptions: { [FETCH.slug]: "allow" } } as const;
  assert.equal(decide(strict, FETCH, "owner"), "allow");
  assert.equal(decide(strict, LABELS, "owner"), "deny");
  assert.equal(decide({ ...strict, background: "deny" }, FETCH, "background"), "deny");
});

test("an edit is understood completely or not at all", () => {
  for (const body of [
    {},
    { toolkit: "gmail" },
    { changes: "allow" },
    { background: "ask" },
    { reads: "sometimes" },
    { reads: "ask", changes: "allow" },
    { reads: "ask", surprise: true },
    { tool: "GMAIL_FETCH_EMAILS" },
    { mode: "deny" },
    { tool: 1, mode: "deny" },
  ])
    assert.equal(readEdit(body), undefined, JSON.stringify(body));

  const edit = readEdit({ toolkit: "gmail", reads: "ask", tool: " gmail_fetch_emails ", mode: "deny" });
  assert.deepEqual(edit, { reads: "ask", exception: { tool: FETCH.slug, mode: "deny" } });
  const { next, changed } = applyEdit(policyOf(undefined, "gmail"), edit!);
  assert.deepEqual(next.exceptions, { [FETCH.slug]: "deny" });
  assert.deepEqual(changed, [
    { what: "reads", from: "allow", to: "ask" },
    { what: FETCH.slug, from: "none", to: "deny" },
  ]);
  assert.deepEqual(applyEdit(next, edit!).changed, []);
});

test("reads can run, ask or be refused, separately for each app", async (t) => {
  const f = await fixture(t);
  const initial = (await f.settings()).data;
  assert.deepEqual(initial.toolkits[0], {
    toolkit: "gmail",
    reads: "allow",
    changes: "ask",
    background: "allow",
    exceptions: [],
  });
  assert.deepEqual(initial.changes, []);

  await f.set({ toolkit: "gmail", reads: "ask" });
  assert.match((await f.run(FETCH.slug, { query: "a" })).text, /waits for the owner's approval/);
  assert.equal(f.calls.length, 0);
  const [asked] = await f.requests();
  assert.equal((await f.decision(asked!, "approve")).status, 200);
  await f.reaches(asked!.id, "succeeded");
  assert.deepEqual(f.calls, [{ slug: FETCH.slug, args: { query: "a" } }]);

  await f.set({ toolkit: "gmail", reads: "deny" });
  const refused = await f.run(FETCH.slug);
  assert.equal(refused.isError, true);
  assert.match(refused.text, /do not allow/);
  assert.equal((await f.run(EVENTS.slug)).isError, false, "another app keeps its own rule");
  assert.deepEqual(
    f.calls.map(({ slug }) => slug),
    [FETCH.slug, EVENTS.slug],
  );
  assert.equal((await f.requests()).length, 1, "a refused call leaves no request behind");
});

test("changes ask or are refused, and exceptions cover one tool", async (t) => {
  const f = await fixture(t);
  await f.set({ toolkit: "gmail", changes: "deny" });
  assert.equal((await f.run(SEND.slug)).isError, true);
  assert.equal((await f.run(MYSTERY.slug)).isError, true);
  assert.deepEqual(await f.requests(), []);

  await f.set({ toolkit: "gmail", tool: "gmail_send_email", mode: "ask" });
  assert.match((await f.run(SEND.slug)).text, /waits for the owner's approval/);
  assert.equal((await f.run(MYSTERY.slug)).isError, true);
  await f.set({ toolkit: "gmail", tool: LABELS.slug, mode: "deny" });
  assert.equal((await f.run(LABELS.slug)).isError, true);
  assert.equal((await f.run(FETCH.slug)).isError, false);

  for (const body of [
    { toolkit: "gmail", changes: "allow" },
    { toolkit: "gmail", tool: SEND.slug, mode: "allow" },
    { toolkit: "gmail", tool: MYSTERY.slug, mode: "allow" },
    { toolkit: "gmail", tool: EVENTS.slug, mode: "deny" },
    { toolkit: "gmail", tool: "GMAIL_MISSING", mode: "deny" },
    { toolkit: "gmail", tool: "COMPOSIO_REMOTE_BASH_TOOL", mode: "ask" },
    { toolkit: "slack", reads: "allow" },
  ])
    assert.equal((await f.settings(body)).status, 400, JSON.stringify(body));

  // An exception can go although the catalogue no longer has the tool.
  f.tools.splice(
    f.tools.findIndex(({ slug }) => slug === LABELS.slug),
    1,
  );
  const { toolkits } = await f.set({ toolkit: "gmail", tool: LABELS.slug, mode: null });
  assert.deepEqual(toolkits[0]?.exceptions, [{ tool: SEND.slug, mode: "ask" }]);
});

test("a tool that stops being read-only loses what an exception allowed", async (t) => {
  const f = await fixture(t);
  await f.set({ toolkit: "gmail", reads: "deny", tool: FETCH.slug, mode: "allow" });
  assert.equal((await f.run(FETCH.slug)).isError, false);
  f.tools.find(({ slug }) => slug === FETCH.slug)!.tags = ["readOnlyHint", "updateHint"];
  assert.match((await f.run(FETCH.slug)).text, /waits for the owner's approval/);
  await assert.rejects(f.service().execute(FETCH.slug, {}), /do not allow/);
  assert.equal(f.calls.length, 1);
});

test("changing a permission withdraws what waits or has not started, for that app only", async (t) => {
  const f = await fixture(t);
  // Holds the worker on the first request, so that the second stays approved without starting.
  const held = Promise.withResolvers<Outcome>();
  f.world.release = () => held.resolve({ status: "failed", error: "The test ended." });
  f.world.execute = () => held.promise;
  const ask = async (slug: string, args: object) => {
    const known = new Set((await f.requests()).map(({ id }) => id));
    await f.run(slug, args);
    const added = (await f.requests()).find(({ id }) => !known.has(id));
    assert.ok(added);
    return added;
  };
  const replayed = await f.invocation(f.opened().zorro.main);
  const running = await ask(SEND.slug, { n: 1 });
  await f.decision(running, "approve");
  await f.reaches(running.id, "running");
  const approved = await ask(SEND.slug, { n: 2 });
  await f.decision(approved, "approve");
  await f.run(SEND.slug, { n: 3 }, undefined, replayed);
  const pending = (await f.requests())[0]!;
  const other = await ask(REPLY.slug, { chat_id: "1", text: "Hi" });

  const unchanged = await f.set({ toolkit: "gmail", reads: "allow" });
  assert.deepEqual(unchanged.changes, [], "saving the same value is not a change");
  assert.equal((await f.reaches(pending.id, "pending")).status, "pending");

  const { changes } = await f.set({ toolkit: "gmail", background: "deny" });
  assert.equal(changes[0]?.revoked, 2);
  const status = Object.fromEntries((await f.requests()).map(({ id, status }) => [id, status]));
  assert.deepEqual(status, {
    [running.id]: "running",
    [approved.id]: "revoked",
    [pending.id]: "revoked",
    [other.id]: "pending",
  });
  assert.equal((await f.decision(pending, "approve")).status, 409);
  assert.deepEqual(
    (await f.opened().zorro.services.pendingApprovals?.())?.map(({ id }) => id),
    [other.id],
  );
  assert.match((await f.run(SEND.slug, { n: 3 }, undefined, replayed)).text, /is revoked/);

  held.resolve({ status: "succeeded", data: {} });
  await f.reaches(running.id, "succeeded");
  await delay(50);
  assert.deepEqual(f.calls, [{ slug: SEND.slug, args: { n: 1 } }]);
  const again = await ask(SEND.slug, { n: 3 });
  assert.notEqual(again.id, pending.id, "it can be asked again under the new permissions");
});

test("a permission that changes while the tool is looked up still counts", async (t) => {
  const f = await fixture(t);
  f.world.lookedUp = async () => {
    f.world.lookedUp = async () => {};
    await f.set({ toolkit: "gmail", changes: "deny" });
  };
  assert.equal((await f.run(SEND.slug)).isError, true);
  assert.deepEqual(await f.requests(), []);

  // The same just before an approved request would run.
  await f.set({ toolkit: "gmail", changes: "ask" });
  await f.run(SEND.slug);
  const [request] = await f.requests();
  f.world.lookedUp = async () => {
    f.world.lookedUp = async () => {};
    await f.set({ toolkit: "gmail", changes: "deny" });
  };
  await f.decision(request!, "approve");
  assert.match((await f.reaches(request!.id, "failed")).error ?? "", /do not allow/);
  assert.equal(f.calls.length, 0);
});

test("background reads have their own switch, for other plugins and for work the owner did not start", async (t) => {
  const f = await fixture(t);
  const side = await f.opened().zorro.conversation("schedule");
  assert.deepEqual(await f.service().execute(FETCH.slug, {}), { ok: true });
  assert.equal((await f.run(FETCH.slug, {}, side)).isError, false);

  await f.set({ toolkit: "gmail", background: "deny" });
  await assert.rejects(f.service().execute(FETCH.slug, {}), /do not allow/);
  assert.equal((await f.run(FETCH.slug, {}, side)).isError, true);
  assert.equal((await f.run(FETCH.slug)).isError, false, "the owner's own request still reads");
  assert.deepEqual(await f.service().execute(EVENTS.slug, {}), { ok: true }, "each app has its own switch");

  // Nobody is there to ask, so a plugin gets no further than the owner's own requests would without asking.
  await f.set({ toolkit: "gmail", background: "allow", reads: "ask" });
  await assert.rejects(f.service().execute(FETCH.slug, {}), /do not allow/);
  await f.set({ toolkit: "gmail", tool: FETCH.slug, mode: "allow" });
  assert.deepEqual(await f.service().execute(FETCH.slug, {}), { ok: true });
  await assert.rejects(f.service().execute(LABELS.slug, {}), /do not allow/);
});

test("the Telegram channel keeps working once it is on, and opens nothing else", async (t) => {
  const f = await fixture(t, { chat });
  const { ctx, harness, main, services } = f.opened().zorro;
  const sideChats = async () => (await services.threads!()).filter(({ id }) => id !== main.id);
  const texts = async (conversation: Conversation) =>
    (await history(conversation, ctx, 20)).map(({ role, text }) => [role, text]);
  const update = (id: number, from: string, text: string) => ({
    update_id: id,
    message: {
      message_id: id,
      date: Math.floor(Date.now() / 1000),
      from: { id: Number(from) },
      chat: { id: Number(from), type: "private" },
      text,
    },
  });
  const message = { chat_id: OWNER, text: "Hello" };
  const replies = async () =>
    (await f.settings()).data.toolkits.find(({ toolkit }) => toolkit === "telegram")?.replies;
  await assert.rejects(f.service().execute(REPLY.slug, message), /do not allow/, "the channel is off");
  await assert.rejects(f.service().execute(POLL.slug, { limit: 1 }), /do not allow/);
  assert.equal(await replies(), false);
  assert.equal(f.calls.length, 0);

  f.faux.setResponses([fauxAssistantMessage("Hello from Zorro")]);
  const on = await f.request("/api/channels", { channel: "telegram", enabled: true, owner: OWNER });
  assert.equal(on.status, 200, JSON.stringify(on.data));
  assert.deepEqual(await sideChats(), [], "no chat before there is a message");
  // Both arrive in one check, so the stranger's was seen by the time the owner's is answered.
  f.updates.push(update(6, "666", "Let me in"), update(7, OWNER, "Hi"));
  for (let attempt = 0; attempt < 500 && !f.of(REPLY.slug).length; attempt++) await delay(10);
  assert.deepEqual(f.of(REPLY.slug), [{ chat_id: OWNER, text: "Hello from Zorro" }]);
  assert.equal(await replies(), true);
  assert.deepEqual(await f.requests(), []);

  // The exchange is in the side chat of this account and owner. Main has none of it, nor is the stranger's anywhere.
  const [side, ...others] = await sideChats();
  assert.ok(side);
  assert.equal(others.length, 0);
  const binding = JSON.stringify([accountFor("telegram"), OWNER]);
  assert.equal(await harness.commit((tx) => channelMatches(tx, side.id, "telegram", binding), ctx), true);
  assert.deepEqual(await texts(side), [
    ["owner", "Hi"],
    ["zorro", "Hello from Zorro"],
  ]);
  assert.deepEqual(await texts(main), [], "nothing from Telegram enters the main chat");
  assert.equal(f.faux.state.callCount, 1);
  await assert.rejects(
    f.service().execute(REPLY.slug, message, "ca_another"),
    /not the expected one/,
    "a call for another account is not made",
  );

  // Only plain text, only to that chat, and only from the channel: the model still has to ask.
  for (const args of [
    { ...message, chat_id: "666" },
    { ...message, chat_id: Number(OWNER) },
    { ...message, reply_markup: {} },
    { chat_id: OWNER },
  ])
    await assert.rejects(f.service().execute(REPLY.slug, args), /do not allow/, JSON.stringify(args));
  await assert.rejects(f.service().execute(POLL.slug, { allowed_updates: [] }), /do not allow/);
  assert.match((await f.run(REPLY.slug, message)).text, /waits for the owner's approval/);

  await f.set({ toolkit: "telegram", changes: "deny" });
  await assert.rejects(f.service().execute(REPLY.slug, message), /do not allow/);
  assert.equal(await replies(), false);
  await f.set({ toolkit: "telegram", changes: "ask", background: "deny" });
  await assert.rejects(f.service().execute(POLL.slug, { limit: 1 }), /do not allow/);

  await f.set({ toolkit: "telegram", background: "allow" });
  await f.request("/api/channels", { channel: "telegram", enabled: false });
  await assert.rejects(f.service().execute(REPLY.slug, message), /do not allow/, "off again");
  assert.equal(f.of(REPLY.slug).length, 1);
});

test("permissions and their history survive a restart, without account ids or the key", async (t) => {
  const f = await fixture(t);
  await f.set({ toolkit: "gmail", reads: "ask", background: "deny" });
  await f.set({ toolkit: "gmail", tool: SEND.slug, mode: "deny" });
  const before = (await f.settings()).data;
  assert.deepEqual(
    before.changes.map(({ toolkit, what, from, to }) => [toolkit, what, from, to]),
    [
      ["gmail", SEND.slug, "none", "deny"],
      ["gmail", "reads", "allow", "ask"],
      ["gmail", "background", "allow", "deny"],
    ],
  );
  assert.doesNotMatch(JSON.stringify(before), new RegExp(`${KEY}|ca_gmail|owner-1`));

  await f.open();
  assert.deepEqual((await f.settings()).data, before);
  const state = await f.request<{ permissions: Permissions }>("/connections/state");
  assert.deepEqual(state.data.permissions, before);
  assert.equal((await f.run(SEND.slug)).isError, true);
});

test("strict permissions leave signing in and out to the owner", async (t) => {
  const f = await fixture(t);
  await f.set({ toolkit: "gmail", reads: "deny", changes: "deny", background: "deny" });
  assert.equal(await f.service().connected("gmail"), true);
  assert.equal((await f.request("/connections/connect", { toolkit: "gmail" })).status, 409);
  assert.equal((await f.request("/connections/disconnect", { toolkit: "gmail" })).status, 200);

  // Another site can post a form but not JSON.
  const form = await f.opened().fetch(
    new Request("http://localhost/connections/policy", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({ toolkit: "gmail", reads: "allow" }),
    }),
  );
  assert.equal(form.status, 400);
  assert.equal((await f.settings()).data.toolkits[0]?.reads, "deny");
});
