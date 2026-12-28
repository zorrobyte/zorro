import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { gateway } from "../app/gateway.ts";
import mail from "../plugins/mail/index.ts";
import { MAX_BODY, MAX_MESSAGES, type MailMessage, parseInbox, plainText } from "../plugins/mail/message.ts";
import { loadConfig } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import { buildModels } from "../src/models.ts";
import type { Plugin } from "../src/plugin.ts";
import { serve } from "../src/server.ts";

type Inbox = { messages: MailMessage[]; error?: string; disabled?: boolean };

const email = (id: string, more: object = {}) => ({
  messageId: id,
  threadId: `thread-${id}`,
  sender: "Ada <ada@example.com>",
  to: "owner@example.com",
  subject: "Lunch",
  messageTimestamp: "2026-12-20T10:00:00Z",
  messageText: "Noon works.\r\n\r\nAda",
  preview: { body: "Noon works. Ada", subject: "Lunch" },
  labelIds: ["INBOX"],
  payload: { headers: [{ name: "X-Private", value: "internal" }] },
  ...more,
});

/** The service of the connections plugin, without Composio behind it. */
function fakeComposio() {
  const calls: { slug: string; args: Record<string, unknown> }[] = [];
  const world = {
    calls,
    asked: 0,
    connected: async () => true,
    execute: async (): Promise<unknown> => ({ messages: [email("m1")] }),
  };
  const plugin: Plugin = (zorro) => {
    zorro.services.composio = {
      connected: (toolkit) => {
        assert.equal(toolkit, "gmail");
        world.asked++;
        return world.connected();
      },
      execute: (slug, args) => {
        calls.push({ slug, args });
        return world.execute();
      },
    };
    return {};
  };
  return Object.assign(world, { plugin });
}

async function open(t: TestContext, plugins: Record<string, Plugin>, options: Record<string, unknown> = {}) {
  const home = mkdtempSync(join(tmpdir(), "zorro-mail-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { config } = loadConfig(home);
  const app = await openZorro({
    home,
    config: { ...config, plugins: { mail: options } },
    models: buildModels({ ...config, providers: {} }),
    persona: "test",
    plugins,
  });
  t.after(() => app.close());
  const inbox = async () => {
    const response = await app.fetch(new Request("http://localhost/mail/inbox"));
    return { response, data: (await response.json()) as Inbox };
  };
  return { app, home, inbox };
}

const on = { enabled: true };

test("mail stays off, and asks nobody, until the owner turns it on", async (t) => {
  for (const options of [{}, { enabled: false }]) {
    const composio = fakeComposio();
    const { inbox } = await open(t, { composio: composio.plugin, mail }, options);
    const { response, data } = await inbox();
    assert.equal(response.status, 503);
    assert.deepEqual(data, {
      messages: [],
      error: "Mail is off. Set plugins.mail.enabled to true in config.yaml and restart Zorro.",
      disabled: true,
    });
    assert.equal(composio.asked, 0);
    assert.deepEqual(composio.calls, []);
  }
  await assert.rejects(open(t, { mail }, { enabled: "yes" }), /mail\.enabled/);
});

test("the inbox is a bounded read with exactly the promised fields", async (t) => {
  const composio = fakeComposio();
  // Loaded in either order.
  const { app, inbox } = await open(t, { mail, composio: composio.plugin }, on);
  const { response, data } = await inbox();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(data, {
    messages: [
      {
        id: "m1",
        from: "Ada <ada@example.com>",
        to: "owner@example.com",
        subject: "Lunch",
        date: "2026-12-20T10:00:00.000Z",
        snippet: "Noon works. Ada",
        body: "Noon works.\n\nAda",
      },
    ],
  });
  assert.deepEqual(composio.calls, [
    {
      slug: "GMAIL_FETCH_EMAILS",
      args: { query: "in:inbox", max_results: MAX_MESSAGES, include_payload: true },
    },
  ]);

  const post = await app.fetch(new Request("http://localhost/mail/inbox", { method: "POST" }));
  assert.equal(post.status, 404);
  assert.equal(composio.calls.length, 1);
});

test("every request reads Gmail again, and no mail is left on disk", async (t) => {
  const composio = fakeComposio();
  const secret = "unique-mail-body-5b1f";
  composio.execute = async () => ({ messages: [email("m1", { messageText: secret })] });
  const { app, home, inbox } = await open(t, { composio: composio.plugin, mail }, on);
  assert.equal((await inbox()).data.messages[0]?.body, secret);
  composio.execute = async () => ({ messages: [] });
  assert.deepEqual((await inbox()).data, { messages: [] });
  assert.equal(composio.calls.length, 2);

  await app.close();
  const files = readdirSync(home, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
  assert.ok(files.length > 0);
  for (const file of files)
    assert.equal(readFileSync(join(file.parentPath, file.name)).includes(secret), false, file.name);
});

test("a missing connection is told apart from a failed read", async (t) => {
  const alone = await (await open(t, { mail }, on)).inbox();
  assert.equal(alone.response.status, 503);
  assert.equal(alone.data.disabled, true);
  assert.match(alone.data.error ?? "", /connections plugin/);

  const composio = fakeComposio();
  const { inbox } = await open(t, { composio: composio.plugin, mail }, on);
  composio.connected = async () => false;
  const signedOut = await inbox();
  assert.equal(signedOut.response.status, 503);
  assert.equal(signedOut.data.disabled, true);
  assert.match(signedOut.data.error ?? "", /\/connections/);
  assert.equal(composio.calls.length, 0);
});

test("a failed read never repeats what the provider said", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const composio = fakeComposio();
  const { inbox } = await open(t, { composio: composio.plugin, mail }, on);
  // Made up, in the shape of what an SDK error can quote.
  const secret = "x-api-key: fake-key-7c2e; owner@example.com; Subject: Biopsy results";
  const connected = async () => true;
  const execute = async (): Promise<unknown> => ({ messages: [] });
  const fail = async () => {
    throw new Error(secret, { cause: { authorization: secret } });
  };
  const failures: [string, Partial<Pick<typeof composio, "connected" | "execute">>][] = [
    ["the connection check fails", { connected: fail }],
    ["the call fails", { execute: fail }],
    ["something other than an error is thrown", { execute: () => Promise.reject(secret) }],
    ["the tool reports an error", { execute: async () => ({ successful: false, error: secret }) }],
    [
      "the wrapped tool reports an error",
      { execute: async () => ({ successful: true, data: { successful: false, error: secret } }) },
    ],
    ["the result has another shape", { execute: async () => ({ threads: [secret] }) }],
    ["no message can be read", { execute: async () => ({ messages: [{ subject: secret }, secret] }) }],
  ];
  for (const [name, broken] of failures) {
    Object.assign(composio, { connected, execute }, broken);
    const { response, data } = await inbox();
    assert.equal(response.status, 502, name);
    // The whole answer, so nothing else can slip in.
    assert.deepEqual(
      data,
      {
        messages: [],
        error: "Gmail could not be read. Try again, or check the connection at /connections.",
        disabled: false,
      },
      name,
    );
  }
  assert.ok(!log.mock.calls.some((call) => call.arguments.join(" ").includes("fake-key-7c2e")));
  assert.throws(() => parseInbox({ successful: false, error: secret }), {
    message: "Gmail reported an error.",
  });

  Object.assign(composio, { connected, execute });
  assert.deepEqual((await inbox()).data, { messages: [] }, "a later read works again");
});

test("only a signed-in owner gets the inbox through the gateway", async (t) => {
  const composio = fakeComposio();
  const { app } = await open(t, { composio: composio.plugin, mail }, on);
  const server = await serve(0, app.fetch);
  t.after(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  });
  const origin = "https://zorro.example.com";
  const key = "k".repeat(40);
  const front = gateway((server.address() as AddressInfo).port, origin, key);

  assert.equal((await front(new Request(`${origin}/mail/inbox`))).status, 401);
  assert.equal(composio.asked, 0);
  assert.equal(composio.calls.length, 0);

  const login = await front(
    new Request(`${origin}/session`, { method: "POST", headers: { origin }, body: `key=${key}` }),
  );
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  const response = await front(new Request(`${origin}/mail/inbox`, { headers: { cookie } }));
  assert.equal(response.status, 200);
  assert.equal(((await response.json()) as Inbox).messages[0]?.id, "m1");
});

test("HTML mail becomes plain text", () => {
  const html = `<!DOCTYPE html><html><head><title>Hidden</title><style>p{color:red}</style></head>
    <body><!-- note --><p>Fish &amp; chips&nbsp;&mdash; &#163;5</p><script>alert(1)</script>
    <div>See <a href="https://example.com/?a=1">the menu</a><br>Bye</div></body></html>`;
  const text = plainText(html, MAX_BODY);
  assert.match(text, /^Fish & chips — £5$/m);
  assert.match(text, /See the menu\nBye/);
  assert.doesNotMatch(text, /Hidden|color|note|alert|href|<|\n{3}/);

  assert.equal(plainText("if a < b and c > d", 100), "if a < b and c > d");
  assert.equal(plainText("<p>&amp;nbsp; &lt;b&gt;</p>", 100), "&nbsp; <b>", "entities are decoded once");
  assert.equal(plainText("one\u0000\u001b[31m\ttwo", 100), "one[31m\ttwo");
  assert.equal(plainText(undefined, 100), "");
});

test("size and hostile markup are bounded", () => {
  const many = Array.from({ length: MAX_MESSAGES + 10 }, (_, index) =>
    email(`m${index}`, { messageText: "x".repeat(MAX_BODY * 3), subject: "s".repeat(5_000) }),
  );
  const messages = parseInbox({ messages: many });
  assert.equal(messages.length, MAX_MESSAGES);
  assert.ok(messages.every(({ body, subject }) => body.length === MAX_BODY && subject.length === 500));

  assert.equal(plainText("ab😀", 3), "ab", "no half of a character");

  const started = performance.now();
  for (const piece of ["<!--", "<style>", "<a ", "<p", "</"]) plainText(`<p>${piece.repeat(100_000)}`, 100);
  assert.ok(performance.now() - started < 5_000, "unclosed markup does not take quadratic time");
});

test("wrapped results and missing fields still give complete messages", () => {
  const raw = { id: "m9", internalDate: "1766224800000", messageText: "Hi\nthere" };
  const [message] = parseInbox({ successful: true, data: { response_data: { messages: [raw] } } });
  assert.deepEqual(message, {
    id: "m9",
    from: "",
    to: "",
    subject: "",
    date: new Date(1_766_224_800_000).toISOString(),
    snippet: "Hi there",
    body: "Hi\nthere",
  });
  const [undated] = parseInbox({ messages: [email("m1", { messageTimestamp: "soon", subject: "a\r\nb" })] });
  assert.equal(undated?.date, "");
  assert.equal(undated?.subject, "a b");
});
