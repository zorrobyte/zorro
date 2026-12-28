/**
 * Editing a draft that waits for approval, with the real approval store of the connections plugin. Only Composio is a
 * stand-in, and nothing here reaches the network.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { AppTool, ConnectionsAdapter } from "../plugins/connections/composio.ts";
import { createConnectionsPlugin } from "../plugins/connections/index.ts";
import { type AppRequest, OwnerKeys, Requests } from "../plugins/connections/requests.ts";
import type { Draft } from "../plugins/mail/compose.ts";
import mail from "../plugins/mail/index.ts";
import { loadConfig } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import { buildModels } from "../src/models.ts";

process.env.COMPOSIO_API_KEY = "fixture-composio-key";
const HOUR = 3_600_000;

const text = { type: "string" };
const texts = { type: "array", items: text };
const tool = (slug: string, tags: string[], properties: Record<string, unknown>): AppTool => ({
  slug,
  toolkit: "gmail",
  name: slug,
  description: `Does ${slug}.`,
  tags,
  version: "20261201_00",
  input: { type: "object", properties, required: [] },
});
const TOOLS = [
  tool("GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", ["readOnlyHint"], { message_id: text, format: text }),
  tool("GMAIL_REPLY_TO_THREAD", ["openWorldHint"], {
    thread_id: text,
    recipient_email: text,
    extra_recipients: texts,
    cc: texts,
    bcc: texts,
    message_body: text,
    is_html: { type: "boolean" },
  }),
  tool("GMAIL_FORWARD_MESSAGE", ["openWorldHint"], {
    message_id: text,
    recipient_email: text,
    additional_text: text,
  }),
];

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
/** The draft as it was edited, with a key of its own. */
const edited = (draft: Draft, more: Partial<Draft> = {}): Draft => ({
  ...draft,
  key: randomUUID(),
  body: "One works better.",
  ...more,
});

async function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "zorro-revise-connection-"));
  const world = {
    /** The user id in config.yaml, as the next start reads it. */
    userId: "owner-1",
    account: "ca_first",
    connected: true,
    /** Everything that is not a read, as it left Zorro. */
    sent: [] as { slug: string; args: Record<string, unknown>; account: string | undefined }[],
  };
  const adapter: ConnectionsAdapter = {
    connections: async (toolkits) =>
      toolkits.map((toolkit) => ({
        toolkit,
        name: toolkit,
        connected: world.connected,
        account: world.account,
        status: world.connected ? "ACTIVE" : "EXPIRED",
      })),
    authorize: async () => "https://connect.example.test/start",
    disconnect: async () => {},
    search: async () => TOOLS,
    tool: async (slug) => {
      const found = TOOLS.find((entry) => entry.slug === slug);
      if (!found) throw new Error(`Tool ${slug} not found`);
      return found;
    },
    execute: async (slug, args, account) => {
      if (slug === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID") {
        const id = String(args.message_id);
        return { status: "succeeded", data: { messageId: id, threadId: `thread-${id}` } };
      }
      world.sent.push({ slug, args, account });
      return { status: "succeeded", data: { id: "s1" } };
    },
  };
  const { config } = loadConfig(home);
  let app: Awaited<ReturnType<typeof openZorro>> | undefined;
  t.after(async () => {
    await app?.close();
    rmSync(home, { recursive: true, force: true });
  });
  const restart = async () => {
    await app?.close();
    app = await openZorro({
      home,
      config: {
        ...config,
        plugins: { connections: { userId: world.userId, toolkits: ["gmail"] }, mail: { enabled: true } },
      },
      models: buildModels({ ...config, providers: {} }),
      persona: "test",
      plugins: { connections: createConnectionsPlugin(() => adapter), mail },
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
  const requests = async () => (await ask("/connections/state")).data.requests as AppRequest[];
  const requestOf = async ({ key }: Draft) => {
    const found = (await requests()).filter((entry) => entry.key === key);
    assert.equal(found.length, 1);
    return found[0]!;
  };
  const submit = async (draft: Draft) => {
    assert.equal((await ask("/mail/submit", draft)).status, 200);
    return draft;
  };
  const statusOf = async ({ key }: Draft) => (await ask(`/mail/submission?key=${key}`)).data.status;
  return {
    world,
    restart,
    ask,
    requests,
    requestOf,
    submit,
    statusOf,
    revise: (replaces: Draft | string, draft: Draft) =>
      ask("/mail/revise", { ...draft, replaces: typeof replaces === "string" ? replaces : replaces.key }),
    decide: ({ id, digest }: AppRequest, decision = "approve") =>
      ask("/connections/decide", { id, digest, decision }),
    reaches: async (draft: Draft, status: string) => {
      for (let attempt = 0; attempt < 300; attempt++) {
        if ((await statusOf(draft)) === status) return;
        await delay(10);
      }
      assert.fail(`Expected ${status}: ${JSON.stringify(await requests())}`);
    },
    /** What is kept for a key once its request is dropped. */
    keyOf: ({ key }: Draft) => {
      const { harness, ctx } = opened().zorro;
      return harness.snapshot(OwnerKeys, key, ctx);
    },
    /** Changes the stored requests directly, as time or a fault would. */
    store: (change: (stored: AppRequest[]) => void) => {
      const { harness, ctx } = opened().zorro;
      return harness.commit(async (tx) => change((await tx.doc(Requests)).requests), ctx);
    },
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

/** The edit is refused and has left no trace: its key is unused, and nothing was sent. */
async function refused(f: Fixture, replaces: Draft | string, draft: Draft, message: RegExp) {
  const { length } = await f.requests();
  const sent = f.world.sent.length;
  const answer = await f.revise(replaces, draft);
  assert.equal(answer.status, 409, JSON.stringify(answer.data));
  assert.match(String(answer.data.error), message);
  assert.equal(await f.statusOf(draft), "none");
  assert.equal((await f.requests()).length, length);
  assert.equal(f.world.sent.length, sent);
}
/** Fills the list with requests that are all too recent to be dropped. */
function fill(stored: AppRequest[]) {
  const now = Date.now();
  while (stored.length < 200)
    stored.push({
      id: `filler-${stored.length}`,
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
}
const SETTLED = /no longer waits for approval/;
const OTHER = /not found, or it is about something else/;

test("an edit withdraws the old request, and only the edited one can be approved and sent", async (t) => {
  const f = await fixture(t);
  const draft = await f.submit(draftOf());
  const old = await f.requestOf(draft);
  const edit = edited(draft, { to: ["bob@example.com"] });
  const answer = await f.revise(draft, edit);
  assert.equal(answer.status, 200, JSON.stringify(answer.data));
  const fresh = await f.requestOf(edit);
  assert.deepEqual(answer.data, { status: "pending", href: `/connections#request-${fresh.id}` });
  assert.notEqual(fresh.id, old.id);
  assert.notEqual(fresh.digest, old.digest);
  assert.equal(await f.statusOf(draft), "withdrawn");
  assert.deepEqual(
    await f.requestOf(draft),
    {
      ...old,
      status: "revoked",
      updatedAt: fresh.createdAt,
      error: "You edited it. The edited request took its place.",
    },
    "withdrawn when the new one was made, and what was asked before is not rewritten",
  );
  assert.equal((await f.keyOf(draft))?.status, "revoked");

  // Neither the old request nor its digest on the new one can approve anything.
  assert.equal((await f.decide(old)).status, 409);
  assert.equal((await f.decide({ ...old, id: fresh.id })).status, 409);
  await delay(50);
  assert.equal(f.world.sent.length, 0, "an edit runs nothing");

  assert.equal((await f.decide(fresh)).status, 200);
  await f.reaches(edit, "sent");
  assert.deepEqual(f.world.sent, [
    {
      slug: "GMAIL_REPLY_TO_THREAD",
      account: "ca_first",
      args: {
        thread_id: "thread-m1",
        recipient_email: "bob@example.com",
        message_body: "One works better.",
        is_html: false,
      },
    },
  ]);
});

test("the same edit again is the same request, also after a restart; its key means nothing else", async (t) => {
  const f = await fixture(t);
  const draft = await f.submit(draftOf());
  const unrelated = await f.submit(draftOf({ body: "Another reply." }));
  const edit = edited(draft);
  const [first, second] = await Promise.all([f.revise(draft, edit), f.revise(draft, edit)]);
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.deepEqual(second, first);
  await f.restart();
  assert.deepEqual(await f.revise(draft, edit), first);
  assert.equal((await f.requests()).length, 3);

  for (const answer of [
    await f.revise(draft, { ...edit, body: "Changed again." }),
    await f.revise(unrelated, edit),
    await f.ask("/mail/submit", edit),
    await f.revise(draft, unrelated),
  ]) {
    assert.equal(answer.status, 409);
    assert.match(String(answer.data.error), /already submitted/);
  }
  assert.equal(await f.statusOf(unrelated), "pending");
  assert.equal(await f.statusOf(edit), "pending");
  assert.equal(f.world.sent.length, 0);
});

test("of two different edits at once one wins, and a later one must start from it", async (t) => {
  const f = await fixture(t);
  const draft = await f.submit(draftOf());
  const edits = [edited(draft, { body: "First." }), edited(draft, { body: "Second." })] as const;
  const answers = await Promise.all(edits.map((edit) => f.revise(draft, edit)));
  assert.deepEqual(answers.map(({ status }) => status).sort(), [200, 409]);
  const won = edits[answers[0]!.status === 200 ? 0 : 1];
  const open = async () => (await f.requests()).filter(({ status }) => status === "pending");
  assert.deepEqual(
    (await open()).map(({ key }) => key),
    [won.key],
  );
  await refused(f, draft, edited(draft), SETTLED);
  const last = edited(won, { body: "Third." });
  assert.equal((await f.revise(won, last)).status, 200);
  assert.deepEqual(
    (await open()).map(({ key }) => key),
    [last.key],
  );
});

test("a request that was decided, ran or expired cannot be edited", async (t) => {
  const f = await fixture(t);
  const sent = await f.submit(draftOf());
  await f.decide(await f.requestOf(sent));
  await f.reaches(sent, "sent");
  await refused(f, sent, edited(sent), SETTLED);

  const declined = await f.submit(draftOf());
  await f.decide(await f.requestOf(declined), "deny");
  await refused(f, declined, edited(declined), SETTLED);

  const waiting = await f.submit(draftOf());
  for (const status of ["approved", "running", "uncertain", "failed"] as const) {
    await f.store((stored) => {
      stored.find(({ key }) => key === waiting.key)!.status = status;
    });
    await refused(f, waiting, edited(waiting), SETTLED);
    assert.equal((await f.requestOf(waiting)).status, status);
  }

  const late = await f.submit(draftOf());
  await f.store((stored) => {
    stored.find(({ key }) => key === late.key)!.expiresAt = Date.now() - 1;
  });
  await refused(f, late, edited(late), SETTLED);
  assert.equal(await f.statusOf(late), "expired");
});

test("an approval and an edit at the same time never both count", async (t) => {
  const f = await fixture(t);
  for (let round = 0; round < 5; round++) {
    const draft = await f.submit(draftOf({ body: `Round ${round}` }));
    const edit = edited(draft);
    const before = f.world.sent.length;
    const request = await f.requestOf(draft);
    const [revision, decision] = await Promise.all([f.revise(draft, edit), f.decide(request)]);
    assert.deepEqual([revision.status, decision.status].sort(), [200, 409]);
    if (decision.status === 200) {
      await f.reaches(draft, "sent");
      assert.equal(await f.statusOf(edit), "none");
      assert.equal(f.world.sent.at(-1)?.args.message_body, `Round ${round}`);
    } else {
      assert.equal(await f.statusOf(draft), "withdrawn");
      assert.equal(await f.statusOf(edit), "pending");
    }
    assert.equal(f.world.sent.length, before + (decision.status === 200 ? 1 : 0));
  }
});

test("an edit cannot replace another request, or one that is not clear", async (t) => {
  const f = await fixture(t);
  const draft = await f.submit(draftOf());
  await refused(f, randomUUID(), edited(draft), OTHER);
  await refused(f, (await f.requestOf(draft)).id, edited(draft), OTHER);
  await refused(f, draft, edited(draft, { messageId: "m2" }), OTHER);
  await refused(f, draft, edited(draft, { kind: "forward" }), OTHER);
  assert.equal(await f.statusOf(draft), "pending");

  const forward = await f.submit(draftOf({ kind: "forward" }));
  await refused(f, forward, edited(forward, { messageId: "m2" }), OTHER);
  assert.equal((await f.revise(forward, edited(forward))).status, 200);

  await f.store((stored) => {
    const one = stored.find(({ key }) => key === draft.key)!;
    stored.push({ ...one, id: randomUUID() });
  });
  await refused(f, draft, edited(draft), OTHER);
  const twins = (await f.requests()).filter(({ key }) => key === draft.key);
  assert.deepEqual(
    twins.map(({ status }) => status),
    ["pending", "pending"],
  );
});

test("another account, a lost connection and the owner's permissions stop an edit", async (t) => {
  const f = await fixture(t);
  const draft = await f.submit(draftOf());
  f.world.connected = false;
  await refused(f, draft, edited(draft), /not at all/);
  f.world.connected = true;
  f.world.account = "ca_second";
  await refused(f, draft, edited(draft), /another account/);
  // Written for the account connected now, but the request it names is that of the other one.
  await refused(f, draft, edited(draft, { account: "ca_second" }), OTHER);
  f.world.account = "ca_first";
  assert.equal(await f.statusOf(draft), "pending");

  const deny = { toolkit: "gmail", changes: "deny" };
  assert.equal((await f.ask("/connections/policy", deny)).status, 200);
  await refused(f, draft, edited(draft), /permissions/);
  assert.equal(await f.statusOf(draft), "withdrawn");
});

test("another user id cannot edit a request, or use the key of an earlier edit", async (t) => {
  const f = await fixture(t);
  const draft = await f.submit(draftOf());
  const other = await f.submit(draftOf({ body: "Another reply." }));
  const edit = edited(draft);
  assert.equal((await f.revise(draft, edit)).status, 200);

  // The connected account has the same id, so only the user id tells the two apart.
  f.world.userId = "owner-2";
  await f.restart();
  await refused(f, other, edited(other), OTHER);
  await refused(f, edit, edited(edit), OTHER);
  const again = await f.revise(draft, edit);
  assert.equal(again.status, 409);
  assert.match(String(again.data.error), /already submitted/);

  f.world.userId = "owner-1";
  await f.restart();
  assert.equal(await f.statusOf(edit), "pending");
  assert.equal((await f.revise(other, edited(other))).status, 200);
  assert.equal(f.world.sent.length, 0);
});

test("a key stays with the request it made, also when that is dropped or is not the one stored", async (t) => {
  const f = await fixture(t);
  const draft = await f.submit(draftOf());
  const edit = edited(draft);
  const first = await f.revise(draft, edit);
  assert.equal(first.status, 200, JSON.stringify(first.data));
  // Only the withdrawn request is old enough to make room for the next one.
  await f.store((stored) => {
    stored.find(({ key }) => key === draft.key)!.expiresAt = Date.now() - 1;
    fill(stored);
  });
  const next = await f.submit(draftOf({ body: "Another reply." }));
  assert.equal((await f.requests()).filter(({ key }) => key === draft.key).length, 0);
  assert.equal(await f.statusOf(draft), "withdrawn");
  await refused(f, draft, edited(draft), OTHER);
  assert.equal((await f.ask("/mail/submit", draft)).data.status, "withdrawn", "the key makes nothing new");
  assert.deepEqual(await f.revise(draft, edit), first);

  await f.store((stored) => {
    stored.find(({ key }) => key === next.key)!.id = randomUUID();
  });
  await refused(f, next, edited(next), OTHER);
  assert.equal((await f.requestOf(next)).status, "pending");
});

test("when the new request cannot be recorded, the old one still waits", async (t) => {
  const f = await fixture(t);
  const draft = await f.submit(draftOf());
  const old = await f.requestOf(draft);
  await f.store(fill);
  const edit = edited(draft);
  assert.equal((await f.revise(draft, edit)).status, 502);
  assert.deepEqual(await f.requestOf(draft), old, "nothing about it has changed");
  assert.equal((await f.keyOf(draft))?.status, "pending");
  assert.equal(await f.statusOf(edit), "none");

  await f.store((stored) => {
    stored.pop();
  });
  assert.equal((await f.revise(draft, edit)).status, 200, "the same edit can be tried again");
  assert.equal(await f.statusOf(draft), "withdrawn");
  assert.equal(f.world.sent.length, 0);
});
