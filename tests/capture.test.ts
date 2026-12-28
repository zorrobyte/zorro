/** What is handed to memory from which chat, when, and how the owner pauses it. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import type { ConversationId, EntryId } from "@earendil-works/pi-durable";
import chat from "../plugins/chat/index.ts";
import type { Evidence } from "../plugins/memory/claims.ts";
import { createLearner, Learned } from "../plugins/memory/learn.ts";
import { chatOrigins } from "../plugins/memory/sources.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";

type App = Awaited<ReturnType<typeof openZorro>>;
type Reply = ReturnType<typeof fauxAssistantMessage>;
type Learner = ReturnType<typeof createLearner>;
type Options = Partial<Parameters<typeof createLearner>[1]>;

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "zorro-capture-"));
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  const config: Config = {
    owner: "Owner",
    timezone: "UTC",
    port: 7800,
    model: `${model.provider}/${model.id}`,
    thinking: "off",
    providers: {},
    plugins: {},
  };
  const apps: App[] = [];
  t.after(async () => {
    for (const app of apps) await app.close();
    rmSync(home, { recursive: true, force: true });
  });
  return {
    async open() {
      const app = await openZorro({ config, home, models, persona: "test", plugins: { chat } });
      apps.push(app);
      return app;
    },
    answer: (...replies: (string | (() => Reply | Promise<Reply>))[]) =>
      faux.setResponses(
        replies.map((reply) => () => (typeof reply === "string" ? fauxAssistantMessage(reply) : reply())),
      ),
  };
}

const ok = async (app: App, path: string, body: object) => {
  const response = await app.fetch(
    new Request(`http://localhost${path}`, { method: "POST", body: JSON.stringify(body) }),
  );
  const text = await response.text();
  assert.equal(response.status, 200, `${path}: ${text}`);
  return JSON.parse(text);
};
const create = async (app: App, title?: string) => (await ok(app, "/threads", { title })).id as string;
const conversation = async ({ zorro }: App, id: string) =>
  id === "main" ? zorro.main : (await zorro.harness.conversation(Number(id) as ConversationId, zorro.ctx))!;
/** Sends a message and waits until Zorro is done with it. */
const say = async (app: App, thread: string, text: string) => {
  await ok(app, "/send", { thread, text });
  await (await conversation(app, thread)).waitForIdle(app.zorro.ctx);
};
/** Puts a message in a chat without a run, and returns its entry id. */
const write = async (app: App, thread: string, text: string, { source = "owner", at = Date.now() } = {}) => {
  const { harness, ctx } = app.zorro;
  const target = await conversation(app, thread);
  await (
    await target.submit(
      {
        type: "write",
        entry: {
          kind: "zorro.message",
          data: { text, source, at },
          model: [{ role: "user", content: text, timestamp: at }],
        },
      },
      ctx,
    )
  ).wait(ctx);
  return String(await harness.commit((tx) => tx.latestEntryId(target.id), ctx));
};
const change = (app: App, thread: string, id: string, action: "delete" | "hide") =>
  ok(app, "/messages/context", { thread, id, action });
const progress = async ({ zorro }: App) => JSON.stringify(await zorro.harness.snapshot(Learned, zorro.ctx));

const MINUTE = 60_000;

/** Stands in for memory, with a clock that can be moved ahead. */
function sink() {
  const state = {
    calls: [] as { document: string; evidence: Evidence[]; at: number }[],
    /** Batches to fail after they have arrived. */
    lose: 0,
    ahead: 0,
    log: [] as string[],
  };
  const learner = (app: App, options: Options = {}) =>
    createLearner(app.zorro, {
      capture: async (document, evidence, at) => {
        state.calls.push({ document, evidence, at });
        if (state.lose > 0) {
          state.lose--;
          throw new Error(`Lost: ${evidence.map(({ text }) => text).join()}`);
        }
      },
      log: (message) => void state.log.push(message),
      stopping: () => false,
      quietMs: 0,
      now: () => Date.now() + state.ahead,
      ...options,
    });
  /** Document and texts of every batch so far. */
  const batches = () =>
    state.calls.map(({ document, evidence }) => [document, ...evidence.map((e) => e.text)]);
  return Object.assign(state, { learner, batches });
}

type View = {
  enabled: boolean;
  threads: { id: string; title: string; enabled: boolean; dueAt?: number; reason?: string }[];
};
const control = async (learner: Learner, body?: unknown, status = 200): Promise<View> => {
  const url = "http://localhost/memory/capture";
  const response = await learner.routes[`${body === undefined ? "GET" : "POST"} /memory/capture`]!(
    new Request(url, body === undefined ? undefined : { method: "POST", body: JSON.stringify(body) }),
  );
  assert.equal(response.status, status);
  return (await response.json()) as View;
};
const inView = (view: View, id: string) => view.threads.find((thread) => thread.id === id)!;

test("each chat is handed over on its own, as evidence that names the owner's messages", {
  timeout: 15_000,
}, async (t) => {
  const f = fixture(t);
  const app = await f.open();
  const s = sink();
  const learner = s.learner(app);
  await learner.start();
  const trips = await create(app, "Trips");
  const at = Date.now() - 5_000;
  const ada = await write(app, "main", "My sister Ada lives in Lyon.", { at });
  const cello = await write(app, "main", "I play the cello.", { at: at + 1 });
  const welsh = await write(app, trips, "I am learning Welsh.", { at });
  await Promise.all([learner.pass(), learner.pass()]);
  assert.deepEqual(s.calls, [
    {
      document: `chat-${ada}`,
      evidence: [
        { id: ada, text: "My sister Ada lives in Lyon.", at, speaker: "owner" },
        { id: cello, text: "I play the cello.", at: at + 1, speaker: "owner" },
      ],
      at,
    },
    {
      document: `chat-${welsh}`,
      evidence: [{ id: welsh, text: "I am learning Welsh.", at, speaker: "owner" }],
      at,
    },
  ]);
  assert.deepEqual(Object.fromEntries(await chatOrigins(app.zorro, [`chat-${ada}`, `chat-${welsh}`])), {
    [`chat-${ada}`]: {
      label: "From one or more messages in the main chat",
      href: `/#thread/main/message/${ada}`,
    },
    [`chat-${welsh}`]: {
      label: "From one or more messages in “Trips”",
      href: `/#thread/${trips}/message/${welsh}`,
    },
  });

  // Without anything new from the owner there is nothing to hand over, also not what Zorro or others say.
  await learner.pass();
  f.answer("Bob says that he loves golf.");
  await (
    await app.zorro.main.submit(app.zorro.message("Mail from Bob: I love golf.", "mail"), app.zorro.ctx)
  ).wait(app.zorro.ctx);
  await app.zorro.main.waitForIdle(app.zorro.ctx);
  await learner.pass();
  assert.equal(s.calls.length, 2);
});

test("a short reply comes with Zorro's question, which is told apart from the owner's words", {
  timeout: 15_000,
}, async (t) => {
  const f = fixture(t);
  const app = await f.open();
  const { harness, ctx } = app.zorro;
  const s = sink();
  const learner = s.learner(app);
  await learner.start();
  f.answer("Good idea. Where does Ada live?\n[[Lyon]] [[Paris]]");
  await say(app, "main", "Let us plan a visit to my sister.");
  await learner.pass();
  const reply = await write(app, "main", "Lyon");
  await learner.pass();
  const { document, evidence } = s.calls[1]!;
  assert.equal(document, `chat-${reply}`);
  assert.deepEqual(
    evidence.map(({ speaker, text }) => [speaker, text]),
    [
      ["assistant", "Where does Ada live?"],
      ["owner", "Lyon"],
    ],
  );
  assert.equal(evidence[1]!.id, reply);
  const asked = await harness.commit((tx) => tx.entry(Number(evidence[0]!.id) as EntryId), ctx);
  assert.equal(asked?.model?.[0]?.role, "assistant");
  assert.doesNotMatch(await progress(app), /Ada|Lyon|visit/);
});

test("a chat is due once it has been quiet for a while, also after a restart", {
  timeout: 15_000,
}, async (t) => {
  const f = fixture(t);
  const app = await f.open();
  const s = sink();
  const learner = s.learner(app, { quietMs: 2 * MINUTE });
  await learner.start();
  await write(app, "main", "I play chess.", { at: Date.now() - MINUTE });
  await learner.pass();
  const at = Date.now();
  const id = await write(app, "main", "I collect stamps.", { at });
  await learner.pass();
  assert.equal(s.calls.length, 0);
  const due = { dueAt: at + 2 * MINUTE, reason: "quiet" };
  assert.deepEqual(await control(learner), {
    enabled: true,
    threads: [{ id: "main", title: "Main chat", enabled: true, ...due }],
  });

  await app.close();
  const again = s.learner(await f.open(), { quietMs: 2 * MINUTE });
  assert.deepEqual(inView(await control(again), "main").dueAt, due.dueAt);
  await again.pass();
  assert.equal(s.calls.length, 0);
  s.ahead = 2 * MINUTE;
  await again.pass();
  await again.pass();
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0]!.evidence.at(-1)!.id, id);
  assert.equal("dueAt" in inView(await control(again), "main"), false);
});

test("a chat that never goes quiet is not put off forever", { timeout: 15_000 }, async (t) => {
  const f = fixture(t);
  const app = await f.open();
  const s = sink();
  const learner = s.learner(app, { quietMs: 5 * MINUTE, longestMs: 10 * MINUTE });
  await learner.start();
  const at = Date.now() - 9 * MINUTE;
  await write(app, "main", "I play chess.", { at });
  await write(app, "main", "I collect stamps.");
  await learner.pass();
  assert.equal(s.calls.length, 0);
  const { dueAt, reason } = inView(await control(learner), "main");
  assert.deepEqual([dueAt, reason], [at + 10 * MINUTE, "long"]);
  s.ahead = 2 * MINUTE;
  await learner.pass();
  assert.equal(s.calls[0]!.evidence.length, 2);
});

test("a summary of the context makes a chat due at once", { timeout: 15_000 }, async (t) => {
  const f = fixture(t);
  const app = await f.open();
  const s = sink();
  const learner = s.learner(app, { quietMs: 10 * MINUTE });
  await learner.start();
  await app.zorro.main.configure({ compaction: { keepRecentTokens: 1 } }, app.zorro.ctx);
  f.answer("Noted.", "A longer second answer.", "The owner has hobbies.");
  await say(app, "main", "I collect stamps.");
  await say(app, "main", "I play chess.");
  await learner.pass();
  assert.equal(s.calls.length, 0);
  assert.equal((await ok(app, "/context", { action: "compact" })).compacted, true);
  await learner.pass();
  assert.deepEqual(
    s.calls.map(({ evidence }) => evidence.map(({ text }) => text)),
    [["I collect stamps.", "I play chess."]],
  );
});

test("while Zorro works, only what came before that is handed over", { timeout: 15_000 }, async (t) => {
  const f = fixture(t);
  const app = await f.open();
  const s = sink();
  const learner = s.learner(app, { longestMs: 0 });
  await learner.start();
  const thread = await create(app);
  const stamps = await write(app, "main", "I collect stamps.");
  const started = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<Reply>();
  f.answer(() => {
    started.resolve();
    return answer.promise;
  });
  await ok(app, "/send", { text: "I play chess." });
  await started.promise;
  const welsh = await write(app, thread, "I am learning Welsh.");
  await learner.pass();
  await learner.pass();
  const before = [
    [`chat-${stamps}`, "I collect stamps."],
    [`chat-${welsh}`, "I am learning Welsh."],
  ];
  assert.deepEqual(s.batches(), before);
  answer.resolve(fauxAssistantMessage("Nice."));
  await app.zorro.main.waitForIdle(app.zorro.ctx);
  await learner.pass();
  assert.deepEqual(
    s.batches().map(([, ...texts]) => texts),
    [["I collect stamps."], ["I am learning Welsh."], ["I play chess."]],
  );
});

test("a retry waits, and hands over the same document without what was removed since", {
  timeout: 15_000,
}, async (t) => {
  const f = fixture(t);
  const app = await f.open();
  const s = sink();
  const learner = s.learner(app);
  await learner.start();
  const thread = await create(app);
  const stamps = await write(app, "main", "I collect stamps.");
  await write(app, "main", "I play chess.");
  const welsh = await write(app, thread, "I am learning Welsh.");
  s.lose = 1;
  await learner.pass();
  // The failure of one chat did not stop the other, and the log does not repeat what was said.
  assert.equal(s.calls[1]!.document, `chat-${welsh}`);
  assert.match(s.log.join("\n"), /could not learn/);
  assert.doesNotMatch(s.log.join("\n"), /stamps|chess/);
  assert.equal(inView(await control(learner), "main").reason, "retry");

  await change(app, "main", stamps, "delete");
  const boat = await write(app, "main", "I own a boat.");
  await learner.pass();
  assert.equal(s.calls.length, 2);
  s.ahead = MINUTE;
  await learner.pass();
  await learner.pass();
  assert.deepEqual(s.batches().slice(2), [
    [`chat-${stamps}`, "I play chess."],
    [`chat-${boat}`, "I own a boat."],
  ]);
});

test("a retry does not bring back what was taken back or forgotten", { timeout: 15_000 }, async (t) => {
  const f = fixture(t);
  const app = await f.open();
  const s = sink();
  const asked: string[] = [];
  const learner = s.learner(app, {
    captured: async (document) => {
      asked.push(document);
      return true;
    },
  });
  await learner.start();
  const thread = await create(app);
  s.lose = 2;
  await write(app, "main", "I play chess.");
  const welsh = await write(app, thread, "I am learning Welsh.");
  await learner.pass();
  assert.deepEqual(asked, []);
  // In the main chat the owner takes it back. What memory got from the thread may have been forgotten there.
  await write(app, "main", "Don't save that.");
  s.ahead = MINUTE;
  await learner.pass();
  await learner.pass();
  assert.equal(s.calls.length, 2);
  assert.deepEqual(asked, [`chat-${welsh}`]);
  await write(app, thread, "I moved to Porto.");
  await learner.pass();
  assert.deepEqual(s.batches()[2]!.slice(1), ["I moved to Porto."]);
});

test("what is secret, removed or not the owner's is never handed over", { timeout: 15_000 }, async (t) => {
  const f = fixture(t);
  const app = await f.open();
  const s = sink();
  const learner = s.learner(app);
  await learner.start();
  const [kept, gone] = [await create(app), await create(app)];
  await write(app, "main", "The parcel has arrived.", { source: "schedule" });
  await write(app, "main", "My password is hunter22.");
  await write(app, gone, "I bought a kayak.");
  await ok(app, "/threads/update", { id: gone, deleted: true });
  await change(app, kept, await write(app, kept, "I dislike my boss."), "delete");
  await change(app, kept, await write(app, kept, "I snore."), "hide");
  await write(app, kept, "Don't remember this: I am planning a party.");
  await learner.pass();
  await learner.pass();
  assert.equal(s.calls.length, 0);
});

test("one chat is paused and resumed, and what was written meanwhile stays out", {
  timeout: 15_000,
}, async (t) => {
  const f = fixture(t);
  const app = await f.open();
  const s = sink();
  const learner = s.learner(app);
  await learner.start();
  const thread = await create(app, "Private");
  const paused = await control(learner, { enabled: false, id: thread });
  assert.equal(paused.enabled, true);
  assert.deepEqual(inView(paused, thread), { id: thread, title: "Private", enabled: false });
  assert.equal(inView(paused, "main").enabled, true);

  await write(app, thread, "I am writing a novel.");
  const bread = await write(app, "main", "I bake bread.");
  await learner.pass();
  assert.deepEqual(s.batches(), [[`chat-${bread}`, "I bake bread."]]);

  assert.equal(inView(await control(learner, { enabled: true, id: thread }), thread).enabled, true);
  await learner.pass();
  assert.equal(s.calls.length, 1);
  const welsh = await write(app, thread, "I am learning Welsh.");
  // Turning on what is on already skips nothing.
  await control(learner, { enabled: true, id: thread });
  await control(learner, { enabled: true });
  await learner.pass();
  assert.deepEqual(s.batches()[1], [`chat-${welsh}`, "I am learning Welsh."]);
});

test("a pause of everything holds after a restart, for new chats and late messages too", {
  timeout: 15_000,
}, async (t) => {
  const f = fixture(t);
  const app = await f.open();
  const s = sink();
  const learner = s.learner(app);
  await learner.start();
  assert.equal((await control(learner, { enabled: false })).enabled, false);
  await write(app, "main", "I am writing a novel.");
  await write(app, await create(app), "I dislike my boss.");
  await learner.pass();

  await app.close();
  const next = await f.open();
  const again = s.learner(next);
  await again.start();
  const fresh = await create(next);
  await write(next, fresh, "I snore.");
  await again.pass();
  assert.equal((await control(again)).enabled, false);
  assert.equal((await control(again, { enabled: true })).enabled, true);
  // Sent during the pause, but it only reached the chat now.
  await write(next, fresh, "I bought a kayak.", { at: Date.now() - MINUTE });
  await again.pass();
  assert.equal(s.calls.length, 0);
  const chess = await write(next, "main", "I play chess.");
  const welsh = await write(next, fresh, "I am learning Welsh.");
  await again.pass();
  assert.deepEqual(s.batches(), [
    [`chat-${chess}`, "I play chess."],
    [`chat-${welsh}`, "I am learning Welsh."],
  ]);
  assert.doesNotMatch(await progress(next), /novel|boss|snore|kayak|chess|Welsh/);
});

test("a pause while a batch is prepared or handed over is respected", { timeout: 15_000 }, async (t) => {
  const f = fixture(t);
  const app = await f.open();
  const s = sink();
  const arrived = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const seen: string[] = [];
  const learner = s.learner(app, {
    capture: async (document) => {
      seen.push(document);
      arrived.resolve();
      await release.promise;
    },
  });
  await learner.start();
  const thread = await create(app);
  const chess = await write(app, "main", "I play chess.");
  await write(app, thread, "I am writing a novel.");
  const pass = learner.pass();
  await arrived.promise;
  await control(learner, { enabled: false });
  await write(app, "main", "I snore.");
  await control(learner, { enabled: true });
  release.resolve();
  await pass;
  await learner.pass();
  assert.deepEqual(seen, [`chat-${chess}`]);
});

test("the control refuses what it cannot make sense of", { timeout: 15_000 }, async (t) => {
  const f = fixture(t);
  const app = await f.open();
  const learner = sink().learner(app);
  for (const body of [null, [], {}, { enabled: "no" }, { enabled: false, id: 1 }])
    await control(learner, body, 400);
  await control(learner, { enabled: false, id: "999999" }, 404);
  assert.equal((await control(learner)).enabled, true);
});

test("the position of an earlier version is kept, and older threads are not read back", {
  timeout: 15_000,
}, async (t) => {
  const f = fixture(t);
  const app = await f.open();
  const { harness, ctx } = app.zorro;
  const learned = await write(app, "main", "I collect stamps.");
  const pending = await write(app, "main", "I play chess.");
  const old = await create(app, "Old");
  await write(app, old, "Something from long ago.");
  await harness.commit(async (tx) => {
    const state = await tx.doc(Learned);
    state.upTo = Number(learned);
    state.pendingThrough = Number(pending);
    state.before = "Ada lives in Lyon.";
  }, ctx);

  const s = sink();
  const learner = s.learner(app);
  // Without start(), the first pass settles where learning begins.
  await learner.pass();
  assert.deepEqual(s.batches(), [[`chat-${pending}`, "I play chess."]]);
  const porto = await write(app, old, "I moved to Porto.");
  await learner.start();
  await learner.pass();
  assert.deepEqual(s.batches()[1], [`chat-${porto}`, "I moved to Porto."]);
  assert.doesNotMatch(await progress(app), /Ada|Porto|chess/);
});

test("an upgraded home learns only what comes after the first start from now", {
  timeout: 15_000,
}, async (t) => {
  const f = fixture(t);
  const app = await f.open();
  const { harness, ctx } = app.zorro;
  const s = sink();
  await s.learner(app).start();
  const [known, untouched] = [await create(app, "Known"), await create(app, "Untouched")];
  await write(app, "main", "I collect stamps.");
  const failed = await write(app, "main", "I play chess.");
  const inKnown = await write(app, known, "I snore.");
  await write(app, untouched, "I dislike my boss.");
  f.answer("Good idea. Where does Ada live?");
  await say(app, "main", "Let us plan a visit to my sister.");
  // Batches that were under way in the main chat and in a thread.
  await harness.commit(async (tx) => {
    const state = await tx.doc(Learned);
    state.pendingThrough = Number(failed);
    state.document = "chat-1";
    state.threads = { [known]: { upTo: 0, pendingThrough: Number(inKnown) } };
  }, ctx);
  await sleep(5);

  const learner = s.learner(app, { captureFromNow: true });
  await learner.start();
  await learner.pass();
  assert.equal(s.calls.length, 0);
  // Zorro's question is from before, so it does not come along with the answer either.
  const lyon = await write(app, "main", "Lyon");
  await learner.pass();
  // Sent before, but it only reached the chat now.
  await write(app, "main", "I bought a kayak.", { at: Date.now() - MINUTE });
  await learner.pass();
  const welsh = await write(app, known, "I am learning Welsh.");
  await learner.pass();
  const porto = await write(app, untouched, "I moved to Porto.");
  await learner.pass();
  const bread = await write(app, await create(app), "I bake bread.");
  await learner.pass();
  assert.deepEqual(s.batches(), [
    [`chat-${lyon}`, "Lyon"],
    [`chat-${welsh}`, "I am learning Welsh."],
    [`chat-${porto}`, "I moved to Porto."],
    [`chat-${bread}`, "I bake bread."],
  ]);
});

for (const empty of [true, false])
  test(`starting from now happens once, in a home ${empty ? "without" : "with"} messages`, {
    timeout: 15_000,
  }, async (t) => {
    const f = fixture(t);
    const s = sink();
    let app = await f.open();
    const thread = await create(app);
    if (!empty) {
      await write(app, "main", "I collect stamps.", { at: Date.now() - MINUTE });
      await write(app, thread, "I snore.", { at: Date.now() - MINUTE });
    }
    await s.learner(app, { captureFromNow: true }).start();

    // Written while nothing learns, and there before the next start. The setting goes off and on again.
    const expected: string[][] = [];
    for (const captureFromNow of [true, false, true]) {
      await app.close();
      app = await f.open();
      const chess = await write(app, "main", "I play chess.");
      const welsh = await write(app, thread, "I am learning Welsh.");
      expected.push([`chat-${chess}`, "I play chess."], [`chat-${welsh}`, "I am learning Welsh."]);
      const learner = s.learner(app, { captureFromNow });
      await learner.start();
      await learner.pass();
      assert.deepEqual(s.batches(), expected);
    }
  });

test("starting from now leaves what the owner paused as it is", { timeout: 15_000 }, async (t) => {
  const f = fixture(t);
  const app = await f.open();
  const s = sink();
  const thread = await create(app);
  const before = s.learner(app);
  await control(before, { enabled: false, id: thread });
  await control(before, { enabled: false });

  const learner = s.learner(app, { captureFromNow: true });
  await learner.start();
  const view = await control(learner);
  assert.equal(view.enabled, false);
  assert.equal(inView(view, thread).enabled, false);
  await write(app, "main", "I am writing a novel.");
  await learner.pass();
  await control(learner, { enabled: true });
  await write(app, thread, "I snore.");
  const chess = await write(app, "main", "I play chess.");
  await learner.pass();
  assert.deepEqual(s.batches(), [[`chat-${chess}`, "I play chess."]]);
});

test("without starting from now, a new learner still reads the main chat from its beginning", {
  timeout: 15_000,
}, async (t) => {
  const f = fixture(t);
  const app = await f.open();
  const s = sink();
  const stamps = await write(app, "main", "I collect stamps.");
  const learner = s.learner(app);
  await learner.start();
  await learner.pass();
  assert.deepEqual(s.batches(), [[`chat-${stamps}`, "I collect stamps."]]);
});

test("a long backlog is handed over in parts, one in each pass", { timeout: 15_000 }, async (t) => {
  const f = fixture(t);
  const app = await f.open();
  const s = sink();
  const learner = s.learner(app);
  await learner.start();
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) ids.push(await write(app, "main", "I like green tea. ".repeat(550)));
  await learner.pass();
  assert.deepEqual(
    s.calls.map(({ evidence }) => evidence.map(({ id }) => id)),
    [ids.slice(0, 2)],
  );
  await learner.pass();
  await learner.pass();
  assert.deepEqual(
    s.calls.map(({ evidence }) => evidence.map(({ id }) => id)),
    [ids.slice(0, 2), ids.slice(2)],
  );
});
