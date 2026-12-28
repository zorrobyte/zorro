/**
 * The inbox and the connections plugin together, as they run: a draft becomes a request, the owner decides, and Gmail is
 * asked at most once. Only Composio is a stand-in, and nothing here reaches the network.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { defineTask, type ToolExecutionApi } from "@earendil-works/pi-durable";
import type { AppTool, ConnectionsAdapter, Outcome } from "../plugins/connections/composio.ts";
import { createConnectionsPlugin } from "../plugins/connections/index.ts";
import { fits } from "../plugins/connections/owner-requests.ts";
import { Requests } from "../plugins/connections/requests.ts";
import type { Draft } from "../plugins/mail/compose.ts";
import mail from "../plugins/mail/index.ts";
import { loadConfig } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import { buildModels } from "../src/models.ts";
import type { Plugin, PluginParts } from "../src/plugin.ts";

process.env.COMPOSIO_API_KEY = "fixture-composio-key";
const HOUR = 3_600_000;

const text = { type: "string" };
const texts = { type: "array", items: text };
type Input = { type: string; properties: Record<string, unknown>; required: string[] };
const catalogue = (): (AppTool & { input: Input })[] => {
  const tool = (slug: string, tags: string[], properties: Record<string, unknown>, required: string[]) => ({
    slug,
    toolkit: "gmail",
    name: slug,
    description: `Does ${slug}.`,
    tags,
    version: "20261201_00",
    input: { type: "object", properties, required },
  });
  return [
    tool("GMAIL_FETCH_EMAILS", ["readOnlyHint"], { query: text }, []),
    tool("GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", ["readOnlyHint"], { message_id: text, format: text }, []),
    tool(
      "GMAIL_REPLY_TO_THREAD",
      ["openWorldHint"],
      {
        thread_id: text,
        recipient_email: text,
        extra_recipients: texts,
        cc: texts,
        bcc: texts,
        message_body: text,
        is_html: { type: "boolean" },
      },
      ["thread_id"],
    ),
    tool(
      "GMAIL_FORWARD_MESSAGE",
      ["openWorldHint"],
      { message_id: text, recipient_email: text, additional_text: text },
      ["message_id", "recipient_email"],
    ),
  ];
};

const draftOf = (more: Partial<Draft> = {}): Draft => ({
  key: randomUUID(),
  kind: "reply",
  messageId: "m1",
  account: "ca_first",
  to: ["ada@example.com"],
  cc: [],
  bcc: [],
  body: "Noon works.",
  ...more,
});
const replyArgs = {
  thread_id: "thread-m1",
  recipient_email: "ada@example.com",
  message_body: "Noon works.",
  is_html: false,
};

const placeholder = defineTask({
  name: "test.mail-connection-call",
  version: 1,
  initial: () => ({ phase: "start" as const }),
  phases: { start: async () => {} },
  abort: async () => {},
});

type Listed = {
  id: string;
  slug: string;
  status: string;
  digest: string;
  account: string;
  payload: string;
  error?: string;
};

async function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "zorro-mail-connection-"));
  const world = {
    account: "ca_first",
    tools: catalogue(),
    /** Composio cannot be reached. */
    down: false,
    /** Everything that is not a read, as it left Zorro. */
    sent: [] as { slug: string; args: Record<string, unknown>; account: string | undefined }[],
    send: async (_signal?: AbortSignal): Promise<Outcome> => ({ status: "succeeded", data: { id: "s1" } }),
  };
  const up = () => {
    if (world.down) throw new Error("Composio is down");
  };
  const adapter: ConnectionsAdapter = {
    connections: async (toolkits) => {
      up();
      return toolkits.map((toolkit) => ({
        toolkit,
        name: toolkit,
        connected: true,
        account: world.account,
        status: "ACTIVE",
      }));
    },
    authorize: async () => "https://connect.example.test/start",
    disconnect: async () => {},
    search: async () => world.tools,
    tool: async (slug) => {
      up();
      const found = world.tools.find((entry) => entry.slug === slug);
      if (!found) throw new Error(`Tool ${slug} not found`);
      return found;
    },
    execute: async (slug, args, account, signal) => {
      up();
      if (slug === "GMAIL_FETCH_EMAILS") return { status: "succeeded", data: { messages: [] } };
      if (slug === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID") {
        const id = String(args.message_id);
        return { status: "succeeded", data: { messageId: id, threadId: `thread-${id}` } };
      }
      world.sent.push({ slug, args, account });
      return world.send(signal);
    },
  };
  const create = createConnectionsPlugin(() => adapter);
  let parts: PluginParts = {};
  const connections: Plugin = async (...args) => {
    parts = await create(...args);
    return parts;
  };
  const { config } = loadConfig(home);
  let app: Awaited<ReturnType<typeof openZorro>> | undefined;
  t.after(async () => {
    await app?.close();
    rmSync(home, { recursive: true, force: true });
  });
  /** Starts Zorro on the same home, after stopping it if it runs. */
  const restart = async (userId = "owner-1") => {
    await app?.close();
    app = await openZorro({
      home,
      config: {
        ...config,
        plugins: { connections: { userId, toolkits: ["gmail"] }, mail: { enabled: true } },
      },
      models: buildModels({ ...config, providers: {} }),
      persona: "test",
      plugins: { connections, mail },
    });
  };
  await restart();
  const opened = () => {
    assert.ok(app);
    return app;
  };

  const ask = async (path: string, body?: unknown) => {
    const response = await opened().fetch(
      new Request(
        `http://localhost${path}`,
        body === undefined
          ? {}
          : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
      ),
    );
    return { status: response.status, data: (await response.json()) as Record<string, unknown> };
  };
  /** Newest first. */
  const requests = async () => (await ask("/connections/state")).data.requests as Listed[];
  const submit = async (draft: Draft) => {
    const { status, data } = await ask("/mail/submit", draft);
    assert.equal(status, 200, JSON.stringify(data));
    return data as { status: string; href: string };
  };
  const statusOf = async ({ key }: Draft) => (await ask(`/mail/submission?key=${key}`)).data.status;
  const reaches = async (draft: Draft, status: string) => {
    for (let attempt = 0; attempt < 300; attempt++) {
      if ((await statusOf(draft)) === status) return;
      await delay(10);
    }
    assert.fail(`Expected ${status}: ${JSON.stringify(await requests())}`);
  };
  const decide = ({ id, digest }: Pick<Listed, "id" | "digest">, decision = "approve") =>
    ask("/connections/decide", { id, digest, decision });
  /** Submits a draft and approves the request it became. */
  const approve = async (draft: Draft) => {
    await submit(draft);
    const [request] = await requests();
    assert.ok(request);
    assert.equal((await decide(request)).status, 200);
    return request;
  };
  const service = () => {
    const { ownerRequests } = opened().zorro.services;
    assert.ok(ownerRequests);
    return ownerRequests;
  };
  /** Calls one of the model's tools. */
  const use = async (name: string, args: object) => {
    const { main, ctx } = opened().zorro;
    const found = parts.extension?.tools?.find((entry) => entry.name === name);
    assert.ok(found);
    const taskId = await main.commit(
      (tx) => tx.createTask(placeholder, null, { ownership: { kind: "conversation" } }),
      ctx,
    );
    const api = { taskId, commit: main.commit.bind(main) } as ToolExecutionApi;
    const result = await found.execute(args, api, ctx);
    return (result as unknown as { output: { text: string }[] }).output[0]?.text ?? "";
  };
  return { world, opened, restart, ask, requests, submit, statusOf, reaches, decide, approve, service, use };
}

test("a confirmed draft waits for approval, across a restart, and is then sent once as it was shown", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.ask("/mail/inbox")).data.account, "ca_first");
  const draft = draftOf();
  assert.equal(await f.statusOf(draft), "none");

  // At the same time, and again after a restart, as when the answers were lost.
  const [first, second] = await Promise.all([f.submit(draft), f.submit(draft)]);
  assert.equal(first.status, "pending");
  assert.deepEqual(second, first);
  await f.restart();
  assert.deepEqual(await f.submit(draft), first);

  const listed = await f.requests();
  assert.equal(listed.length, 1);
  const [request] = listed as [Listed];
  assert.equal(first.href, `/connections#request-${request.id}`);
  assert.equal(request.slug, "GMAIL_REPLY_TO_THREAD");
  assert.equal(request.account, "ca_first");
  assert.deepEqual(JSON.parse(request.payload), replyArgs);
  assert.deepEqual(
    (await f.opened().zorro.services.pendingApprovals?.())?.map(({ id }) => id),
    [request.id],
  );
  assert.equal((await f.decide({ id: request.id, digest: "0".repeat(64) })).status, 409);
  assert.equal(f.world.sent.length, 0, "nothing is sent before the owner approves");

  assert.equal((await f.decide(request)).status, 200);
  await f.reaches(draft, "sent");
  assert.equal((await f.decide(request)).status, 409);
  assert.deepEqual(await f.submit(draft), { ...first, status: "sent" });
  await f.restart();
  assert.deepEqual(await f.submit(draft), { ...first, status: "sent" });
  assert.deepEqual(f.world.sent, [{ slug: "GMAIL_REPLY_TO_THREAD", args: replyArgs, account: "ca_first" }]);
});

test("a key stands for one draft, and a new key is a new request", async (t) => {
  const f = await fixture(t);
  const draft = draftOf();
  const first = await f.submit(draft);
  for (const more of [{ body: "One works." }, { to: ["eve@example.com"] }, { kind: "forward" as const }]) {
    const changed = await f.ask("/mail/submit", { ...draft, ...more });
    assert.equal(changed.status, 409);
    assert.match(String(changed.data.error), /already submitted/);
  }
  assert.equal((await f.requests()).length, 1);
  const again = await f.submit({ ...draft, key: randomUUID() });
  assert.notEqual(again.href, first.href);
  assert.equal((await f.requests()).length, 2);
  assert.equal(f.world.sent.length, 0);
});

test("a send whose result was lost stays uncertain and is not repeated", async (t) => {
  const f = await fixture(t);
  f.world.send = async () => {
    throw new Error("The connection was lost");
  };
  const lost = draftOf();
  await f.approve(lost);
  await f.reaches(lost, "uncertain");
  assert.equal((await f.submit(lost)).status, "uncertain");

  // Stopped while Gmail is being asked.
  f.world.send = async (signal) => {
    await delay(30_000, undefined, { signal });
    return { status: "succeeded", data: {} };
  };
  const cut = draftOf();
  const request = await f.approve(cut);
  for (let attempt = 0; attempt < 300 && f.world.sent.length < 2; attempt++) await delay(10);
  assert.equal(f.world.sent.length, 2);
  await f.restart();
  assert.equal(await f.statusOf(cut), "uncertain");

  // What a crash leaves behind: marked as running, with nobody to say how it ended.
  const { harness, ctx } = f.opened().zorro;
  await harness.commit(async (tx) => {
    const record = (await tx.doc(Requests)).requests.find(({ id }) => id === request.id);
    assert.ok(record);
    record.status = "running";
  }, ctx);
  await f.restart();
  assert.equal((await f.submit(cut)).status, "uncertain");
  assert.equal((await f.decide(request)).status, 409);
  assert.equal(f.world.sent.length, 2);
});

test("a key outlives its request when old requests are dropped", async (t) => {
  const f = await fixture(t);
  const draft = draftOf();
  const request = await f.approve(draft);
  await f.reaches(draft, "sent");
  const { harness, ctx } = f.opened().zorro;
  await harness.commit(async (tx) => {
    const { requests } = await tx.doc(Requests);
    const now = Date.now();
    requests[0]!.expiresAt = now - 1;
    while (requests.length < 200)
      requests.push({
        id: `filler-${requests.length}`,
        slug: "GMAIL_SEND_EMAIL",
        name: "Filler",
        toolkit: "gmail",
        version: "1",
        account: "ca_first",
        payload: "{}",
        digest: "filler",
        status: "denied",
        createdAt: now,
        updatedAt: now,
        expiresAt: now + HOUR,
      });
  }, ctx);

  const next = draftOf();
  await f.submit(next);
  const listed = await f.requests();
  assert.equal(listed.length, 200);
  assert.equal(
    listed.some(({ id }) => id === request.id),
    false,
  );
  for (let round = 0; round < 2; round++) {
    assert.equal(await f.statusOf(draft), "sent");
    assert.deepEqual(await f.submit(draft), { status: "sent", href: `/connections#request-${request.id}` });
    assert.equal((await f.ask("/mail/submit", { ...draft, body: "Other" })).status, 409);
    assert.equal(await f.statusOf(next), "pending");
    await f.restart();
  }
  assert.equal(f.world.sent.length, 1);
});

test("an approval does not carry over to another account, tool version or user id", async (t) => {
  const f = await fixture(t);
  const failed = async (draft: Draft) => {
    await f.reaches(draft, "failed");
    assert.match((await f.requests())[0]?.error ?? "", /changed after the request/);
  };

  const account = draftOf();
  await f.submit(account);
  const [first] = await f.requests();
  f.world.account = "ca_second";
  const stale = await f.ask("/mail/submit", draftOf());
  assert.equal(stale.status, 409);
  assert.match(String(stale.data.error), /another account/);
  assert.equal((await f.requests()).length, 1);
  await f.decide(first!);
  await failed(account);

  f.world.account = "ca_first";
  const version = draftOf();
  await f.submit(version);
  const [second] = await f.requests();
  for (const tool of f.world.tools) tool.version = "20261224_00";
  await f.decide(second!);
  await failed(version);

  const signer = draftOf();
  await f.submit(signer);
  const [third] = await f.requests();
  await f.restart("owner-2");
  await f.decide(third!);
  await failed(signer);
  assert.equal(f.world.sent.length, 0);
});

test("denying changes or the tool refuses a draft and withdraws what waits", async (t) => {
  const f = await fixture(t);
  const waiting = draftOf();
  await f.submit(waiting);
  const tool = "GMAIL_REPLY_TO_THREAD";
  for (const [deny, undo] of [
    [{ changes: "deny" }, { changes: "ask" }],
    [
      { tool, mode: "deny" },
      { tool, mode: null },
    ],
  ]) {
    assert.equal((await f.ask("/connections/policy", { toolkit: "gmail", ...deny })).status, 200);
    assert.equal(await f.statusOf(waiting), "withdrawn");
    const draft = draftOf();
    const refused = await f.ask("/mail/submit", draft);
    assert.equal(refused.status, 409);
    assert.match(String(refused.data.error), /permissions/);
    assert.equal(await f.statusOf(draft), "none");
    // What was made before is still told, and does not come back to life.
    assert.equal((await f.submit(waiting)).status, "withdrawn");
    assert.equal((await f.ask("/connections/policy", { toolkit: "gmail", ...undo })).status, 200);
    assert.equal((await f.submit(waiting)).status, "withdrawn");
    // A refusal used up nothing, so the same draft can be submitted once it is allowed.
    assert.equal((await f.submit(draft)).status, "pending");
  }
  assert.equal(f.world.sent.length, 0);
});

test("arguments that no longer fit the catalogue are refused", async (t) => {
  const reply = catalogue().find(({ slug }) => slug === "GMAIL_REPLY_TO_THREAD")!.input;
  assert.equal(fits(reply, replyArgs), true);
  const { message_body: _renamed, ...others } = reply.properties;
  for (const input of [
    { ...reply, properties: others },
    { ...reply, required: ["thread_id", "subject"] },
    { ...reply, properties: { ...reply.properties, is_html: text } },
    { ...reply, properties: others, additionalProperties: true },
    { type: "object" },
    { ...reply, properties: { ...reply.properties, message_body: { $ref: "#/$defs/gone" } } },
    undefined,
  ])
    assert.equal(fits(input, replyArgs), false, JSON.stringify(input));

  const f = await fixture(t);
  f.world.tools.find(({ slug }) => slug === "GMAIL_REPLY_TO_THREAD")!.input.properties = others;
  const draft = draftOf();
  const refused = await f.ask("/mail/submit", draft);
  assert.equal(refused.status, 409);
  assert.match(String(refused.data.error), /changed how Gmail is used/);
  assert.equal(await f.statusOf(draft), "none");
  assert.equal((await f.submit(draftOf({ kind: "forward" }))).status, "pending");
  assert.equal(f.world.sent.length, 0);
});

test("the service only records, also for a read, and knows its keys while Composio is down", async (t) => {
  const f = await fixture(t);
  const read = {
    key: randomUUID(),
    toolkit: "gmail",
    slug: "GMAIL_FETCH_EMAILS",
    args: { query: "in:inbox" },
    account: "ca_first",
  };
  const made = await f.service().submit(read);
  assert.ok("id" in made);
  assert.equal(made.status, "pending");
  assert.equal(await f.service().account("slack"), undefined, "an app that is not enabled");
  assert.deepEqual(await f.service().submit({ ...read, key: randomUUID(), account: "ca_second" }), {
    refused: "stale",
  });

  f.world.down = true;
  await f.restart();
  assert.deepEqual(await f.service().submit(read), made);
  assert.deepEqual(await f.service().find(read.key), made);
  const unknown = randomUUID();
  await assert.rejects(f.service().submit({ ...read, key: unknown }));
  assert.equal(await f.service().find(unknown), undefined);
});

test("the model is not told of the owner's requests, even when it asks for the same", async (t) => {
  const f = await fixture(t);
  const draft = draftOf();
  await f.submit(draft);
  const [own] = await f.requests();
  assert.ok(own);
  const overview = await f.use("connection_status", {});
  assert.match(overview, /Latest requests:\nnone/);
  assert.match(await f.use("connection_status", { id: own.id }), /not found/);

  const asked = await f.use("connection_run", { tool: own.slug, arguments: replyArgs });
  assert.match(asked, /waits for the owner's approval/);
  assert.equal(asked.includes(own.id), false);
  assert.equal((await f.requests()).length, 2);
  await f.decide(own);
  await f.reaches(draft, "sent");
  assert.equal((await f.use("connection_status", {})).includes(own.id), false);
  assert.equal(f.world.sent.length, 1);
});
