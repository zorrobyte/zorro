import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import channels, { compare } from "../plugins/channels/index.ts";
import { Channels } from "../plugins/channels/state.ts";
import chat from "../plugins/chat/index.ts";
import notify from "../plugins/notify/index.ts";
import proactive from "../plugins/proactive/index.ts";
import { loadConfig } from "../src/config.ts";
import { history } from "../src/history.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";

type App = Awaited<ReturnType<typeof openZorro>>;
type Row = {
  name: string;
  enabled: boolean;
  connected: boolean;
  paused: boolean;
  checkedAt?: number;
  lastError?: string;
};

const OWNER = "4242";
const HOUR = 3_600_000;
const FAST = { telegramSeconds: 0.02, minutes: 0.0002 };
const QUIET = {
  pollMilliseconds: 60_000,
  settings: { afterChat: false, reviewTimes: [], quietStart: "00:00", quietEnd: "00:00" },
};

/** Composio with three connected apps. Telegram repeats every update, as after a lost acknowledgement. */
function fakeComposio() {
  const calls: { slug: string; args: Record<string, unknown> }[] = [];
  const world = {
    connected: true,
    failure: undefined as string | undefined,
    /** How many of the next messages Telegram refuses. */
    refusals: 0,
    updates: [] as object[],
    emails: [] as object[],
    events: [] as object[],
  };
  const service = {
    connected: async (_toolkit: string) => world.connected,
    accountOf: async (toolkit: string) => (world.connected ? `ca_${toolkit}` : undefined),
    execute: async (slug: string, args: Record<string, unknown>): Promise<unknown> => {
      calls.push({ slug, args });
      if (world.failure) return { successful: false, error: world.failure, data: {} };
      const done = (data: object) => ({ successful: true, error: null, data });
      if (slug === "TELEGRAM_GET_UPDATES") return done({ ok: true, result: world.updates });
      if (slug === "TELEGRAM_SEND_MESSAGE") {
        if (world.refusals-- > 0)
          return done({ ok: false, error_code: 429, description: "Too Many Requests" });
        return done({ ok: true, result: { message_id: 1 } });
      }
      if (slug === "GMAIL_FETCH_EMAILS") return done({ messages: world.emails });
      if (slug === "GOOGLECALENDAR_EVENTS_LIST") return done({ response_data: { items: world.events } });
      throw new Error(`Unexpected tool ${slug}`);
    },
  };
  const plugin: Plugin = (zorro) => {
    zorro.services.composio = service;
    return {};
  };
  const of = (slug: string) => calls.filter((call) => call.slug === slug).map((call) => call.args);
  return { calls, of, plugin, world };
}

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "zorro-channels-"));
  const apps: App[] = [];
  t.after(async () => {
    for (const app of apps) await app.close();
    rmSync(home, { recursive: true, force: true });
  });
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  const config = { ...loadConfig(home).config, model: `${model.provider}/${model.id}` };
  return {
    faux,
    async open(plugins: Record<string, Plugin>, options: Record<string, Record<string, unknown>> = {}) {
      const app = await openZorro({
        home,
        models,
        persona: "test",
        plugins,
        config: { ...config, plugins: { channels: FAST, ...options } },
      });
      apps.push(app);
      return app;
    },
  };
}

const post = (app: App, path: string, body: unknown) =>
  app.fetch(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
const get = async (app: App, path: string) => {
  const response = await app.fetch(new Request(`http://localhost${path}`));
  return response.json();
};

async function turn(app: App, channel: string, enabled: boolean, owner?: string) {
  const response = await post(app, "/api/channels", { channel, enabled, ...(owner ? { owner } : {}) });
  assert.equal(response.status, 200, await response.clone().text());
}

async function row(app: App, name: string): Promise<Row> {
  const { channels: rows } = (await get(app, "/api/channels")) as { channels: Row[] };
  return rows.find((entry) => entry.name === name)!;
}

const pending = async (app: App): Promise<{ title: string; detail: string }[]> =>
  (await get(app, "/api/initiative")).pending;

async function until(condition: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 400; i++) {
    if (await condition()) return;
    await sleep(10);
  }
  assert.fail("Timed out waiting");
}

/** Long enough for several more checks. */
const several = () => sleep(150);

const update = (id: number, text: string, from = OWNER, chat?: object) => ({
  update_id: id,
  message: {
    message_id: id,
    date: Math.floor(Date.now() / 1000),
    from: { id: Number(from) },
    chat: chat ?? { id: Number(from), type: "private" },
    text,
  },
});

test("channels are off until the owner switches on a connected app", async (t) => {
  const { open } = fixture(t);
  const composio = fakeComposio();
  const app = await open({ chat, channels, composio: composio.plugin });
  await several();
  assert.equal(composio.calls.length, 0);
  assert.equal((await row(app, "gmail")).enabled, false);

  const page = await app.fetch(new Request("http://localhost/channels"));
  assert.match(page.headers.get("content-type") ?? "", /^text\/html/);
  assert.match(page.headers.get("content-security-policy") ?? "", /default-src 'none'/);
  assert.match(await page.text(), /width=device-width/);

  const refused = async (body: unknown, reason: RegExp) => {
    const response = await post(app, "/api/channels", body);
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, reason);
  };
  await refused({ channel: "constructor", enabled: true }, /Expected a channel/);
  await refused({ channel: "telegram", enabled: "yes" }, /Expected a channel/);
  await refused({ channel: "telegram", enabled: true }, /Telegram user ID/);
  await refused({ channel: "telegram", enabled: true, owner: "@someone" }, /Telegram user ID/);
  await refused({ channel: "gmail", enabled: true }, /proactive plugin/);
  composio.world.connected = false;
  await refused({ channel: "telegram", enabled: true, owner: OWNER }, /Connect Telegram in Composio/);
  assert.equal(composio.calls.length, 0);
});

test("Telegram answers only the owner, once, also across a restart", { timeout: 15_000 }, async (t) => {
  const { open, faux } = fixture(t);
  const composio = fakeComposio();
  const plugins = { chat, channels, composio: composio.plugin };
  faux.setResponses([fauxAssistantMessage("Hello from Zorro")]);
  let app = await open(plugins);
  await turn(app, "telegram", true, OWNER);
  const early = update(9, "Written before the channel was on");
  early.message.date -= 60;
  composio.world.updates = [
    early,
    update(10, "Let me in", "666"),
    update(11, "In a group", OWNER, { id: -100, type: "group" }),
    update(12, "Hello"),
  ];
  const sent = () => composio.of("TELEGRAM_SEND_MESSAGE");
  await until(() => sent().length > 0);
  await several();
  assert.deepEqual(sent(), [{ chat_id: OWNER, text: "Hello from Zorro" }]);
  const [main, side, ...others] = await app.zorro.services.threads!();
  assert.equal(others.length, 0);
  const messages = await history(side!, app.zorro.ctx, 10);
  assert.deepEqual(
    messages.map(({ role, text }) => [role, text]),
    [
      ["owner", "Hello"],
      ["zorro", "Hello from Zorro"],
    ],
  );
  assert.deepEqual(await history(main!, app.zorro.ctx, 10), [], "the main chat stays out of it");
  await app.close();

  composio.calls.length = 0;
  app = await open(plugins);
  await until(() => composio.of("TELEGRAM_GET_UPDATES").length > 1);
  assert.equal(composio.of("TELEGRAM_GET_UPDATES")[0]!.offset, 13);
  assert.equal(sent().length, 0);
  assert.equal(faux.state.callCount, 1);

  await turn(app, "telegram", false);
  await several();
  const { length } = composio.calls;
  await several();
  assert.equal(composio.calls.length, length, "no more checks once it is off");
});

test("a long Telegram answer continues where Telegram refused a part", { timeout: 15_000 }, async (t) => {
  const { open, faux } = fixture(t);
  const composio = fakeComposio();
  const answer = Array.from({ length: 700 }, (_, index) => `w${index}`).join(" ");
  faux.setResponses([fauxAssistantMessage(answer)]);
  const app = await open({ chat, channels, composio: composio.plugin });
  await turn(app, "telegram", true, OWNER);
  composio.world.refusals = 1;
  composio.world.updates = [update(1, "Tell me everything")];
  const texts = () => composio.of("TELEGRAM_SEND_MESSAGE").map((args) => String(args.text));
  await until(async () => texts().length >= 3 && (await row(app, "telegram")).lastError === undefined);
  await several();
  const [failed, ...delivered] = texts();
  assert.equal(failed, delivered[0]);
  assert.equal(delivered.join(" "), answer);
  assert.ok(delivered.every((text) => text.length <= 4096));
});

test("new important mail is observed once and without a model call", { timeout: 15_000 }, async (t) => {
  const { open, faux } = fixture(t);
  const composio = fakeComposio();
  const mail = (messageId: string, subject: string) => ({ messageId, subject, sender: "ann@example.com" });
  composio.world.emails = [mail("m1", "Old news")];
  const app = await open({ proactive, channels, composio: composio.plugin }, { proactive: QUIET });
  await turn(app, "gmail", true);
  await until(async () => (await row(app, "gmail")).checkedAt !== undefined);
  assert.equal((await pending(app)).length, 0, "what was there before stays quiet");

  composio.world.emails = [mail("m2", "Contract to sign"), mail("m1", "Old news")];
  await until(async () => (await pending(app)).length > 0);
  await several();
  const events = await pending(app);
  assert.equal(events.length, 1);
  assert.equal(events[0]!.title, "Gmail: 1 change");
  assert.match(events[0]!.detail, /New: ann@example\.com: Contract to sign/);
  assert.doesNotMatch(events[0]!.detail, /Old news/);
  assert.equal(faux.state.callCount, 0);

  await post(app, "/api/initiative/settings", { pausedUntil: Date.now() + HOUR });
  await several();
  const { length } = composio.calls;
  await several();
  assert.equal(composio.calls.length, length, "a pause also stops the checks");
  assert.equal((await row(app, "gmail")).paused, true);

  await turn(app, "gmail", false);
  assert.equal((await pending(app)).length, 0, "switching off withdraws what was not reviewed");
});

test("calendar changes are told apart from events that come into view", { timeout: 15_000 }, async (t) => {
  const { open } = fixture(t);
  const composio = fakeComposio();
  const event = (id: string, summary: string, hours: number, updated = Date.now()) => ({
    id,
    summary,
    updated: new Date(updated).toISOString(),
    start: { dateTime: new Date(Date.now() + hours * HOUR).toISOString() },
    end: { dateTime: new Date(Date.now() + (hours + 1) * HOUR).toISOString() },
  });
  const standup = event("e1", "Standup", 5);
  const planned = event("e3", "Planned long ago", 100, Date.now() - 720 * HOUR);
  composio.world.events = [standup];
  const app = await open({ proactive, channels, composio: composio.plugin }, { proactive: QUIET });
  await turn(app, "calendar", true);
  await until(async () => (await row(app, "calendar")).checkedAt !== undefined);

  composio.world.events = [standup, event("e2", "Dentist", 5.5), planned];
  await until(async () => (await pending(app)).length === 1);
  const added = (await pending(app))[0]!.detail;
  assert.match(added, /New: Dentist/);
  assert.match(added, /Overlaps Standup/);
  assert.doesNotMatch(added, /Planned long ago/);

  composio.world.events = [event("e1", "Standup", 30), planned];
  await until(async () => (await pending(app)).length === 2);
  await several();
  const events = await pending(app);
  assert.equal(events.length, 2);
  assert.match(events[1]!.detail, /Changed: Standup/);
  assert.match(events[1]!.detail, /Cancelled or moved out of the next seven days: Dentist/);
});

test("a cut-off list or a finished event is not reported as a cancellation", () => {
  const now = Date.now();
  const previous = [
    { id: "later", label: "Later", until: now + HOUR },
    { id: "over", label: "Over", until: now - 1 },
  ];
  const cut = compare(previous, { items: [], complete: false }, now, now);
  assert.deepEqual(cut, { seen: [previous[0]], changes: [] });
  const whole = compare(previous, { items: [], complete: true }, now, now);
  assert.deepEqual(whole, {
    seen: [],
    changes: ["Cancelled or moved out of the next seven days: Later"],
  });
});

test("a channel from before an upgrade can be woken, and loses a stored code", {
  timeout: 15_000,
}, async (t) => {
  const { open } = fixture(t);
  const composio = fakeComposio();
  const plugins = { proactive, channels, composio: composio.plugin };
  const options = { proactive: QUIET, channels: { minutes: 60 } };
  const code = "Your sign-in code is 73915462";
  const mail = (messageId: string, subject: string) => ({ messageId, subject, sender: "ann@example.com" });
  composio.world.emails = [mail("m1", code), mail("m2", "Old news")];
  let app = await open(plugins, options);
  assert.equal(await app.zorro.services.wakeChannel!("gmail"), false);
  await turn(app, "gmail", true);
  await until(async () => (await row(app, "gmail")).checkedAt !== undefined);
  await app.zorro.harness.commit(async (tx) => {
    const { channels: stored, seen } = await tx.doc(Channels);
    delete stored.gmail.wakeKey;
    delete stored.gmail.startedAt;
    seen.gmail!.push({ id: "m1", label: `ann@example.com: ${code}`, until: Date.now() + HOUR });
  }, app.zorro.ctx);
  await app.close();

  app = await open(plugins, options);
  await several();
  const checks = () => composio.of("GMAIL_FETCH_EMAILS").length;
  assert.equal(checks(), 1, "a restart does not check early");
  composio.world.emails.push(mail("m3", "Contract to sign"));
  assert.equal(await app.zorro.services.wakeChannel!("gmail"), true);
  await until(async () => (await pending(app)).length > 0);
  await several();
  assert.equal(checks(), 2);
  assert.match((await pending(app))[0]!.detail, /^New: ann@example\.com: Contract to sign$/);
  const state = JSON.stringify(await app.zorro.harness.snapshot(Channels, app.zorro.ctx));
  assert.match(state, /Old news/);
  assert.doesNotMatch(state, /73915462/);

  await post(app, "/api/initiative/settings", { pausedUntil: Date.now() + HOUR });
  assert.equal(await app.zorro.services.wakeChannel!("gmail"), false, "a pause also holds for requests");
});

test("an app that keeps failing is reported to the owner once", { timeout: 15_000 }, async (t) => {
  const { open, faux } = fixture(t);
  const composio = fakeComposio();
  const app = await open(
    { proactive, channels, composio: composio.plugin },
    { proactive: { ...QUIET, pollMilliseconds: 25 } },
  );
  composio.world.failure = "quota for secret-project";
  await turn(app, "gmail", true);
  const chat = () => history(app.zorro.main, app.zorro.ctx, 10);
  await until(async () => (await chat()).length > 0);
  await several();
  const messages = await chat();
  assert.equal(messages.length, 1);
  assert.match(messages[0]!.text, /Gmail checks are failing/);
  assert.doesNotMatch(messages[0]!.text, /secret-project/);
  assert.match((await row(app, "gmail")).lastError ?? "", /quota/);

  composio.world.failure = undefined;
  await until(async () => (await row(app, "gmail")).lastError === undefined);
  assert.equal(faux.state.callCount, 0);
});

test("approval alerts have their own switch and fire once per approval", { timeout: 15_000 }, async (t) => {
  const { open } = fixture(t);
  const bodies: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (_input: unknown, init: RequestInit = {}) => {
    bodies.push(init.body);
    return new Response("{}");
  });
  let waiting = [{ id: "before", createdAt: Date.now() - 1000 }];
  const actions: Plugin = (zorro) => {
    zorro.services.pendingApprovals = async () => waiting;
    return {};
  };
  const plugins = { actions, notify };
  const options = { notify: { url: "https://ntfy.example.com/my-topic", approvalSeconds: 0.02 } };
  let app = await open(plugins, options);
  await several();
  assert.equal(bodies.length, 0, "off by default");
  assert.equal((await post(app, "/notify", { approvals: "yes" })).status, 400);
  assert.equal((await post(app, "/notify", { approvals: true })).status, 200);
  await several();
  assert.equal(bodies.length, 0, "what waited before stays quiet");

  waiting = [...waiting, { id: "first", createdAt: Date.now() }];
  await until(() => bodies.length > 0);
  await several();
  assert.deepEqual(bodies, ["Zorro needs your approval for an action."]);
  waiting = [{ id: "second", createdAt: Date.now() }];
  await until(() => bodies.length > 1);
  await app.close();

  app = await open(plugins, options);
  await several();
  assert.equal(bodies.length, 2);
  const { enabled, approvals } = await get(app, "/notify");
  assert.deepEqual({ enabled, approvals }, { enabled: false, approvals: true });

  assert.equal((await post(app, "/notify", { approvals: false })).status, 200);
  waiting = [{ id: "third", createdAt: Date.now() }];
  await several();
  assert.equal(bodies.length, 2);
});
