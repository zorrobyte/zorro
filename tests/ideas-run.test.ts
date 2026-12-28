/** The life of an idea and the feed's own settings, with the real chat, a scripted model and a clock the test moves. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { contentText, createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import chat from "../plugins/chat/index.ts";
import { type Evidence, parseCandidates } from "../plugins/intelligence/evidence.ts";
import { LIFETIME, Runs, type RunView, startText } from "../plugins/intelligence/ideas.ts";
import intelligence, { Library } from "../plugins/intelligence/index.ts";
import type { FeedEntry, IdeaEntry } from "../plugins/intelligence/stream.ts";
import { Archive } from "../plugins/memory/archive.ts";
import memory from "../plugins/memory/index.ts";
import { ownWords } from "../plugins/memory/screen.ts";
import type { Config } from "../src/config.ts";
import type { ChatItem } from "../src/history.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";

type Reply = ReturnType<typeof fauxAssistantMessage>;
type Page<T> = { items: T[]; enabled: boolean };
type Input = {
  allowed: string[];
  evidence: { ref: string; text: string; speaker: string }[];
  existing: { kind: string; title: string }[];
  today: string;
  brief?: string;
  /** What long-term memory has. */
  known?: string;
};

const DAY = 24 * 60;
const quote = "sorting open tickets";
const idea = {
  kind: "idea",
  title: "Prepare the ticket review",
  text: "Idea: have the open tickets sorted before each review.",
  reason: "You said that sorting them first worked.",
  category: "productivity",
  includes: ["A sorted list"],
  how: "Zorro would draft the list.",
};
const update = { kind: "feed", title: "Weekly review", text: "The ticket sorting worked." };

/** An answer that waits until the test lets it go. */
function held() {
  const started = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<Reply>();
  return {
    started: started.promise,
    release: (text: string) => reply.resolve(fauxAssistantMessage(text)),
    respond: () => {
      started.resolve();
      return reply.promise;
    },
  };
}

function fixture(t: TestContext, plugins: Record<string, Plugin> = { chat, intelligence }, timezone = "UTC") {
  let now = Date.parse("2027-01-02T02:59Z");
  t.mock.method(Date, "now", () => now);
  t.mock.method(console, "log", () => {});
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  const config: Config = {
    owner: "Owner",
    timezone,
    port: 7800,
    model: `${model.provider}/${model.id}`,
    thinking: "off",
    providers: {},
    plugins: {},
  };
  const home = mkdtempSync(join(tmpdir(), "zorro-ideas-"));
  let app: Awaited<ReturnType<typeof openZorro>>;
  t.after(async () => {
    await app?.close();
    rmSync(home, { recursive: true, force: true });
  });

  const settle = async () => {
    for (let i = 0; app.zorro.harness.wake().active && i < 150; i++) await setTimeout(10);
    assert.equal(app.zorro.harness.wake().active, false);
  };
  const open = async () => {
    app = await openZorro({ config, home, models, persona: "test", plugins });
    await settle();
    return app;
  };
  const get = async <T>(path: string) => {
    const response = await app.fetch(new Request(`http://localhost${path}`));
    assert.equal(response.status, 200, path);
    return (await response.json()) as T;
  };
  const post = async <T = Record<string, unknown>>(path: string, body: unknown, status = 200) => {
    const response = await app.fetch(
      new Request(`http://localhost${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
    const text = await response.text();
    assert.equal(response.status, status, `${path}: ${text}`);
    return (status === 200 ? JSON.parse(text) : text) as T;
  };
  const owner = async (text: string) => {
    const { main, ctx, message } = app.zorro;
    const entry = message(text, "owner").entry!;
    const model = [{ role: "user" as const, content: text, timestamp: now }];
    await main.submit({ type: "write", entry: { ...entry, model } }, ctx);
  };
  const tick = async (minutes: number) => {
    now += minutes * 60_000;
    app.zorro.harness.resume();
    await settle();
  };
  const ideas = async () => (await get<Page<IdeaEntry>>("/intelligence/stream?tab=ideas")).items;
  return {
    faux,
    home,
    open,
    settle,
    get,
    post,
    owner,
    tick,
    ideas,
    reopen: async () => {
      await app.close();
      return open();
    },
    feed: (query = "") => get<Page<FeedEntry>>(`/intelligence/stream?tab=feed${query}`),
    run: async (id: string) => (await get<{ run: RunView }>(`/intelligence/idea/run?id=${id}`)).run,
    start: async (id: string) => (await post<{ run: RunView }>("/intelligence/idea/start", { id })).run,
    /** What the page does with a prepared run. */
    send: (run: RunView) => post("/send", { id: run.request, text: run.text }),
    idle: () => app.zorro.main.waitForIdle(app.zorro.ctx),
    chat: async () => (await get<{ messages: ChatItem[] }>("/history")).messages,
    /** The owner writes about their tickets, and the next review proposes these entries. Returns what it was given. */
    async review(entries: object[], { minutes = DAY, verdict = async () => {} } = {}) {
      await owner(`Today ${quote} worked.`);
      let input: Input | undefined;
      faux.setResponses([
        (context) => {
          input = JSON.parse(contentText(context.messages.at(-1)!.content)) as Input;
          const { ref } = input.evidence.findLast(({ text }) => text.includes(quote))!;
          const cited = entries.map((entry) => ({ ...entry, sources: [{ ref, quote }] }));
          return fauxAssistantMessage(JSON.stringify(cited));
        },
        async (context) => {
          const { candidates } = JSON.parse(contentText(context.messages.at(-1)!.content)) as {
            candidates: object[];
          };
          await verdict();
          return fauxAssistantMessage(JSON.stringify(candidates.map((_, index) => index)));
        },
      ]);
      await tick(minutes);
      assert.ok(input);
      return input;
    },
  };
}

test("an idea starts once in the main chat, and only the owner's word retires it", {
  timeout: 20_000,
}, async (t) => {
  const f = fixture(t);
  await f.open();
  await f.review([idea], { minutes: 1 });
  const [offer] = await f.ideas();
  assert.ok(offer);
  assert.equal(offer.reason, idea.reason);
  assert.equal(offer.run, undefined);
  const { id } = offer;
  const before = (await f.chat()).length;

  // Asking for it prepares one request, however often that happens. Nothing is in the chat yet.
  const [run, again] = await Promise.all([f.start(id), f.start(id)]);
  assert.deepEqual(run, again);
  assert.equal(run.state, "prepared");
  assert.match(run.text!, /> \*\*Prepare the ticket review\*\*[\s\S]*> - A sorted list/);
  assert.equal((await f.chat()).length, before);
  assert.equal(f.faux.state.callCount, 2);

  // It outlives a restart word for word, so a repeat is the same message to the chat.
  await f.reopen();
  assert.deepEqual(await f.start(id), run);
  const reply = held();
  f.faux.setResponses([reply.respond]);
  await Promise.all([f.send(run), f.send(run)]);
  await reply.started;
  const working = await f.run(id);
  assert.equal(working.state, "working");
  assert.equal(working.text, undefined);
  assert.deepEqual(await f.start(id), working);
  await f.post("/intelligence/idea/complete", { id, completed: true }, 409);

  reply.release("I would sort them by age first.");
  await f.idle();
  const answered = await f.run(id);
  assert.deepEqual([answered.state, answered.completed], ["answered", false]);
  const messages = (await f.chat()).slice(before);
  assert.deepEqual(
    messages.map(({ id: message, role }) => [message === answered.message, role]),
    [
      [true, "owner"],
      [false, "zorro"],
    ],
  );
  // An answer is not proof of anything, so the idea stays.
  assert.equal((await f.ideas())[0]?.run?.state, "answered");

  await f.reopen();
  await f.send(run);
  await f.idle();
  assert.deepEqual(await f.run(id), answered);
  assert.equal((await f.chat()).length, before + 2);
  assert.equal(f.faux.state.callCount, 3);

  await f.post("/intelligence/idea/complete", { id, completed: true });
  assert.deepEqual(await f.ideas(), []);
  await f.post("/intelligence/idea/complete", { id, completed: false });
  assert.equal((await f.ideas()).length, 1);
  await f.post("/intelligence/idea/complete", { id, completed: true });

  // A later review gets neither the offer as the owner's words, nor the idea back.
  const input = await f.review([{ ...idea, text: "Idea: the same once more." }]);
  const said = input.evidence.filter(({ speaker }) => speaker === "owner").map(({ text }) => text);
  assert.doesNotMatch(said.join("\n"), /sorted before each review/);
  assert.deepEqual(input.existing, []);
  assert.deepEqual(await f.ideas(), []);
  // The retired idea was the only proposal, so the second answer was never asked for.
  assert.equal(f.faux.getPendingResponseCount(), 1);
});

test("a failed or stopped start keeps the idea, and trying again is a new request", {
  timeout: 20_000,
}, async (t) => {
  const f = fixture(t);
  await f.open();
  await f.review([idea], { minutes: 1 });
  const { id } = (await f.ideas())[0]!;

  const first = await f.start(id);
  f.faux.setResponses([
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "Test model rejected" }),
  ]);
  await f.send(first);
  await f.idle();
  assert.equal((await f.run(id)).state, "failed");
  await f.post("/intelligence/idea/complete", { id, completed: true }, 409);

  const second = await f.start(id);
  assert.equal(second.state, "prepared");
  assert.notEqual(second.request, first.request);
  const reply = held();
  f.faux.setResponses([reply.respond]);
  await f.send(second);
  await reply.started;
  const stopping = f.post("/stop", { thread: "main" });
  await setTimeout(50);
  reply.release("Too late.");
  await stopping;
  await f.idle();
  assert.equal((await f.run(id)).state, "stopped");
  await f.post("/intelligence/idea/complete", { id, completed: true }, 409);
  assert.equal((await f.ideas())[0]?.run?.state, "stopped");

  const third = await f.start(id);
  assert.equal(new Set([first.request, second.request, third.request]).size, 3);

  // Removing the idea takes the words kept for its message along.
  const app = await f.reopen();
  await f.post("/intelligence/remove", { id });
  assert.deepEqual((await app.zorro.harness.snapshot(Runs, app.zorro.ctx))?.runs, {});
});

test("ideas expire two weeks after a review last found them, also across a restart", {
  timeout: 20_000,
}, async (t) => {
  const f = fixture(t);
  await f.open();
  await f.review([idea], { minutes: 1 });
  const [offer] = await f.ideas();
  assert.ok(offer);
  assert.equal(offer.expiresAt, offer.at + LIFETIME);
  await f.tick(14 * DAY - 1);
  assert.equal((await f.ideas()).length, 1);
  await f.tick(1);
  assert.deepEqual(await f.ideas(), []);
  await f.reopen();
  assert.deepEqual(await f.ideas(), []);
  assert.deepEqual((await f.get<{ items: unknown[] }>("/intelligence")).items, []);
  await f.post("/intelligence/idea/start", { id: offer.id }, 410);

  // The same words, found again in a newer message, are offered anew and leave no earlier version.
  const input = await f.review([idea]);
  assert.deepEqual(input.existing, []);
  const [renewed] = await f.ideas();
  assert.ok(renewed);
  assert.deepEqual([renewed.id, renewed.at], [offer.id, Date.now()]);
  assert.equal(renewed.sources.length, 2);
  assert.deepEqual(renewed.previous, []);

  await f.post("/intelligence/dismiss", { id: offer.id, dismissed: true });
  await f.post("/intelligence/idea/start", { id: offer.id }, 410);
});

test("a deadline ends an idea earlier, but one that was started can still be followed", {
  timeout: 20_000,
}, async (t) => {
  const f = fixture(t);
  await f.open();
  await f.review(
    [
      { ...idea, deadline: "2027-01-04" },
      { ...idea, title: "Too late", deadline: "2027-01-01" },
      { ...idea, title: "Far away", deadline: "2028-01-01" },
      { ...idea, title: "Left alone", deadline: "2027-01-04" },
    ],
    { minutes: 1 },
  );
  const offers = new Map((await f.ideas()).map((offer) => [offer.title, offer]));
  assert.deepEqual([...offers.keys()].sort(), ["Far away", "Left alone", idea.title]);
  const { id, expiresAt } = offers.get(idea.title)!;
  assert.equal(expiresAt, Date.parse("2027-01-04T23:59:59.999Z"));
  const far = offers.get("Far away")!;
  assert.equal(far.expiresAt, far.at + LIFETIME);

  const run = await f.start(id);
  f.faux.setResponses([fauxAssistantMessage("Here is a plan.")]);
  await f.send(run);
  await f.idle();
  // The review in between has the new chat to look at, and finds nothing.
  f.faux.setResponses([fauxAssistantMessage("[]")]);
  await f.tick(3 * DAY);
  assert.deepEqual((await f.ideas()).map(({ title }) => title).sort(), ["Far away", idea.title]);
  assert.equal((await f.start(id)).state, "answered");
});

test("turning the feed off stops new updates at once, and keeps ideas and what was there", {
  timeout: 20_000,
}, async (t) => {
  const f = fixture(t);
  await f.open();
  await f.review([{ ...update, reason: "It is your weekly routine." }], { minutes: 1 });
  const [first] = (await f.feed()).items;
  assert.equal(first?.reason, "It is your weekly routine.");

  // Turned off while the review is being checked.
  const late = { ...update, title: "Second review" };
  await f.review([late, idea], {
    verdict: async () => {
      await f.post("/intelligence/feed", { enabled: false });
    },
  });
  const off = await f.feed();
  assert.equal(off.enabled, false);
  assert.deepEqual(
    off.items.map(({ title }) => title),
    [update.title],
  );
  assert.equal((await f.ideas()).length, 1);

  await f.reopen();
  assert.equal((await f.feed()).enabled, false);
  const input = await f.review([late, { ...idea, title: "Another idea" }]);
  assert.ok(!input.allowed.includes("feed") && input.allowed.includes("idea"));
  assert.equal((await f.feed()).items.length, 1);
  assert.equal((await f.ideas()).length, 2);

  await f.post("/intelligence/feed", { enabled: true });
  assert.equal((await f.feed()).enabled, true);
  await f.post("/intelligence/feed", { enabled: "yes" }, 400);
});

test("the feed can be searched back to earlier versions, and what was seen stays seen", {
  timeout: 20_000,
}, async (t) => {
  const f = fixture(t);
  const app = await f.open();
  await f.review([update, { ...update, title: "Garden", text: "The roses were planted." }], { minutes: 1 });
  await f.review([{ ...update, text: "Tickets took an hour." }]);
  const titles = async (query: string) =>
    (await f.feed(`&q=${encodeURIComponent(query)}`)).items.map(({ title }) => title);
  assert.deepEqual(await titles("ROSES planted"), ["Garden"]);
  assert.deepEqual(await titles("sorting worked weekly"), [update.title]);
  assert.deepEqual(await titles("roses hour"), []);
  for (const query of ["?!", "x".repeat(201)]) {
    const path = `/intelligence/stream?tab=feed&q=${encodeURIComponent(query)}`;
    assert.equal((await app.fetch(new Request(`http://localhost${path}`))).status, 400);
  }

  const unread = async () => (await f.feed()).items.map(({ title, unread }) => [title, unread]);
  const [newest, older] = (await f.feed()).items;
  assert.ok(newest && older && newest.at > older.at);
  await f.post("/intelligence/seen", { tab: "feed", through: older.at });
  const partly = [
    [update.title, true],
    ["Garden", false],
  ];
  assert.deepEqual(await unread(), partly);
  // Another device that is behind takes nothing back, and a time to come does not hide what is yet to be written.
  await f.post("/intelligence/seen", { tab: "feed", through: 1 });
  assert.deepEqual(await unread(), partly);
  await f.post("/intelligence/seen", { tab: "feed", through: Date.now() + 1e9 });
  await f.reopen();
  assert.deepEqual(
    (await unread()).map(([, fresh]) => fresh),
    [false, false],
  );
  await f.review([{ ...update, text: "Tickets were quick." }]);
  assert.deepEqual((await unread())[0], [update.title, true]);
  await f.post("/intelligence/seen", { tab: "goals", through: 1 }, 400);
  await f.post("/intelligence/seen", { tab: "feed", through: -1 }, 400);
});

test("a review sees neither side threads nor messages the owner deleted", { timeout: 20_000 }, async (t) => {
  const f = fixture(t);
  const app = await f.open();
  const { id: thread } = await f.post<{ id: string }>("/threads", { title: "Side" });
  f.faux.setResponses([fauxAssistantMessage("Lisbon is lovely.")]);
  await f.post("/send", { text: "I am planning a trip to Lisbon.", thread });
  const { services, ctx } = app.zorro;
  for (const conversation of await services.threads!()) await conversation.waitForIdle(ctx);
  await f.owner("The surprise party is on Friday.");
  await f.settle();
  const party = (await f.chat()).find(({ text }) => text.includes("party"))!;
  await f.post("/messages/context", { id: party.id, action: "delete" });

  const input = await f.review([update], { minutes: 1 });
  assert.deepEqual(
    input.evidence.map(({ text }) => text),
    [`Today ${quote} worked.`],
  );
});

test("entries go with the message they rest on, and return when a hidden one is shown again", {
  timeout: 20_000,
}, async (t) => {
  const f = fixture(t);
  const app = await f.open();
  const { services } = app.zorro;
  const habit = { kind: "reflection", title: "Review habit", text: "Sort before the review." };
  await f.review([idea, update, habit], { minutes: 1 });
  const { id } = (await f.ideas())[0]!;
  await f.post("/intelligence/heart", { id, hearted: true });
  assert.match((await services.intelligenceContext?.()) ?? "", /Review habit/);
  const source = (await f.chat()).find(({ text }) => text.includes(quote))!;

  await f.post("/messages/context", { id: source.id, action: "hide" });
  assert.deepEqual(await f.ideas(), []);
  assert.deepEqual((await f.feed()).items, []);
  assert.deepEqual((await f.get<{ items: unknown[] }>("/intelligence")).items, []);
  assert.equal(await services.intelligenceContext?.(), "[]");
  await f.post("/intelligence/idea/start", { id }, 404);

  // Neither the entries nor the owner's opinion of them reach the next review.
  const input = await f.review([{ ...idea, title: "Plan the retrospective" }]);
  assert.deepEqual(input.existing, []);
  assert.doesNotMatch(JSON.stringify(input), /Prepare the ticket review|Weekly review|Review habit/);
  assert.equal(input.evidence.length, 1);

  await f.post("/messages/context", { id: source.id, action: "show" });
  assert.deepEqual((await f.ideas()).map(({ title }) => title).sort(), [
    "Plan the retrospective",
    idea.title,
  ]);
  assert.equal((await f.feed()).items.length, 1);

  await f.post("/messages/context", { id: source.id, action: "delete" });
  await f.reopen();
  assert.deepEqual(
    (await f.ideas()).map(({ title }) => title),
    ["Plan the retrospective"],
  );
  assert.deepEqual((await f.feed()).items, []);
});

test("Zorro's answer to a deleted message is no evidence, nor is what the owner took back", {
  timeout: 20_000,
}, async (t) => {
  const f = fixture(t);
  await f.open();
  f.faux.setResponses([
    fauxAssistantMessage("Noted, the surprise party is on Friday."),
    fauxAssistantMessage("Mondays it is."),
  ]);
  await f.post("/send", { text: "The surprise party is on Friday." });
  await f.idle();
  const party = (await f.chat()).find(({ role, text }) => role === "owner" && text.includes("party"))!;
  await f.post("/messages/context", { id: party.id, action: "delete" });
  assert.ok((await f.chat()).some(({ text }) => text.startsWith("Noted, the surprise party")));
  await f.post("/send", { text: "I sort my tickets on Mondays." });
  await f.idle();
  await f.owner("I may quit my job.");
  await f.owner("Forget what I just said.");

  const input = await f.review([update], { minutes: 1 });
  assert.deepEqual(
    input.evidence.map(({ text }) => text),
    ["I sort my tickets on Mondays.", "Mondays it is.", `Today ${quote} worked.`],
  );
});

test("a review gets what long-term memory holds at that time, and keeps no copy of it", {
  timeout: 20_000,
}, async (t) => {
  const f = fixture(t, { chat, intelligence, memory });
  const fact = "The owner plays golf.";
  const files = new Archive(f.home, "UTC");
  await files.open();
  const [golf] = await files.append(
    "import-1",
    [{ text: fact, kind: "fact", salience: "normal", confidence: 0.9, quote: fact, evidence: ["1"] }],
    Date.now(),
  );
  await files.close();

  // Memory asks the model too, for its standing pages. It gets no usable answer, which leaves its facts as they are.
  const inputs: Input[] = [];
  const actor: Parameters<typeof f.faux.setResponses>[0][number] = (context) => {
    type Request = Partial<Input> & { candidates?: object[] };
    let input: Request = {};
    try {
      input = JSON.parse(contentText(context.messages.at(-1)!.content)) as Request;
    } catch {
      // Not from a review.
    }
    if (input.candidates) return fauxAssistantMessage("[0]");
    if (!input.allowed) return fauxAssistantMessage("[]");
    inputs.push(input as Input);
    const { ref } = input.evidence!.at(-1)!;
    const sources = [{ ref, quote: "golf more often" }];
    return fauxAssistantMessage(JSON.stringify([{ ...idea, title: "Book a round", sources }]));
  };
  f.faux.setResponses(Array.from({ length: 20 }, () => actor));
  const app = await f.open();
  await f.owner("I want to play golf more often.");
  await f.tick(1);
  assert.equal(inputs.length, 1);
  assert.ok(inputs[0]!.known?.includes(fact));
  // It is no evidence, so an entry cannot cite it.
  assert.ok(inputs[0]!.evidence.every(({ text }) => !text.includes(fact)));
  assert.equal((await f.ideas()).length, 1);
  const library = await app.zorro.harness.snapshot(Library, app.zorro.ctx);
  assert.ok(!JSON.stringify(library).includes(fact));

  await f.post("/knowledge/forget", { ids: [golf!.id], confirm: true });
  await f.owner("I still want to play golf more often.");
  await f.tick(DAY);
  assert.equal(inputs.length, 2);
  assert.ok(!inputs[1]!.known?.includes(fact));
});

test("a reworded title is the same idea, so a dismissal holds", { timeout: 20_000 }, async (t) => {
  const f = fixture(t);
  await f.open();
  await f.review([idea], { minutes: 1 });
  const { id } = (await f.ideas())[0]!;
  const text = "Idea: sort them the evening before.";
  await f.review([
    { ...idea, title: "The ticket review: prepare", text },
    { ...idea, title: "Ticket review, prepare", text: "Idea: once more." },
  ]);
  const offers = await f.ideas();
  assert.deepEqual(
    offers.map((offer) => [offer.id, offer.title, offer.text]),
    [[id, idea.title, text]],
  );
  assert.equal(offers[0]!.previous.length, 1);

  await f.post("/intelligence/dismiss", { id, dismissed: true });
  const input = await f.review([{ ...idea, title: "Prepare your ticket review", text: "Idea: again." }]);
  assert.deepEqual(input.existing, []);
  assert.deepEqual(await f.ideas(), []);
  // Nothing was left to verify.
  assert.equal(f.faux.getPendingResponseCount(), 1);
});

test("a full feed leaves room for the ideas a review should not repeat", { timeout: 20_000 }, async (t) => {
  const f = fixture(t);
  await f.open();
  const updates = Array.from({ length: 10 }, (_, i) => ({ ...update, title: `Update ${i}` }));
  await f.review([...updates, idea], { minutes: 1 });
  const { existing } = await f.review([]);
  assert.equal(existing.filter(({ kind }) => kind === "feed").length, 8);
  assert.deepEqual(
    existing.filter(({ kind }) => kind === "idea").map(({ title }) => title),
    [idea.title],
  );
});

test("a deadline still to come holds when the idea is found again without it", {
  timeout: 20_000,
}, async (t) => {
  const f = fixture(t);
  await f.open();
  await f.review([{ ...idea, deadline: "2027-01-05" }], { minutes: 1 });
  await f.review([idea]);
  const [offer] = await f.ideas();
  assert.equal(offer?.at, Date.now());
  assert.equal(offer?.expiresAt, Date.parse("2027-01-05T23:59:59.999Z"));
});

test("a brief saved during a review only counts from the next one on", { timeout: 20_000 }, async (t) => {
  const f = fixture(t);
  await f.open();
  const text = "Two sentences per project.";
  const first = await f.review([update], {
    minutes: 1,
    verdict: async () => {
      await f.post("/intelligence/brief", { text });
    },
  });
  assert.equal(first.brief, undefined);
  const before = (await f.feed()).items;
  assert.equal(before[0]?.text, update.text);
  const second = await f.review([]);
  assert.equal(second.brief, text);
  assert.deepEqual((await f.feed()).items, before);
});

test("a feed turned off while a review drafts needs no second request", { timeout: 20_000 }, async (t) => {
  const f = fixture(t);
  await f.open();
  await f.owner(`Today ${quote} worked.`);
  f.faux.setResponses([
    async (context) => {
      await f.post("/intelligence/feed", { enabled: false });
      const { evidence } = JSON.parse(contentText(context.messages.at(-1)!.content)) as Input;
      return fauxAssistantMessage(
        JSON.stringify([{ ...update, sources: [{ ref: evidence[0]!.ref, quote }] }]),
      );
    },
    fauxAssistantMessage("[0]"),
  ]);
  await f.tick(1);
  assert.equal(f.faux.getPendingResponseCount(), 1);
  assert.deepEqual((await f.feed()).items, []);
});

test("without the plugin its saved reviews ask no model, and go on once it is back", {
  timeout: 20_000,
}, async (t) => {
  const plugins: Record<string, Plugin> = { chat, intelligence };
  const f = fixture(t, plugins);
  await f.open();
  await f.owner(`Today ${quote} worked.`);
  delete plugins.intelligence;
  await f.reopen();
  await f.tick(2 * DAY);
  assert.equal(f.faux.state.callCount, 0);

  plugins.intelligence = intelligence;
  f.faux.setResponses([fauxAssistantMessage("[]")]);
  await f.reopen();
  assert.equal(f.faux.state.callCount, 1);
  // Without anything new from the owner, the next nights ask nothing either.
  await f.tick(DAY);
  await f.tick(DAY);
  assert.equal(f.faux.state.callCount, 1);
});

test("a review is told the owner's day, not the one in UTC", { timeout: 20_000 }, async (t) => {
  const f = fixture(t, undefined, "Pacific/Auckland");
  await f.open();
  const { today } = await f.review([], { minutes: 11 * 60 + 2 });
  assert.equal(new Date(Date.now()).toISOString().slice(0, 10), "2027-01-02");
  assert.equal(today, "2027-01-03");
});

test("starting an idea needs the chat, and requests that make no sense are refused", {
  timeout: 20_000,
}, async (t) => {
  const f = fixture(t, { intelligence });
  const app = await f.open();
  await f.review([idea], { minutes: 1 });
  const { id } = (await f.ideas())[0]!;
  await f.post("/intelligence/idea/start", { id }, 409);
  assert.equal((await app.zorro.harness.snapshot(Runs, app.zorro.ctx))?.runs[id], undefined);
  await f.post("/intelligence/idea/start", { id: "__proto__" }, 400);
  await f.post("/intelligence/idea/complete", { id, completed: true }, 404);
  await f.post("/intelligence/idea/complete", { id }, 400);
  assert.equal((await f.get<{ run: unknown }>(`/intelligence/idea/run?id=${id}`)).run, null);
});

test("the message that starts an idea quotes the offer, so it is not taken for the owner's own words", () => {
  const { title, text, includes, how } = idea;
  const message = startText({
    title,
    text: "First line\nSecond line",
    idea: { category: "productivity", includes, how },
  });
  assert.match(message, /> First line\n> Second line/);
  const own = ownWords(message);
  assert.match(own, /ask before you change or send anything/);
  assert.doesNotMatch(own, /Prepare|line|sorted/);
  assert.doesNotMatch(startText({ title, text }), /> -/);
});

test("reasons and deadlines are optional, checked and screened", () => {
  const evidence: Evidence[] = [{ kind: "chat", id: "7", speaker: "owner", text: "Sort my tickets" }];
  const sources = [{ ref: "chat:7", quote: "Sort my tickets" }];
  const plain = { kind: "idea", title: "Sorting", text: "Sort.", sources };
  const parse = (extra: object) => parseCandidates([{ ...plain, ...extra }], ["idea"], evidence);
  assert.equal(parse({ reason: " You asked. " })[0]?.reason, "You asked.");
  for (const reason of [undefined, 3, "", "x".repeat(241)])
    assert.equal("reason" in parse({ reason })[0]!, false, String(reason));
  assert.deepEqual(parse({ reason: "Your password is TopSecret123!" }), []);
  assert.equal(parse({ deadline: "2027-02-28" })[0]?.idea?.until, Date.parse("2027-02-28T23:59:59.999Z"));
  for (const deadline of ["2027-02-30", "soon", "2027-13-01", 5])
    assert.equal(parse({ deadline })[0]?.idea?.until, undefined, String(deadline));
});
