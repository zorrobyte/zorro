/** Forgetting by plan and confirmation, over the real archive, chat and review library in a temporary home. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import type { EntryId } from "@earendil-works/pi-durable";
import chat from "../plugins/chat/index.ts";
import { type Item, itemId, type Kind, type Source } from "../plugins/intelligence/evidence.ts";
import { Runs } from "../plugins/intelligence/ideas.ts";
import { Library } from "../plugins/intelligence/index.ts";
import { Stream } from "../plugins/intelligence/stream.ts";
import type { Claim } from "../plugins/memory/claims.ts";
import { type Derived, type DerivedItem, PLAN_LIFETIME, type Trace } from "../plugins/memory/cleanup.ts";
import { derivedFrom } from "../plugins/memory/cleanup-derived.ts";
import { knowledgeRoutes, REMAINS } from "../plugins/memory/manage.ts";
import { createNative, type NativeMemory } from "../plugins/memory/native.ts";
import { chatOrigins } from "../plugins/memory/sources.ts";
import type { ShownFact } from "../plugins/memory/types.ts";
import { Commitments } from "../plugins/proactive/commitments.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";

type Choice = { scope: string; plan: string; digest: string; effect: string; remains: string };
type Answer = Choice & {
  code: number;
  error?: string;
  permanent: boolean;
  expiresAt: number;
  facts: ShownFact[];
  repeats: ShownFact[];
  stored: ShownFact[];
  derived: { checked: boolean; items: DerivedItem[]; option?: Choice };
  reachable: Trace[];
  moreReachable: number;
  limits: string[];
  forgotten: string[];
  left?: string[];
  derivedRemoved: string[];
};

const UNKNOWN = "00000000-0000-4000-8000-000000000000";

async function fixture(t: TestContext, { derived }: { derived?: Derived } = {}) {
  let now = Date.parse("2026-12-01T10:00:00Z");
  t.mock.method(Date, "now", () => now);
  const home = mkdtempSync(join(tmpdir(), "zorro-cleanup-"));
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
  const logs: string[] = [];
  /** Every call that reached the archive's forgetting, and a failure to put in its way. */
  const forgotten: string[][] = [];
  const trouble: { before?: Error; after?: Error } = {};
  let claims: Claim[] = [];
  let native: NativeMemory;
  const knowledge: Plugin = (zorro) => {
    native = createNative(zorro, {
      ask: () => assert.fail("nothing here asks a model"),
      extract: async () => claims,
      log: (message) => logs.push(message),
      signal: new AbortController().signal,
    });
    const memory: NativeMemory = {
      ...native,
      async forget(ids) {
        forgotten.push(ids);
        if (trouble.before) throw trouble.before;
        await native.forget(ids);
        if (trouble.after) throw trouble.after;
      },
    };
    return {
      routes: knowledgeRoutes({
        memory,
        owner: config.owner,
        changed: () => {},
        origins: (documentIds) => chatOrigins(zorro, documentIds),
        derived: derived ?? derivedFrom(zorro),
        log: (message) => logs.push(message),
      }),
      start: async () => assert.equal(await native.open(), true),
      stop: () => native.close(),
    };
  };
  let app: Awaited<ReturnType<typeof openZorro>>;
  const open = async () => {
    app = await openZorro({ config, home, models, persona: "test", plugins: { chat, knowledge } });
  };
  t.after(async () => {
    await app?.close();
    rmSync(home, { recursive: true, force: true });
  });
  await open();

  const call = async (path: string, body: object) => {
    const response = await app.fetch(
      new Request(`http://localhost${path}`, { method: "POST", body: JSON.stringify(body) }),
    );
    return { ...((await response.json()) as Answer), code: response.status };
  };
  const library = async () => {
    const { harness, ctx } = app.zorro;
    const [state, stream, started] = await Promise.all([
      harness.snapshot(Library, ctx),
      harness.snapshot(Stream, ctx),
      harness.snapshot(Runs, ctx),
    ]);
    return structuredClone({
      items: Object.keys(state?.items ?? {}).sort(),
      excluded: Object.keys(state?.excludedSources ?? {}).sort(),
      forgotten: Object.keys(state?.forgottenItems ?? {}).sort(),
      revision: state?.revision ?? 0,
      marks: Object.keys(stream?.marks ?? {}).sort(),
      runs: Object.keys(started?.runs ?? {}).sort(),
    });
  };
  return {
    home,
    logs,
    forgotten,
    trouble,
    call,
    library,
    pass(ms: number) {
      now += ms;
    },
    zorro: () => app.zorro,
    reopen: async () => {
      await app.close();
      await open();
    },
    plan: (...ids: string[]) => call("/knowledge/forget/plan", { ids }),
    confirm: (plan: string) => call("/knowledge/forget/confirm", { plan, confirm: true }),
    active: async () => (await native.active()).map(({ text }) => text).sort(),
    /** All that is written in the memory files. */
    files: () =>
      Object.fromEntries(
        [
          "MEMORY.md",
          "USER.md",
          ...readdirSync(join(home, "memory")).map((name) => join("memory", name)),
        ].flatMap((path) => {
          try {
            return [[path, readFileSync(join(home, path), "utf8")]];
          } catch {
            return [];
          }
        }),
      ),
    async add(text: string, requestId: string) {
      const { code, stored } = await call("/knowledge/add", { text, requestId });
      assert.equal(code, 200);
      return stored[0]!.id;
    },
    /** The owner writes this in the main chat, and memory learns it as it stands. Returns the message and the fact. */
    async learn(text: string) {
      const { main, message, ctx, harness } = app.zorro;
      const entry = message(text, "owner").entry!;
      const said = [{ role: "user" as const, content: text, timestamp: now }];
      await (await main.submit({ type: "write", entry: { ...entry, model: said } }, ctx)).wait(ctx);
      const id = String(await harness.commit((tx) => tx.latestEntryId(main.id), ctx));
      claims = [
        { text, kind: "fact", salience: "normal", confidence: 0.9, quote: text, evidence: [id] },
      ] satisfies Claim[];
      await native.capture(`chat-${id}`, [{ id, text, at: now, speaker: "owner" }], now);
      const fact = (await native.active()).find((item) => item.text === text);
      assert.ok(fact);
      return { message: id, fact: fact.id };
    },
    /** Puts an entry in the library as a review would have, and returns its id. */
    async entry(kind: Kind, title: string, message: string, more: Partial<Item> = {}) {
      const source: Source = { kind: "chat", id: message, speaker: "owner", quote: "as said" };
      const id = itemId({ kind, title });
      const item: Item = { kind, title, text: `${title}.`, id, at: now, source, sources: [source], ...more };
      await app.zorro.harness.commit(async (tx) => {
        (await tx.doc(Library)).items[id] = item;
        (await tx.doc(Stream)).marks[id] = { heartedAt: now };
        if (kind === "idea")
          (await tx.doc(Runs)).runs[id] = {
            attempt: 1,
            request: `idea:${id}:1`,
            text: "Start",
            startedAt: now,
          };
      }, app.zorro.ctx);
      return id;
    },
  };
}

test("a plan shows the exact facts and changes nothing, and one confirmation forgets them for good", {
  timeout: 15_000,
}, async (t) => {
  const f = await fixture(t);
  const golf = await f.add("I play golf on Sundays.", "request-1");
  await f.add("I prefer trains.", "request-2");
  const files = f.files();

  const plan = await f.plan(golf, golf);
  assert.equal(plan.code, 200);
  assert.equal(plan.scope, "facts");
  assert.equal(plan.permanent, true);
  assert.deepEqual(
    plan.facts.map(({ id, text }) => ({ id, text })),
    [{ id: golf, text: "I play golf on Sundays." }],
  );
  assert.deepEqual(plan.repeats, []);
  assert.match(plan.digest, /^[0-9a-f]{64}$/);
  assert.equal(plan.expiresAt, Date.now() + PLAN_LIFETIME);
  assert.equal(plan.remains, REMAINS);
  assert.match(plan.effect, /Only these facts are removed, for good/);
  assert.ok(plan.limits.some((line) => /memory service used before/.test(line)));
  assert.deepEqual(plan.derived, { checked: true, items: [] });
  assert.equal((await f.plan(golf)).digest, plan.digest);

  // Without the word to go ahead, the plan stays good and nothing happens.
  assert.equal((await f.call("/knowledge/forget/confirm", { plan: plan.plan })).code, 409);
  assert.equal((await f.call("/knowledge/forget/confirm", { plan: plan.plan, confirm: "true" })).code, 409);
  assert.deepEqual(f.files(), files);
  assert.deepEqual(f.forgotten, []);

  // Sent twice at once, and again after a lost answer.
  const answers = await Promise.all([f.confirm(plan.plan), f.confirm(plan.plan)]);
  answers.push(await f.confirm(plan.plan));
  for (const answer of answers) {
    assert.equal(answer.code, 200);
    assert.deepEqual(answer.forgotten, [golf]);
    assert.deepEqual(answer.derivedRemoved, []);
  }
  assert.deepEqual(f.forgotten, [[golf]]);
  assert.deepEqual(await f.active(), ["I prefer trains."]);
  assert.doesNotMatch(JSON.stringify(f.files()), /golf/);
  assert.equal((await f.plan(golf)).code, 409);
  assert.doesNotMatch(f.logs.join("\n"), /golf|trains/);
});

test("the one-step request still works, and does not use up a plan for other facts", {
  timeout: 15_000,
}, async (t) => {
  const f = await fixture(t);
  const golf = await f.add("I play golf on Sundays.", "request-1");
  const trains = await f.add("I prefer trains.", "request-2");
  const plan = await f.plan(trains);
  assert.equal((await f.call("/knowledge/forget", { ids: [golf] })).code, 409);
  const done = await f.call("/knowledge/forget", { ids: [golf], confirm: true });
  assert.equal(done.code, 200);
  assert.deepEqual(done.forgotten, [golf]);
  assert.equal((await f.confirm(plan.plan)).code, 200);
  assert.deepEqual(await f.active(), []);
});

test("requests that make no sense, and plans that are unknown, old or from before a restart, are refused", {
  timeout: 15_000,
}, async (t) => {
  const f = await fixture(t);
  const golf = await f.add("I play golf on Sundays.", "request-1");
  for (const ids of [undefined, [], "all", [1], ["../x"], Array.from({ length: 101 }, () => golf)])
    assert.equal((await f.call("/knowledge/forget/plan", { ids })).code, 400);
  assert.equal((await f.plan(golf, "unheard-of")).code, 409);
  for (const plan of [undefined, 1, golf])
    assert.equal((await f.call("/knowledge/forget/confirm", { plan, confirm: true })).code, 400);
  assert.equal((await f.confirm(UNKNOWN)).code, 410);

  const old = await f.plan(golf);
  f.pass(PLAN_LIFETIME);
  assert.equal((await f.confirm(old.plan)).code, 410);
  const lost = await f.plan(golf);
  await f.reopen();
  assert.equal((await f.confirm(lost.plan)).code, 410);
  assert.deepEqual(await f.active(), ["I play golf on Sundays."]);
  assert.deepEqual(f.forgotten, []);
});

test("entries from the same message are offered apart, and go with their marks only when chosen", {
  timeout: 15_000,
}, async (t) => {
  const f = await fixture(t);
  const golf = await f.learn("I play golf on Sundays.");
  const cello = await f.learn("I play the cello.");
  const feed = await f.entry("feed", "Golf this week", golf.message);
  const idea = await f.entry("idea", "Book a tee time", golf.message);
  const reflection = await f.entry("reflection", "Sundays are taken", golf.message);
  const briefing = await f.entry("briefing", "A lower handicap", golf.message);
  const skill = await f.entry("skill", "Planning a round", golf.message);
  const note = await f.entry("person" as Kind, "Golf friends", golf.message);
  const other = await f.entry("feed", "Cello practice", cello.message);
  // An entry whose earlier version cites the message shows that version too.
  const source: Source = { kind: "chat", id: golf.message, speaker: "owner", quote: "golf" };
  const revised = await f.entry("feed", "Weekend", cello.message, {
    previous: [{ text: "Golf again.", at: Date.now(), sources: [source] }],
  });
  const { harness, main, ctx } = f.zorro();
  await harness.commit(async (tx) => {
    (await tx.doc(Commitments)).items.one = {
      id: "one",
      title: "Return the clubs",
      status: "open",
      createdAt: Date.now(),
      followUps: 0,
      evidence: [
        {
          kind: "chat",
          conversationId: main.id,
          entryId: Number(golf.message) as EntryId,
          quote: "golf",
          at: Date.now(),
        },
      ],
    };
  }, ctx);
  mkdirSync(join(f.home, "hindsight"));
  const linked = [feed, idea, reflection, briefing, revised].sort();
  const before = await f.library();
  const files = f.files();

  const plan = await f.plan(golf.fact);
  assert.equal(plan.scope, "facts");
  assert.deepEqual(plan.derived.items.map(({ id }) => id).sort(), linked);
  assert.deepEqual(
    plan.derived.items.find(({ id }) => id === idea),
    { id: idea, kind: "idea", title: "Book a tee time", href: "/desk#ideas" },
  );
  const { option } = plan.derived;
  assert.ok(option);
  assert.equal(option.scope, "facts-and-derived");
  assert.notEqual(option.plan, plan.plan);
  assert.notEqual(option.digest, plan.digest);
  assert.match(option.effect, /not the same as dismissing/);
  const named = (kind: Trace["kind"]) => plan.reachable.filter((trace) => trace.kind === kind);
  assert.deepEqual(named("skill"), [{ kind: "skill", title: "Planning a round" }]);
  assert.deepEqual(named("old-note"), [{ kind: "old-note", title: "Golf friends" }]);
  assert.deepEqual(named("started-idea"), [
    { kind: "started-idea", title: "Book a tee time", href: "/#thread/main" },
  ]);
  assert.deepEqual(named("commitment"), [
    { kind: "commitment", title: "Return the clubs", href: "/feedback" },
  ]);
  assert.deepEqual(
    named("message").map(({ href }) => href),
    [`/#thread/main/message/${golf.message}`],
  );
  assert.equal(named("old-memory").length, 1);
  assert.equal(plan.moreReachable, 0);
  assert.deepEqual(await f.library(), before);
  assert.deepEqual(f.files(), files);

  const done = await f.confirm(option.plan);
  assert.equal(done.code, 200);
  assert.deepEqual(done.forgotten, [golf.fact]);
  assert.deepEqual(done.derivedRemoved.toSorted(), linked);
  const kept = [skill, note, other].sort();
  assert.deepEqual(await f.library(), {
    items: kept,
    excluded: [`chat:${golf.message}`],
    forgotten: linked,
    revision: before.revision + 1,
    marks: kept,
    runs: [],
  });
  assert.deepEqual(await f.active(), ["I play the cello."]);

  // What it was all made from is still there, and so is what only pointed at it.
  const entry = await harness.commit((tx) => tx.entry(Number(golf.message) as EntryId), ctx);
  assert.match(JSON.stringify(entry?.data), /golf on Sundays/);
  assert.ok((await harness.snapshot(Commitments, ctx))?.items.one);
  assert.deepEqual(readdirSync(join(f.home, "hindsight")), []);
  assert.doesNotMatch(f.logs.join("\n"), /golf|tee time|clubs/i);
});

test("the plan for facts alone leaves every entry, and settles the other choice", {
  timeout: 15_000,
}, async (t) => {
  const f = await fixture(t);
  const golf = await f.learn("I play golf on Sundays.");
  await f.entry("feed", "Golf this week", golf.message);
  const before = await f.library();
  const { plan, derived } = await f.plan(golf.fact);
  assert.ok(derived.option);
  assert.equal((await f.confirm(plan)).code, 200);
  assert.deepEqual(await f.active(), []);
  assert.equal((await f.confirm(derived.option.plan)).code, 409);
  assert.deepEqual(await f.library(), before);
});

test("a fact corrected after the plan was made is not forgotten by it", { timeout: 15_000 }, async (t) => {
  const f = await fixture(t);
  const id = await f.add("My sister Ada lives in Lyon.", "request-1");
  const plan = await f.plan(id);
  f.pass(1_000);
  const fix = { id, text: "My sister Ada lives in Porto.", requestId: "request-2" };
  const { stored } = await f.call("/knowledge/correct", fix);
  const refused = await f.confirm(plan.plan);
  assert.equal(refused.code, 409);
  assert.match(refused.error!, /nothing was removed/);
  assert.deepEqual(f.forgotten, []);
  assert.deepEqual(await f.active(), ["My sister Ada lives in Porto."]);

  // The correction kept the old version as history. A plan for the new one says so, and leaves it.
  const next = await f.plan(stored[0]!.id);
  assert.deepEqual(next.reachable, [{ kind: "fact", id, title: "An earlier version, kept as history" }]);
  assert.deepEqual(
    (await f.plan(id)).reachable.map((trace) => trace.id),
    [stored[0]!.id],
  );
});

test("the same words written down twice are shown, and go together", { timeout: 15_000 }, async (t) => {
  const f = await fixture(t);
  const first = await f.add("I prefer trains.", "request-1");
  f.pass(1_000);
  const fix = { id: first, text: "I prefer buses.", requestId: "request-2" };
  assert.equal((await f.call("/knowledge/correct", fix)).code, 200);
  f.pass(1_000);
  const second = await f.add("I prefer trains.", "request-3");
  assert.notEqual(second, first);
  const plan = await f.plan(second);
  assert.deepEqual(
    plan.repeats.map(({ id }) => id),
    [first],
  );
  assert.deepEqual((await f.confirm(plan.plan)).forgotten.toSorted(), [first, second].sort());
  assert.deepEqual(await f.active(), ["I prefer buses."]);
  assert.doesNotMatch(JSON.stringify(f.files()), /trains/);
});

test("an entry changed or added after the plan was made keeps everything in place", {
  timeout: 15_000,
}, async (t) => {
  const f = await fixture(t);
  const golf = await f.learn("I play golf on Sundays.");
  await f.entry("feed", "Golf this week", golf.message);
  const changed = await f.plan(golf.fact);
  await f.entry("feed", "Golf this week", golf.message, { text: "Something new." });
  assert.equal((await f.confirm(changed.derived.option!.plan)).code, 409);
  const added = await f.plan(golf.fact);
  await f.entry("idea", "Book a tee time", golf.message);
  const before = await f.library();
  assert.equal((await f.confirm(added.derived.option!.plan)).code, 409);
  assert.deepEqual(await f.library(), before);
  assert.equal(before.items.length, 2);
  assert.deepEqual(f.forgotten, []);
  assert.deepEqual(await f.active(), ["I play golf on Sundays."]);
});

test("a failure halfway is told as it is, not repeated, and a new plan finishes the rest", {
  timeout: 15_000,
}, async (t) => {
  const f = await fixture(t);
  const golf = await f.learn("I play golf on Sundays.");
  const feed = await f.entry("feed", "Golf this week", golf.message);
  f.trouble.before = new Error("Could not write: I play golf on Sundays.");
  const { derived } = await f.plan(golf.fact);
  const failed = await f.confirm(derived.option!.plan);
  assert.equal(failed.code, 502);
  assert.deepEqual(failed.derivedRemoved, [feed]);
  assert.deepEqual(failed.forgotten, []);
  assert.deepEqual(failed.left, [golf.fact]);
  assert.deepEqual(await f.confirm(derived.option!.plan), failed);
  assert.equal(f.forgotten.length, 1);
  assert.doesNotMatch(`${f.logs.join("\n")}${failed.error}`, /golf/);

  delete f.trouble.before;
  const next = await f.plan(golf.fact);
  assert.deepEqual(next.derived, { checked: true, items: [] });
  assert.equal((await f.confirm(next.plan)).code, 200);
  assert.deepEqual(await f.active(), []);

  // The facts were gone already when this one failed.
  const cello = await f.learn("I play the cello.");
  f.trouble.after = new Error("Could not tidy up");
  const late = await f.confirm((await f.plan(cello.fact)).plan);
  assert.equal(late.code, 502);
  assert.deepEqual(late.forgotten, [cello.fact]);
  assert.deepEqual(late.left, []);
});

test("facts can still be planned when nobody could look for entries", { timeout: 15_000 }, async (t) => {
  const f = await fixture(t, {
    derived: {
      find: async () => {
        throw new Error("I play golf on Sundays.");
      },
      remove: async () => assert.fail("nothing was offered"),
    },
  });
  const golf = await f.add("I play golf on Sundays.", "request-1");
  const plan = await f.plan(golf);
  assert.equal(plan.code, 200);
  assert.deepEqual(plan.derived, { checked: false, items: [] });
  assert.doesNotMatch(f.logs.join("\n"), /golf/);
  assert.equal((await f.confirm(plan.plan)).code, 200);
  assert.deepEqual(await f.active(), []);
});
