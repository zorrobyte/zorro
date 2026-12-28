/**
 * Editing a draft that waits for approval: what the mail plugin checks, asks for and tells the owner. The approval store
 * is a stand-in that records what it is asked. mail-revise-connection.test.ts covers the real one.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import type { Draft } from "../plugins/mail/compose.ts";
import mail from "../plugins/mail/index.ts";
import type { OwnerRevision, Recorded, Refusal } from "../plugins/mail/requests.ts";
import { loadConfig } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import { buildModels } from "../src/models.ts";
import type { Plugin } from "../src/plugin.ts";

type Edit = Draft & { replaces: string };
const editOf = (more: Partial<Edit> = {}): Edit => ({
  key: randomUUID(),
  replaces: randomUUID(),
  kind: "reply",
  messageId: "m1",
  account: "ca_first",
  to: ["ada@example.com"],
  cc: [],
  bcc: [],
  body: "One works better.",
  ...more,
});

async function fixture(t: TestContext, { enabled = true, editing = true } = {}) {
  const home = mkdtempSync(join(tmpdir(), "zorro-revise-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const world = {
    account: "ca_first" as string | undefined,
    calls: [] as string[],
    submitted: 0,
    revised: [] as OwnerRevision[],
    source: (id: string): unknown => ({ messageId: id, threadId: `thread-${id}` }),
    answer: async (): Promise<Recorded | Refusal> => ({ id: "r2", status: "pending" }),
  };
  const connections: Plugin = (zorro) => {
    zorro.services.composio = {
      connected: async () => world.account !== undefined,
      async execute(slug, args) {
        world.calls.push(slug);
        return world.source(String(args.message_id));
      },
    };
    zorro.services.ownerRequests = {
      account: async () => world.account,
      async submit() {
        world.submitted++;
        return { id: "r1", status: "pending" };
      },
      find: async () => undefined,
      ...(editing
        ? {
            async revise(revision: OwnerRevision) {
              world.revised.push(revision);
              return world.answer();
            },
          }
        : {}),
    };
    return {};
  };
  const { config } = loadConfig(home);
  const app = await openZorro({
    home,
    config: { ...config, plugins: { mail: { enabled } } },
    models: buildModels({ ...config, providers: {} }),
    persona: "test",
    plugins: { connections, mail },
  });
  t.after(() => app.close());
  const revise = async (body: unknown, type = "application/json") => {
    const response = await app.fetch(
      new Request("http://localhost/mail/revise", {
        method: "POST",
        headers: { "content-type": type },
        body: JSON.stringify(body),
      }),
    );
    return { status: response.status, data: (await response.json()) as Record<string, unknown> };
  };
  return { app, world, revise };
}

test("an edit asks for one replacement of the exact call, and only reads Gmail", async (t) => {
  const { world, revise } = await fixture(t);
  const reply = editOf({ to: ["ada@example.com", "bob@example.com"] });
  assert.deepEqual(await revise(reply), {
    status: 200,
    data: { status: "pending", href: "/connections#request-r2" },
  });
  const forward = editOf({ kind: "forward", body: "See below" });
  assert.equal((await revise(forward)).status, 200);
  assert.deepEqual(world.revised, [
    {
      key: reply.key,
      replaces: reply.replaces,
      keep: ["thread_id"],
      toolkit: "gmail",
      account: "ca_first",
      slug: "GMAIL_REPLY_TO_THREAD",
      args: {
        thread_id: "thread-m1",
        recipient_email: "ada@example.com",
        extra_recipients: ["bob@example.com"],
        message_body: "One works better.",
        is_html: false,
      },
    },
    {
      key: forward.key,
      replaces: forward.replaces,
      keep: ["message_id"],
      toolkit: "gmail",
      account: "ca_first",
      slug: "GMAIL_FORWARD_MESSAGE",
      args: { message_id: "m1", recipient_email: "ada@example.com", additional_text: "See below" },
    },
  ]);
  assert.equal(world.submitted, 0, "an edit is never a second submission");
  assert.deepEqual([...new Set(world.calls)], ["GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID"]);
});

test("an edit must be a valid draft with a key of its own, and name the request it replaces", async (t) => {
  const { app, world, revise } = await fixture(t);
  const { replaces: _none, ...unnamed } = editOf();
  const key = randomUUID();
  const refused: [unknown, RegExp][] = [
    [unnamed, /key of the request to edit/],
    [editOf({ replaces: "r1" }), /key of the request to edit/],
    [editOf({ key, replaces: key }), /new key/],
    [editOf({ to: [] }), /at least one address/],
    [editOf({ to: ["Ada <ada@example.com>"] }), /not a plain email address/],
    [editOf({ body: " " }), /Write a message/],
    [{ ...editOf(), slug: "GMAIL_SEND_EMAIL" }, /could not be read/],
    [{ ...editOf(), threadId: "chosen-by-the-page" }, /could not be read/],
    [[], /could not be read/],
  ];
  for (const [body, message] of refused) {
    const answer = await revise(body);
    assert.equal(answer.status, 400, JSON.stringify(body));
    assert.match(String(answer.data.error), message);
  }
  assert.equal((await revise(editOf(), "text/plain")).status, 400, "a form of another site");
  assert.equal((await app.fetch(new Request("http://localhost/mail/revise"))).status, 404);
  assert.equal(app.zorro.get!("/mail/revise"), undefined);
  assert.equal(world.revised.length, 0);
});

test("a changed account or message stops an edit before the store is asked", async (t) => {
  const { world, revise } = await fixture(t);
  for (const account of ["ca_second", undefined]) {
    world.account = account;
    const answer = await revise(editOf());
    assert.equal(answer.status, 409);
    assert.match(String(answer.data.error), /another account, or not at all/);
  }
  assert.equal(world.calls.length, 0);
  world.account = "ca_first";
  world.source = () => ({ messageId: "m2", threadId: "thread-m2" });
  assert.match(String((await revise(editOf())).data.error), /no longer has the original/);
  world.source = () => {
    throw new Error("x-api-key: fake-key-7c2e");
  };
  const failed = await revise(editOf());
  assert.equal(failed.status, 502);
  assert.doesNotMatch(JSON.stringify(failed), /fake-key/);
  assert.equal(world.revised.length, 0);
});

test("each refusal is told, and a lost answer is neither a success nor quoted", async (t) => {
  const { world, revise } = await fixture(t);
  const told: [Refusal["refused"], RegExp][] = [
    ["stale", /another account/],
    ["conflict", /already submitted/],
    ["schema", /changed how Gmail is used/],
    ["denied", /permissions/],
    ["settled", /no longer waits for approval/],
    ["other", /not found, or it is about something else/],
  ];
  for (const [refusal, message] of told) {
    world.answer = async () => ({ refused: refusal });
    const answer = await revise(editOf());
    assert.equal(answer.status, 409, refusal);
    assert.match(String(answer.data.error), message);
  }
  world.answer = async () => {
    throw new Error("x-api-key: fake-key-7c2e");
  };
  const lost = await revise(editOf());
  assert.equal(lost.status, 502);
  assert.match(String(lost.data.error), /not known whether/);
  assert.doesNotMatch(JSON.stringify(lost), /fake-key/);
  assert.equal(world.submitted, 0);
});

test("nothing can be edited while mail is off or the store cannot replace a request", async (t) => {
  for (const [options, message] of [
    [{ enabled: false }, /Mail is off/],
    [{ editing: false }, /cannot edit a request/],
  ] as const) {
    const { world, revise } = await fixture(t, options);
    const answer = await revise(editOf());
    assert.equal(answer.status, 503);
    assert.match(String(answer.data.error), message);
    assert.equal(world.revised.length + world.submitted, 0, "it does not fall back to a second request");
  }
});
