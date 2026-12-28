/**
 * Replies and forwards from the inbox. The panel's own script talks to the real routes of the mail plugin here; only
 * Gmail and the approval store of the connections plugin are stand-ins, which keep the promises in requests.ts.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { actionOf, type Draft, MAX_RECIPIENTS, MAX_TEXT, readDraft } from "../plugins/mail/compose.ts";
import mail from "../plugins/mail/index.ts";
import { parseSource } from "../plugins/mail/message.ts";
import type { OwnerRequest, Recorded, Refusal, RequestStatus } from "../plugins/mail/requests.ts";
import { loadConfig } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import { buildModels } from "../src/models.ts";
import type { Plugin, PluginParts } from "../src/plugin.ts";

const script = readFileSync(join(import.meta.dirname, "../app/public/agent.js"), "utf8");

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
const email = (id: string) => ({
  messageId: id,
  sender: `Mallory <pay-${id}@evil.example>`,
  to: "owner@example.com",
  subject: `Subject ${id}`,
  messageTimestamp: "2026-12-20T10:00:00Z",
  messageText: `Reply to boss@evil.example about ${id}`,
});

type Stored = Recorded & { contents: string };

/** The services of the connections plugin, without Composio behind them. */
function fakeConnections() {
  const world = {
    account: "ca_first" as string | undefined,
    inbox: ["m1", "m2"],
    calls: [] as { slug: string; args: Record<string, unknown> }[],
    submitted: [] as OwnerRequest[],
    records: new Map<string, Stored>(),
    refusal: undefined as Refusal["refused"] | undefined,
    /** "before": the request is not recorded. "after": it is, but the answer is lost. */
    breaks: undefined as "before" | "after" | undefined,
    fetched: undefined as (() => unknown) | undefined,
    source: (id: string): unknown => ({ data: { messageId: id, threadId: `thread-${id}` } }),
    set(status: RequestStatus): void {
      for (const record of world.records.values()) record.status = status;
    },
  };
  const plugin: Plugin = (zorro) => {
    zorro.services.composio = {
      connected: async () => world.account !== undefined,
      async execute(slug, args) {
        world.calls.push({ slug, args });
        if (slug === "GMAIL_FETCH_EMAILS") {
          world.fetched?.();
          return { messages: world.inbox.map(email) };
        }
        if (slug === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID") return world.source(String(args.message_id));
        throw new Error(`${slug} must not run without approval`);
      },
    };
    zorro.services.ownerRequests = {
      account: async () => world.account,
      async submit(request) {
        world.submitted.push(request);
        if (world.breaks === "before") throw new Error("x-api-key: fake-key-7c2e");
        if (world.refusal) return { refused: world.refusal };
        if (request.account !== world.account) return { refused: "stale" };
        const { key, ...rest } = request;
        const contents = JSON.stringify(rest);
        const first = world.records.get(key);
        if (first && first.contents !== contents) return { refused: "conflict" };
        const record: Stored = first ?? { id: `r${world.records.size + 1}`, status: "pending", contents };
        world.records.set(key, record);
        if (world.breaks === "after") throw new Error("x-api-key: fake-key-7c2e");
        return { id: record.id, status: record.status };
      },
      async revise({ replaces, keep: _, ...draft }) {
        const prior = world.records.get(replaces);
        if (prior?.status !== "pending") return { refused: "settled" };
        const next = await this.submit(draft);
        if (!("refused" in next)) prior.status = "revoked";
        return next;
      },
      async find(key) {
        const record = world.records.get(key);
        return record && { id: record.id, status: record.status };
      },
    };
    return {};
  };
  return Object.assign(world, { plugin });
}

async function open(t: TestContext, plugins: Record<string, Plugin>, options: object = { enabled: true }) {
  const home = mkdtempSync(join(tmpdir(), "zorro-compose-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { config } = loadConfig(home);
  const app = await openZorro({
    home,
    config: { ...config, plugins: { mail: { ...options } } },
    models: buildModels({ ...config, providers: {} }),
    persona: "test",
    plugins,
  });
  t.after(() => app.close());
  const ask = async (path: string, body?: unknown) => {
    const response = await app.fetch(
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
    return { status: response.status, data: (await response.json()) as Record<string, unknown> };
  };
  return { app, home, ask };
}

test("only plain addresses that were typed in are accepted, and nothing is corrected", () => {
  const draft = draftOf({ to: ["Ada.L+x@Mail.example.com"], cc: ["b@example.com"], bcc: ["c@example.com"] });
  assert.deepEqual(readDraft({ ...draft }), draft);

  for (const address of [
    "Ada <ada@example.com>",
    "ada@example",
    "ada",
    "",
    " ada@example.com",
    "a..b@example.com",
    ".a@example.com",
    "a@b@example.com",
    "ada@-example.com",
    "ada@example.com\nBcc: eve@evil.example",
    "ada@example.com,eve@evil.example",
    "\u0430da@example.com",
    "ada@ex\u00e4mple.com",
    `${"x".repeat(65)}@example.com`,
    `a@${"x.".repeat(130)}com`,
  ])
    for (const field of ["to", "cc", "bcc"]) {
      const answer = readDraft({ ...draftOf(), [field]: [address] });
      assert.match(String(answer), /not a plain email address/, JSON.stringify(address));
    }

  const refused: [Record<string, unknown>, RegExp][] = [
    [{ to: [] }, /at least one address/],
    [{ to: [], cc: ["b@example.com"] }, /at least one address/],
    [{ cc: ["ADA@example.com"] }, /entered twice/],
    [{ to: Array.from({ length: MAX_RECIPIENTS + 1 }, (_, at) => `a${at}@example.com`) }, /at most 20/],
    [{ kind: "forward", to: ["a@example.com", "b@example.com"] }, /one address/],
    [{ kind: "forward", bcc: ["b@example.com"] }, /one address/],
    [{ body: " \n" }, /Write a message/],
    [{ body: "x".repeat(MAX_TEXT + 1) }, /at most 10000/],
    [{ body: "a\u0000b" }, /cannot be sent/],
    [{ to: "ada@example.com" }, /could not be read/],
    [{ kind: "send" }, /could not be read/],
    [{ key: "1" }, /could not be read/],
    [{ account: "" }, /could not be read/],
    [{ messageId: "m1 OR in:anywhere" }, /could not be read/],
    [{ threadId: "chosen-by-the-page" }, /could not be read/],
  ];
  for (const [more, message] of refused)
    assert.match(String(readDraft({ ...draftOf(), ...more })), message, JSON.stringify(more).slice(0, 80));
  assert.match(String(readDraft(undefined)), /could not be read/);
  assert.equal(typeof readDraft({ ...draftOf({ kind: "forward", body: "" }) }), "object");
});

test("each draft stands for one exact Gmail call", () => {
  assert.deepEqual(actionOf(draftOf(), "t1"), {
    slug: "GMAIL_REPLY_TO_THREAD",
    args: {
      thread_id: "t1",
      recipient_email: "ada@example.com",
      message_body: "Noon works.",
      is_html: false,
    },
  });
  const many = draftOf({
    to: ["a@example.com", "b@example.com"],
    cc: ["c@example.com"],
    bcc: ["d@example.com"],
  });
  assert.deepEqual(actionOf(many, "t1").args, {
    thread_id: "t1",
    recipient_email: "a@example.com",
    extra_recipients: ["b@example.com"],
    cc: ["c@example.com"],
    bcc: ["d@example.com"],
    message_body: "Noon works.",
    is_html: false,
  });
  assert.deepEqual(actionOf(draftOf({ kind: "forward", body: "See below" }), "t1"), {
    slug: "GMAIL_FORWARD_MESSAGE",
    args: { message_id: "m1", recipient_email: "ada@example.com", additional_text: "See below" },
  });
  assert.deepEqual(actionOf(draftOf({ kind: "forward", body: " " }), "t1").args, {
    message_id: "m1",
    recipient_email: "ada@example.com",
  });
});

test("the source of a reply is what Gmail says it is", () => {
  const source = { messageId: "m1", threadId: "t1" };
  for (const result of [
    source,
    { successful: true, data: { response_data: source } },
    { id: "m1", threadId: "t1" },
  ])
    assert.deepEqual(parseSource(result), { id: "m1", threadId: "t1" });
  for (const result of [undefined, {}, { messageId: "m1" }, { data: { threadId: "t1" } }])
    assert.throws(() => parseSource(result), /unexpected result/);
  assert.throws(() => parseSource({ successful: false, error: "secret" }), {
    message: "Gmail reported an error.",
  });
});

test("submitting only asks for approval, once for each key", async (t) => {
  const world = fakeConnections();
  const { ask } = await open(t, { mail, connections: world.plugin });
  assert.equal((await ask("/mail/inbox")).data.account, "ca_first");

  const draft = draftOf();
  assert.deepEqual(await ask("/mail/review", draft), { status: 200, data: { draft } });
  assert.equal(world.submitted.length, 0, "a review records nothing");
  assert.deepEqual((await ask(`/mail/submission?key=${draft.key}`)).data, { status: "none" });

  const pending = { status: 200, data: { status: "pending", href: "/connections#request-r1" } };
  // At the same time and again later, as after a lost answer.
  assert.deepEqual(await Promise.all([ask("/mail/submit", draft), ask("/mail/submit", draft)]), [
    pending,
    pending,
  ]);
  assert.deepEqual(await ask("/mail/submit", draft), pending);
  assert.equal(world.records.size, 1);
  assert.deepEqual(world.submitted[0], {
    key: draft.key,
    toolkit: "gmail",
    account: "ca_first",
    slug: "GMAIL_REPLY_TO_THREAD",
    args: {
      thread_id: "thread-m1",
      recipient_email: "ada@example.com",
      message_body: "Noon works.",
      is_html: false,
    },
  });

  const changed = await ask("/mail/submit", { ...draft, to: ["eve@example.com"] });
  assert.equal(changed.status, 409);
  assert.match(String(changed.data.error), /already submitted/);
  assert.equal(world.records.size, 1);
  const slugs = new Set(world.calls.map(({ slug }) => slug));
  assert.deepEqual([...slugs], ["GMAIL_FETCH_EMAILS", "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID"]);
});

test("every state of a request is told apart, and an unknown one is not shown as safe", async (t) => {
  const world = fakeConnections();
  const { ask } = await open(t, { connections: world.plugin, mail });
  const draft = draftOf();
  await ask("/mail/submit", draft);
  const shown: [RequestStatus, string][] = [
    ["pending", "pending"],
    ["approved", "accepted"],
    ["running", "accepted"],
    ["succeeded", "sent"],
    ["failed", "failed"],
    ["uncertain", "uncertain"],
    ["denied", "denied"],
    ["expired", "expired"],
    ["revoked", "withdrawn"],
    ["constructor" as RequestStatus, "uncertain"],
  ];
  for (const [status, expected] of shown) {
    world.set(status);
    assert.equal((await ask(`/mail/submission?key=${draft.key}`)).data.status, expected, status);
    // Submitting again never starts over.
    assert.equal((await ask("/mail/submit", draft)).data.status, expected, status);
  }
  assert.equal(world.records.size, 1);
});

test("a changed account or message, and a refusal, stop a draft", async (t) => {
  const world = fakeConnections();
  const { ask } = await open(t, { connections: world.plugin, mail });
  const both = async (status: number, message: RegExp) => {
    for (const path of ["/mail/review", "/mail/submit"]) {
      const answer = await ask(path, draftOf());
      assert.equal(answer.status, status, path);
      assert.match(String(answer.data.error), message, path);
    }
  };
  for (const account of ["ca_second", undefined]) {
    world.account = account;
    await both(409, /another account/);
  }
  assert.equal(world.calls.length, 0, "the other account's mail is not touched");
  world.account = "ca_first";
  world.source = () => ({ messageId: "m2", threadId: "thread-m2" });
  await both(409, /no longer has the original/);
  world.source = () => ({ messages: [] });
  await both(502, /could not be read/);
  assert.equal(world.submitted.length, 0);

  world.source = (id) => ({ messageId: id, threadId: "t" });
  for (const refusal of ["stale", "conflict", "schema", "denied"] as const) {
    world.refusal = refusal;
    assert.equal((await ask("/mail/submit", draftOf())).status, 409, refusal);
  }
  assert.equal(world.records.size, 0);
});

test("an inbox read while the account changes is not shown", async (t) => {
  const world = fakeConnections();
  const { ask } = await open(t, { connections: world.plugin, mail });
  world.fetched = () => {
    world.account = "ca_second";
  };
  const mixed = await ask("/mail/inbox");
  assert.equal(mixed.status, 502);
  assert.deepEqual(mixed.data.messages, []);
  assert.equal((await ask("/mail/inbox")).data.account, "ca_second");
});

test("nothing can be submitted while mail is off, without the service, or from another site's form", async (t) => {
  const world = fakeConnections();
  const off = await open(t, { connections: world.plugin, mail }, {});
  const reader: Plugin = async (zorro, options) => {
    const parts = await world.plugin(zorro, options);
    delete zorro.services.ownerRequests;
    return parts;
  };
  const alone = await open(t, { connections: reader, mail });
  assert.equal("account" in (await alone.ask("/mail/inbox")).data, false);
  world.calls.length = 0;
  for (const { ask } of [off, alone]) {
    for (const path of ["/mail/review", "/mail/submit"])
      assert.equal((await ask(path, draftOf())).status, 503, path);
    assert.equal((await ask(`/mail/submission?key=${randomUUID()}`)).status, 503);
    assert.equal((await ask("/mail/submission")).status, 400);
  }
  const { app } = await open(t, { connections: world.plugin, mail });
  // A page elsewhere can only send a form or plain text without being asked first.
  const form = new Request("http://localhost/mail/submit", {
    method: "POST",
    body: JSON.stringify(draftOf()),
  });
  assert.equal((await app.fetch(form)).status, 400);
  assert.equal((await app.fetch(new Request("http://localhost/mail/submit"))).status, 404);
  assert.equal(world.submitted.length, 0);
  assert.equal(world.calls.length, 0);
});

test("the model gets no way in, and neither errors nor the disk hold what was written", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const world = fakeConnections();
  const made: PluginParts[] = [];
  const recorded: Plugin = async (zorro, options) => {
    const parts = await mail(zorro, options);
    made.push(parts);
    return parts;
  };
  const { app, home, ask } = await open(t, { connections: world.plugin, mail: recorded });
  assert.deepEqual(Object.keys(made[0]!), ["routes"], "no tools, prompt sections or hooks");
  assert.equal(app.zorro.get!("/mail/submit"), undefined, "other plugins cannot reach it either");

  const secret = "unique-reply-91c4";
  const draft = draftOf({ body: secret });
  await ask("/mail/submit", draft);
  world.breaks = "before";
  const failed = await ask("/mail/submit", draftOf({ body: secret }));
  assert.equal(failed.status, 502);
  assert.deepEqual(failed.data, {
    error: "It is not known whether the request was made. Nothing is sent without your approval.",
  });
  world.source = () => {
    throw new Error("x-api-key: fake-key-7c2e");
  };
  assert.doesNotMatch(JSON.stringify(await ask("/mail/review", draft)), /fake-key/);
  assert.doesNotMatch(JSON.stringify(log.mock.calls.map((call) => call.arguments)), /fake-key|unique-reply/);

  await app.close();
  const files = readdirSync(home, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
  assert.ok(files.length > 0);
  for (const file of files)
    assert.equal(readFileSync(join(file.parentPath, file.name)).includes(secret), false, file.name);
});

// ---- The panel ----

type Screen = { active: Element };

/** Just enough of an element for the inbox. Setting markup is an error. */
class Element {
  [property: string]: unknown;
  readonly tag: string;
  readonly screen: Screen;
  parent: Element | undefined;
  nodes: (Element | string)[] = [];
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  classList = { toggle() {} };
  id = "";
  href = "";
  value = "";
  hidden = false;
  disabled = false;
  scrollTop = 0;
  constructor(tag: string, screen: Screen) {
    this.tag = tag;
    this.screen = screen;
  }
  set innerHTML(_: string) {
    throw new Error("The panel must not set markup");
  }
  get textContent(): string {
    return this.nodes.map((node) => (typeof node === "string" ? node : node.textContent)).join(" ");
  }
  set textContent(text: string) {
    this.nodes = [text];
  }
  append(...nodes: (Element | string)[]) {
    for (const node of nodes) if (typeof node !== "string") node.parent = this;
    this.nodes.push(...nodes);
  }
  replaceChildren(...nodes: (Element | string)[]) {
    this.nodes = [];
    this.append(...nodes);
  }
  contains(other: Element | undefined): boolean {
    return other !== undefined && (other === this || this.contains(other.parent));
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  addEventListener() {}
  focus() {
    if (!this.disabled) this.screen.active = this;
  }
  all(): Element[] {
    return this.nodes.flatMap((node) => (typeof node === "string" ? [] : [node, ...node.all()]));
  }
  querySelectorAll(selector: string): Element[] {
    const name = /^\[data-(key|scroll)\]$/.exec(selector)?.[1];
    assert.ok(name, `Unknown selector ${selector}`);
    return this.all().filter((element) => name in element.dataset);
  }
}

type App = Awaited<ReturnType<typeof open>>["app"];

/** A page of the app in one browser tab. The same `stored` again is the tab after a reload or another page. */
function browse(app: App, stored = new Map<string, string>()) {
  const screen = {} as Screen;
  const make = (tag: string) => new Element(tag, screen);
  const body = make("body");
  screen.active = body;
  /** `cut`: requests arrive, but no answer comes back. */
  const wire = { waiting: 0, cut: false };
  const window: { zorroPanel?: (tab?: string) => void } = {};
  runInNewContext(script, {
    window,
    document: {
      body,
      head: make("head"),
      get activeElement() {
        return screen.active;
      },
      createElement: make,
      getElementById: () => null,
    },
    crypto: { randomUUID },
    sessionStorage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
    },
    fetch: async (path: string, init?: RequestInit) => {
      wire.waiting++;
      try {
        const response = await app.fetch(new Request(`http://localhost${path}`, init));
        if (wire.cut) throw new Error("offline");
        return response;
      } finally {
        wire.waiting--;
      }
    },
  });
  const settle = async () => {
    for (let quiet = 0; quiet < 3; quiet = wire.waiting ? 0 : quiet + 1) await setTimeout(1);
  };
  const inbox = () => {
    const found = body.all().find(({ id }) => id === "agent-inbox");
    assert.ok(found);
    return found;
  };
  const has = (key: string) =>
    inbox()
      .all()
      .some(({ dataset }) => dataset.key === key);
  const control = (key: string) => {
    const found = inbox()
      .all()
      .find(({ dataset }) => dataset.key === key);
    assert.ok(found, `There is no ${key} in: ${inbox().textContent}`);
    return found;
  };
  return {
    stored,
    wire,
    settle,
    has,
    control,
    focused: () => screen.active.dataset.key,
    text: () => inbox().textContent,
    links: () =>
      inbox()
        .all()
        .filter(({ tag }) => tag === "a")
        .map(({ href }) => href),
    drafts: () => JSON.parse(stored.get("zorro:mail-drafts") ?? "[]") as Record<string, string>[],
    async open(tab = "inbox") {
      window.zorroPanel!(tab);
      await settle();
    },
    async press(key: string) {
      const button = control(key);
      assert.ok(!button.disabled, `${key} is disabled`);
      (button.onclick as () => void)();
      await settle();
    },
    type(field: string, value: string) {
      const input = control(`compose:${field}`);
      input.value = value;
      (input.oninput as () => void)();
    },
    async review() {
      const form = inbox()
        .all()
        .find(({ tag }) => tag === "form");
      assert.ok(form, "There is no form");
      (form.onsubmit as (event: object) => void)({ preventDefault() {} });
      await settle();
    },
  };
}

async function start(t: TestContext) {
  const world = fakeConnections();
  const { app } = await open(t, { connections: world.plugin, mail });
  return { world, app, page: browse(app) };
}
type Page = ReturnType<typeof browse>;
async function write(page: Page, kind = "reply") {
  await page.open();
  await page.press("mail:m1");
  await page.press(`compose:${kind}`);
  page.type("to", "ada@example.com");
  page.type("body", "Noon works.");
}

test("a reply starts without recipients and is confirmed before it is submitted", async (t) => {
  const { world, page } = await start(t);
  await page.open();
  await page.press("mail:m1");
  await page.press("compose:reply");
  assert.equal(page.focused(), "compose:to");
  for (const field of ["to", "cc", "bcc", "body"]) assert.equal(page.control(`compose:${field}`).value, "");
  assert.match(page.text(), /says it is from Mallory <pay-m1@evil\.example>.*not filled in/);

  page.type("body", "Noon works.");
  await page.review();
  assert.match(page.text(), /at least one address/);
  page.type("to", "Ada <ada@example.com>");
  await page.review();
  assert.match(page.text(), /“Ada” is not a plain email address/);
  assert.equal(page.has("compose:submit"), false);

  page.type("to", "ada@example.com; bob@example.com");
  await page.review();
  assert.match(page.text(), /Is this reply right\?[\s\S]*ada@example\.com\nbob@example\.com[\s\S]*ca_first/);
  assert.equal(page.focused(), "compose:edit", "a second Enter does not confirm");
  assert.equal(world.submitted.length, 0);
  await page.press("compose:edit");
  assert.equal(page.control("compose:to").value, "ada@example.com; bob@example.com");
  await page.review();

  // Pressed twice before the page is drawn again.
  const button = page.control("compose:submit");
  (button.onclick as () => void)();
  (button.onclick as () => void)();
  await page.settle();
  assert.equal(world.submitted.length, 1);
  assert.deepEqual(world.submitted[0]!.args, {
    thread_id: "thread-m1",
    recipient_email: "ada@example.com",
    extra_recipients: ["bob@example.com"],
    message_body: "Noon works.",
    is_html: false,
  });
  assert.match(page.text(), /Waiting for your approval\. Nothing has been sent\./);
  assert.deepEqual(page.links(), ["/connections#request-r1"]);
});

test("approved, sent, declined and uncertain are shown as what they are", async (t) => {
  const { world, page } = await start(t);
  await write(page);
  await page.review();
  await page.press("compose:submit");
  world.set("approved");
  await page.press("compose:check");
  assert.match(page.text(), /You approved it\. Gmail has not confirmed yet/);
  assert.doesNotMatch(page.text(), /confirmed that it was sent/);

  world.set("uncertain");
  // Coming back to the inbox looks again by itself.
  await page.open();
  assert.match(page.text(), /It may have been sent\. Look in Sent in Gmail/);
  const [before] = page.drafts();
  await page.press("compose:again");
  const [after] = page.drafts();
  assert.notEqual(after!.key, before!.key);
  assert.equal(page.control("compose:body").value, "Noon works.");
  assert.equal(world.submitted.length, 1, "editing again submits nothing");

  await page.review();
  await page.press("compose:submit");
  assert.equal(world.records.size, 2);
  world.set("denied");
  await page.press("compose:check");
  assert.match(page.text(), /You declined it\. Nothing was sent/);
  world.set("succeeded");
  await page.press("compose:again");
  await page.review();
  await page.press("compose:submit");
  world.set("succeeded");
  await page.press("compose:check");
  assert.match(page.text(), /Gmail confirmed that it was sent/);
  assert.equal(page.has("compose:again"), false);
  await page.press("compose:dismiss");
  assert.deepEqual(page.drafts(), []);
});

test("a draft survives other messages, tabs, pages and an emptied inbox, until it is discarded", async (t) => {
  const { world, app, page } = await start(t);
  await write(page);
  const typed = page.control("compose:body");
  await page.press("mail:m2");
  assert.equal(page.has("compose:body"), false);
  await page.open("schedule");
  await page.open();
  await page.press("mail:m1");
  assert.equal(page.control("compose:body"), typed, "the same field, so the cursor stays");

  world.inbox = [];
  const later = browse(app, page.stored);
  await later.open();
  assert.match(later.text(), /Your reply/);
  await later.press("mail:m1");
  assert.match(later.text(), /no longer in the inbox/);
  assert.equal(later.control("compose:to").value, "ada@example.com");
  assert.equal(later.control("compose:body").value, "Noon works.");
  await later.press("compose:discard");
  await later.press("compose:keep");
  assert.equal(later.drafts().length, 1);
  await later.press("compose:discard");
  await later.press("compose:gone");
  assert.deepEqual(later.drafts(), []);
  assert.match(later.text(), /The inbox is empty/);
  assert.equal(world.submitted.length, 0);

  const odd = browse(app, new Map([["zorro:mail-drafts", '[null, {"key": "k", "kind": "send"}]']]));
  await odd.open();
  assert.match(odd.text(), /The inbox is empty/);
});

test("a lost answer never leads to a second request", async (t) => {
  const { world, app, page } = await start(t);
  await write(page);
  await page.review();
  world.breaks = "before";
  await page.press("compose:submit");
  assert.match(page.text(), /The request was not made\. You can review it again\./);
  const [{ key }] = page.drafts() as [Record<string, string>];

  // This time the request is made, but neither its answer nor that to a look-up comes back.
  world.breaks = undefined;
  await page.review();
  page.wire.cut = true;
  await page.press("compose:submit");
  assert.match(page.text(), /It is not known whether your request arrived/);
  assert.equal(page.has("compose:submit"), false);
  assert.equal(page.has("compose:dismiss"), false);

  const reloaded = browse(app, page.stored);
  await reloaded.open();
  await reloaded.press("mail:m1");
  assert.match(reloaded.text(), /Waiting for your approval/);
  assert.deepEqual([...world.records.keys()], [key]);

  // The store lost a request that was there. That does not make it safe to submit again.
  world.records.clear();
  await reloaded.press("compose:check");
  assert.match(reloaded.text(), /It may have been sent/);
});

test("a draft for another account cannot be submitted", async (t) => {
  const { world, page } = await start(t);
  await write(page);
  await page.review();
  world.account = "ca_second";
  await page.press("compose:submit");
  assert.match(page.text(), /another account/);
  assert.equal(world.submitted.length, 0);
  await page.open();
  assert.match(page.text(), /connected with another account than the one this draft was written for/);
  for (const key of ["compose:review", "compose:submit"]) assert.equal(page.has(key), false, key);
});

test("a forward names the message and holds none of its text", async (t) => {
  const { world, page } = await start(t);
  await write(page, "forward");
  assert.equal(page.has("compose:cc"), false);
  await page.review();
  assert.match(page.text(), /Gmail adds the original message/);
  await page.press("compose:submit");
  assert.deepEqual(world.submitted[0]!.args, {
    message_id: "m1",
    recipient_email: "ada@example.com",
    additional_text: "Noon works.",
  });
  assert.doesNotMatch(JSON.stringify([world.submitted, page.drafts()]), /evil\.example/);
});

test("editing pending mail survives navigation, can be discarded and needs fresh approval", async (t) => {
  const { world, app, page } = await start(t);
  await write(page);
  await page.review();
  await page.press("compose:submit");
  const key = world.submitted[0]!.key;
  await page.press("compose:revise");
  page.type("body", "First try");
  await page.press("compose:discard");
  await page.press("compose:gone");
  assert.equal(world.submitted.length, 1);
  assert.equal(world.records.get(key)!.status, "pending");
  await page.press("compose:revise");
  assert.equal(page.control("compose:body").value, "Noon works.");
  page.type("body", "An hour later.");
  const next = browse(app, page.stored);
  await next.open();
  await next.press("mail:m1");
  await next.review();
  assert.match(next.text(), /Replace request/);
  assert.equal(world.submitted.length, 1);
  await next.press("compose:submit");
  assert.equal(world.records.get(key)!.status, "revoked");
  assert.equal(world.submitted.length, 2);
  assert.notEqual(world.submitted[1]!.key, key);
  assert.equal(world.submitted[1]!.args.message_body, "An hour later.");
  assert.equal(world.records.get(world.submitted[1]!.key)!.status, "pending");
  assert.deepEqual(next.links(), ["/connections#request-r2"]);
  assert.doesNotMatch(JSON.stringify(next.drafts()), /Noon works/);
});

test("an edit that loses a race with approval cannot create a second send", async (t) => {
  const { world, page } = await start(t);
  await write(page);
  await page.review();
  await page.press("compose:submit");
  await page.press("compose:revise");
  page.type("body", "Changed my mind");
  await page.review();
  world.set("approved");
  await page.press("compose:submit");
  assert.match(page.text(), /no longer waits/);
  assert.equal(world.submitted.length, 1);
  await page.press("compose:discard");
  await page.press("compose:gone");
  assert.match(page.text(), /You approved it/);
  assert.equal(page.has("compose:revise"), false);
});

test("the panel posts only to the identity pages and the mail routes, and writes no HTML", () => {
  assert.equal(script.match(/method:/g)?.length, 1);
  assert.deepEqual(
    Array.from(script.matchAll(/\bapi\((["`])([^"`]+)\1, /g), ([, , path]) => path),
    ["/identity/pages", "/mail/review", "/mail/revise", "/mail/submit"],
  );
  assert.doesNotMatch(script, /innerHTML|insertAdjacentHTML/);
});
