import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { ConversationId, EntryId, SubmissionId } from "@earendil-works/pi-durable";
import chat from "../plugins/chat/index.ts";
import {
  type Commitment,
  changeCommitment,
  FIRST_FOLLOW_UP,
  followUp,
  forgetEvidence,
  isDue,
  openCommitment,
} from "../plugins/proactive/commitments.ts";
import {
  cooldownMinutes,
  explain,
  heldBack,
  type Mutes,
  type Nudge,
  opinion,
  originalLink,
  preference,
} from "../plugins/proactive/feedback.ts";
import proactive from "../plugins/proactive/index.ts";
import { categoryOf, day, defaults, eventFrom, minute } from "../plugins/proactive/policy.ts";
import { loadConfig } from "../src/config.ts";
import { history } from "../src/history.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";

type View = {
  settings: { dailyLimit: number; sourceCooldownMinutes: number };
  today: { sent: number; reviews: number };
  nudges: {
    id: string;
    text: string;
    category: string;
    rating: string | null;
    dismissed: boolean;
    reaction?: string;
    why: string[];
    original?: { href: string };
    message?: string;
  }[];
  pending: { id: string; waiting?: string; removable: boolean }[];
  categories: { name: string; muted: boolean; until?: number; record: string }[];
  commitments: {
    id: string;
    title: string;
    party?: string;
    status: string;
    nextAt?: number;
    followUps: number;
    evidence: { quote: string; href?: string }[];
  }[];
};

const now = Date.parse("2027-01-02T12:00Z");
const nudge = (change: Partial<Nudge> = {}): Nudge => ({
  id: "mail:1",
  title: "Invoice",
  detail: "An invoice arrived.",
  source: "mail",
  category: "email",
  observedAt: now,
  text: "An invoice is due.",
  sentAt: now,
  submissionId: 1 as SubmissionId,
  ...change,
});
const event = (change: object = {}) =>
  eventFrom(
    { id: "mail:2", title: "Letter", detail: "A letter.", source: "mail", category: "email", ...change },
    now,
  );

function fixture(
  t: TestContext,
  settings: Record<string, unknown> = {},
  plugins: Record<string, Plugin> = {},
) {
  const clock = Date.now.bind(Date);
  let offset = 0;
  t.mock.method(Date, "now", () => clock() + offset);
  const home = mkdtempSync(join(tmpdir(), "zorro-feedback-"));
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  const { config } = loadConfig(home);
  let app: Awaited<ReturnType<typeof openZorro>> | undefined;
  t.after(async () => {
    await app?.close();
    rmSync(home, { recursive: true, force: true });
  });
  const open = async () => {
    app = await openZorro({
      home,
      models,
      persona: "test",
      plugins: { ...plugins, proactive },
      config: {
        ...config,
        timezone: "UTC",
        model: `${model.provider}/${model.id}`,
        plugins: {
          proactive: {
            pollMilliseconds: 25,
            settings: {
              afterChat: false,
              reviewTimes: [],
              quietStart: "00:00",
              quietEnd: "00:00",
              dailyLimit: 10,
              spacingMinutes: 0,
              sourceCooldownMinutes: 60,
              sourceDailyLimit: 5,
              ...settings,
            },
          },
        },
      },
    });
  };
  const get = async () => {
    const response = await app!.fetch(new Request("http://localhost/feedback/data"));
    assert.equal(response.status, 200);
    return (await response.json()) as View;
  };
  const post = async (path: string, body: unknown) => {
    const response = await app!.fetch(
      new Request(`http://localhost${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
    return { status: response.status, body: await response.json().catch(() => undefined) };
  };
  return {
    faux,
    open,
    get,
    post,
    zorro: () => app!.zorro,
    fetch: (path: string) => app!.fetch(new Request(`http://localhost${path}`)) as Promise<Response>,
    /** Restarts Zorro, after that much time. The clock moves while it is closed, so nothing starts too early. */
    reopen: async (milliseconds = 0) => {
      await app!.close();
      offset += milliseconds;
      await open();
    },
    later: (milliseconds: number) => {
      offset += milliseconds;
    },
    propose: (...texts: string[]) =>
      faux.setResponses(
        texts.map((text) =>
          fauxAssistantMessage(fauxToolCall("message_owner", { text }), { stopReason: "toolUse" }),
        ),
      ),
    async until(check: (view: View) => boolean) {
      for (let tries = 0; tries < 300; tries++) {
        const view = await get();
        if (check(view)) return view;
        await setTimeout(10);
      }
      assert.fail(`Timed out: ${JSON.stringify(await get())}`);
    },
    texts: async () => (await history(app!.zorro.main, app!.zorro.ctx, 20)).map((message) => message.text),
  };
}

test("events get a category from their id, source or connector", () => {
  const category = (id: string, source: string) => categoryOf({ id, source });
  assert.equal(category("channel:gmail:1", "Gmail"), "email");
  assert.equal(category("watch:1:1", "https://example.org/page"), "watches");
  assert.equal(category("commitment:1:1", "tracked commitments"), "commitments");
  assert.equal(category("x", "https://news.example.org/a"), "news-example-org");
  assert.equal(category("x", "Home Assistant!"), "home-assistant");
  assert.equal(category("x", "constructor"), "other");
  assert.equal(event({ category: "shopping" }).category, "shopping");
  assert.throws(() => event({ category: "Not A Slug" }));
  assert.throws(() => event({ url: "javascript:alert(1)" }));
  assert.throws(() => event({ url: "https://user:secret@example.org/" }));
});

test("opinions change the cooldown within bounds, and explicit ones win", () => {
  assert.equal(opinion(nudge({ reaction: "👎", rating: { value: "useful", at: now } })), 1);
  assert.equal(opinion(nudge({ reaction: "👎" })), -1);
  assert.equal(opinion(nudge({ dismissedAt: now })), -0.5);
  assert.equal(opinion(nudge({ attention: "ignored" })), -0.25);
  assert.equal(opinion(nudge({ requested: true, rating: { value: "not_useful", at: now } })), 0);

  const bad = nudge({ rating: { value: "not_useful", at: now } });
  const good = nudge({ rating: { value: "useful", at: now } });
  assert.equal(preference([], "email", now), 0);
  assert.equal(preference([bad], "calendar", now), 0);
  assert.ok(preference([bad, bad], "email", now) < preference([bad], "email", now));
  assert.ok(preference([bad], "email", now + 60 * day) > preference([bad], "email", now));
  assert.equal(preference([bad], "email", now + 91 * day), 0);

  const wait = (nudges: Nudge[], base = 180) =>
    cooldownMinutes(preference(nudges, "email", now), { sourceCooldownMinutes: base });
  assert.equal(wait([]), 180);
  assert.ok(wait([good]) < 180);
  assert.ok(wait([bad]) > 180);
  assert.ok(wait([bad], 0) > 0);
  // Without a mute a category still gets a chance once a week.
  assert.equal(wait(Array.from({ length: 200 }, () => bad)), 7 * 24 * 60);
});

test("a source is held back by mutes, its daily limit and its cooldown", () => {
  const settings = { ...defaults, sourceCooldownMinutes: 60, sourceDailyLimit: 2 };
  const held = (item: ReturnType<typeof event>, nudges: Nudge[], mutes: Mutes = {}, at = now) =>
    heldBack(item, { nudges, mutes }, settings, at, (sentAt) => at - sentAt < day);
  const sent = nudge({ sentAt: now - 30 * minute });
  const other = event({ source: "other mail" });

  assert.equal(held(event(), []), undefined);
  assert.equal(held(event(), [sent]), "source cooldown");
  assert.equal(held(event(), [sent], {}, now + 31 * minute), undefined);
  assert.equal(held(event({ urgent: true }), [sent]), undefined);
  assert.equal(held(event({ urgent: true }), [sent, sent]), "source limit reached");
  assert.equal(held(event(), [{ ...sent, requested: true }]), undefined);

  assert.equal(held(other, [sent]), undefined);
  // Dislike holds back the whole category.
  assert.equal(held(other, [{ ...sent, rating: { value: "not_useful", at: now } }]), "source cooldown");

  assert.equal(held(event({ urgent: true }), [], { email: { at: now } }), "muted");
  assert.equal(held(event(), [], { email: { at: now, until: now + 1 } }), "muted");
  assert.equal(held(event(), [], { email: { at: now, until: now } }), undefined);
  assert.equal(held(event({ requested: true }), [sent, sent], { email: { at: now } }), undefined);
});

test("a nudge explains itself and links only to known places", () => {
  const show = (at: number) => new Date(at).toISOString();
  const pacing = { number: 2, dailyLimit: 3, considered: 4, cooldownMinutes: 720, preference: -0.3 };
  const why = explain(nudge({ pacing }), show).join("\n");
  assert.match(why, /mail, noticed 2027-01-02T12:00:00.000Z: “Invoice”/);
  assert.match(why, /strongest of 4/);
  assert.match(why, /message 2 of at most 3/);
  assert.match(why, /12 hours apart/);
  assert.match(explain(nudge({ requested: true }), show).join("\n"), /You asked for/);

  const link = (change: Partial<Nudge>) => originalLink(nudge(change))?.href;
  assert.equal(link({ url: "https://example.org/mail/1" }), "https://example.org/mail/1");
  assert.equal(link({ id: "watch:1:1", source: "https://example.org/page" }), "https://example.org/page");
  assert.equal(link({ id: "chat:42" }), "/#thread/main/message/42");
  assert.equal(link({ id: "commitment:c7:9" }), "/feedback#commitment-c7");
  assert.equal(link({ id: "chat:x", source: "javascript:alert(1)" }), undefined);
});

test("commitments follow up a few times, and end with their evidence", () => {
  const items: Record<string, Commitment> = {};
  const evidence = {
    kind: "chat" as const,
    conversationId: 1 as ConversationId,
    entryId: 5 as EntryId,
    quote: "waiting on a refund",
    at: now,
  };
  const input = { id: "c1", title: "Refund", nextAt: now + FIRST_FOLLOW_UP, evidence };
  const item = openCommitment(items, input, now);
  assert.equal(openCommitment(items, input, now + 1), item);
  assert.equal(isDue(item, now), false);

  let at = item.nextAt!;
  const ids = new Set<string>();
  while (item.nextAt !== undefined) {
    at = item.nextAt;
    assert.ok(isDue(item, at));
    const next = followUp(item, at, String);
    assert.match(next.detail, /waiting on a refund/);
    ids.add(next.id);
  }
  assert.equal(ids.size, 5);
  assert.equal(item.status, "open");

  changeCommitment(item, { nextAt: at + day }, at);
  assert.equal(item.followUps, 0);
  changeCommitment(item, { status: "done", evidence: { kind: "page", quote: "Done.", at } }, at);
  assert.equal(item.nextAt, undefined);
  assert.equal(item.evidence.length, 2);
  changeCommitment(item, { status: "open" }, at);
  forgetEvidence(item, (entry) => entry.kind === "chat", at);
  assert.equal(item.status, "open");
  forgetEvidence(item, () => true, at);
  assert.equal(item.status, "dropped");
  assert.equal(item.evidence.length, 0);
});

test("feedback survives a restart, a source cools down and a mute spares what was asked for", {
  timeout: 20_000,
}, async (t) => {
  const zorro = fixture(t);
  const send = (id: string, source: string) =>
    zorro.post("/api/initiative/events", { id, source, title: `Title ${id}`, detail: "Something changed." });
  await zorro.open();
  zorro.propose("First.", "Second.");
  assert.deepEqual((await send("calendar:1", "calendar")).body, { queued: true });
  const sent = await zorro.until(({ nudges }) => nudges[0]?.message !== undefined);
  assert.equal(sent.nudges[0]!.text, "First.");
  assert.equal(sent.today.sent, 1);
  assert.match(sent.nudges[0]!.why.join(" "), /It came from calendar.*message 1 of at most 10/);
  assert.equal((await zorro.post("/feedback/rate", { id: "calendar:1", rating: "useful" })).status, 200);

  await zorro.reopen();
  assert.equal((await zorro.get()).nudges[0]!.rating, "useful");
  await zorro.post("/feedback/rate", { id: "calendar:1", rating: null });
  await zorro.post("/feedback/dismiss", { id: "calendar:1" });
  assert.equal((await zorro.get()).nudges[0]!.dismissed, true);

  await send("calendar:2", "calendar");
  await send("mail:1", "mail");
  await zorro.until(({ nudges }) => nudges.length === 2);
  assert.deepEqual(await zorro.texts(), ["First.", "Second."]);
  const held = (await zorro.get()).pending;
  assert.deepEqual(
    held.map(({ id, waiting }) => ({ id, waiting })),
    [{ id: "calendar:2", waiting: "Held back: source cooldown" }],
  );
  assert.equal(zorro.faux.state.callCount, 2);

  await zorro.post("/feedback/mute", { category: "calendar", muted: true });
  await zorro.until(({ pending }) => pending.length === 0);
  await zorro.zorro().services.initiative!.enqueue({
    id: "calendar:3",
    source: "calendar",
    title: "Reminder",
    detail: "You asked for this.",
    requested: true,
  });
  const last = await zorro.until(({ nudges }) => nudges.length === 3);
  assert.match(last.nudges[0]!.why.join(" "), /You asked for/);
  assert.equal(last.today.sent, 2);
  assert.equal(zorro.faux.state.callCount, 2);
  await zorro.post("/feedback/mute", { category: "calendar", muted: false });
  assert.equal((await zorro.get()).categories.find(({ name }) => name === "calendar")?.muted, false);
});

test("a reaction in the chat counts, and silence for a day is noticed", { timeout: 20_000 }, async (t) => {
  const zorro = fixture(t, {}, { chat });
  await zorro.open();
  zorro.propose("Look at this.");
  await zorro.post("/api/initiative/events", { id: "a", source: "mail", title: "A", detail: "A." });
  const { nudges } = await zorro.until((view) => view.nudges[0]?.message !== undefined);
  const id = nudges[0]!.message!.split("/").at(-1);
  const record = async () => (await zorro.get()).categories.find(({ name }) => name === "mail")?.record;
  assert.equal((await zorro.post("/messages/react", { id, emoji: "👎" })).status, 200);
  assert.equal((await zorro.get()).nudges[0]!.reaction, "👎");
  assert.match((await record()) ?? "", /1 not useful/);
  await zorro.post("/messages/react", { id });
  assert.equal((await zorro.get()).nudges[0]!.reaction, undefined);
  zorro.later(day + minute);
  assert.match((await record()) ?? "", /1 ignored/);
});

test("a commitment needs the owner's words, is followed up when due and links back to them", {
  timeout: 20_000,
}, async (t) => {
  const zorro = fixture(t);
  await zorro.open();
  const track = (title: string, quote: string) =>
    fauxAssistantMessage(fauxToolCall("commitment_track", { title, quote, party: "Acme" }), {
      stopReason: "toolUse",
    });
  zorro.faux.setResponses([
    track("Invented", "I promised Acme a report"),
    track("Refund from Acme", "waiting on a refund"),
    fauxAssistantMessage("Noted."),
  ]);
  const { main, ctx, message } = zorro.zorro();
  await (await main.submit(message("I'm still waiting on a refund from Acme.", "owner"), ctx)).wait(ctx);
  const { commitments } = await zorro.get();
  assert.equal(commitments.length, 1);
  const [refund] = commitments;
  assert.equal(refund!.title, "Refund from Acme");
  assert.match(refund!.evidence[0]!.href!, /^\/#thread\/main\/message\/\d+$/);
  assert.equal(zorro.faux.state.callCount, 3);

  zorro.propose("Any word from Acme about the refund?");
  await zorro.reopen(FIRST_FOLLOW_UP + minute);
  const view = await zorro.until(({ nudges }) => nudges.length === 1);
  assert.equal(view.nudges[0]!.category, "commitments");
  assert.equal(view.nudges[0]!.original?.href, `/feedback#commitment-${refund!.id}`);
  assert.equal(view.commitments[0]!.followUps, 1);

  await zorro.post("/feedback/commitments/update", { id: refund!.id, status: "done" });
  const [closed] = (await zorro.get()).commitments;
  assert.equal(closed!.status, "done");
  assert.equal(closed!.nextAt, undefined);
  assert.equal(closed!.evidence.length, 2);
});

test("the page is served with its policy, and the owner can change what waits", async (t) => {
  const zorro = fixture(t, { pausedUntil: Date.now() + day });
  await zorro.open();
  const page = await zorro.fetch("/feedback");
  assert.equal(page.status, 200);
  const script = /<script>([\s\S]*)<\/script>/.exec(await page.text())![1]!;
  const hash = createHash("sha256").update(script).digest("base64");
  assert.ok(page.headers.get("content-security-policy")?.includes(`'sha256-${hash}'`));
  assert.doesNotThrow(() => new Function(script));

  const waiting = { id: "mail:1", source: "mail", title: "Mail", detail: "A letter." };
  await zorro.post("/api/initiative/events", waiting);
  assert.equal((await zorro.get()).pending.length, 1);
  assert.equal((await zorro.post("/feedback/pending/dismiss", { id: "mail:1" })).status, 200);
  assert.equal((await zorro.get()).pending.length, 0);
  assert.deepEqual((await zorro.post("/api/initiative/events", waiting)).body, { queued: false });

  assert.equal((await zorro.post("/feedback/settings", { dailyLimit: 1 })).status, 200);
  assert.equal((await zorro.get()).settings.dailyLimit, 1);
  const added = await zorro.post("/feedback/commitments", {
    title: "Call Sam",
    quote: "I told Sam I would call",
  });
  assert.equal(added.status, 200);
  assert.equal((await zorro.get()).commitments[0]!.id, added.body.id);

  for (const [path, body, status] of [
    ["/feedback/rate", { id: "missing", rating: "useful" }, 404],
    ["/feedback/rate", { id: "missing", rating: "great" }, 400],
    ["/feedback/pending/dismiss", { id: "missing" }, 409],
    ["/feedback/mute", { category: "Not A Slug", muted: true }, 400],
    ["/feedback/mute", { category: "mail", muted: true, days: 0 }, 400],
    ["/feedback/settings", { sourceDailyLimit: -1 }, 400],
    ["/feedback/commitments", { title: "No evidence" }, 400],
    ["/feedback/commitments/update", { id: "missing", status: "done" }, 404],
  ] as const)
    assert.equal((await zorro.post(path, body)).status, status, `${path} ${JSON.stringify(body)}`);
  assert.equal(zorro.faux.state.callCount, 0);
});
