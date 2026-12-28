import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { contentText, createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { defineTask } from "@earendil-works/pi-durable";
import { Goals } from "../plugins/goals/index.ts";
import type { Item } from "../plugins/intelligence/evidence.ts";
import intelligence, { createIntelligence, Library } from "../plugins/intelligence/index.ts";
import skills from "../plugins/skills/index.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";

function fixture(
  t: TestContext,
  initial = "2027-01-02T12:00Z",
  minutes = 1,
  settings: Record<string, unknown> = {},
  plugin: Plugin = intelligence,
  extra: Record<string, Plugin> = {},
) {
  let now = Date.parse(initial);
  t.mock.method(Date, "now", () => now);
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
    plugins: { intelligence: { studyMinutes: minutes, ...settings } },
  };
  const home = mkdtempSync(join(tmpdir(), "zorro-intelligence-"));
  const options = { config, home, models, persona: "test", plugins: { intelligence: plugin, ...extra } };
  let app: Awaited<ReturnType<typeof openZorro>>;
  async function settle() {
    for (let i = 0; app.zorro.harness.wake().active && i < 150; i++) await setTimeout(10);
    assert.equal(app.zorro.harness.wake().active, false);
  }
  t.after(async () => {
    await app?.close();
    rmSync(home, { recursive: true, force: true });
  });
  return {
    faux,
    async open() {
      app = await openZorro(options);
      return app;
    },
    async close() {
      await app.close();
    },
    settle,
    tick(minutes = 1) {
      now += minutes * 60_000;
      app.zorro.harness.resume();
    },
    async owner(text: string) {
      const { main, ctx, message } = app.zorro;
      const draft = message(text, "owner");
      const entry = draft.entry!;
      await main.submit(
        {
          type: "write",
          entry: { ...entry, model: [{ role: "user", content: text, timestamp: now }] },
        },
        ctx,
      );
    },
    async items() {
      const response = await app.fetch(new Request("http://localhost/intelligence"));
      const data = (await response.json()) as { items: Item[] };
      return data.items;
    },
    async remove(id: string, status = 200) {
      const response = await app.fetch(
        new Request("http://localhost/intelligence/remove", {
          method: "POST",
          body: JSON.stringify({ id }),
        }),
      );
      assert.equal(response.status, status);
      return (await response.json()) as { removed: string[] };
    },
  };
}

test("facts are never collected here, and records of the retired lane stay dormant", {
  timeout: 5000,
}, async (t) => {
  // Only the intelligence plugin runs, as when long-term memory is switched off.
  const f = fixture(t);
  const app = await f.open();
  await f.settle();
  const { main, ctx, services } = app.zorro;
  const text = "Ada lives in Lyon.";
  const source = { kind: "chat", id: "1", speaker: "owner", quote: text };
  const old = (kind: string, id: string) =>
    ({ kind, id, title: "Ada", text, at: 1, source, sources: [source] }) as unknown as Item;
  const [memoryId, personId] = ["a".repeat(24), "b".repeat(24)] as const;
  const items = { [memoryId]: old("memory", memoryId), [personId]: old("person", personId) };
  const legacy = defineTask<string, { phase: "probe" }, null>({
    name: "zorro.intelligence.workflow",
    version: 1,
    initial: () => ({ phase: "probe" }),
    phases: { probe: async () => {} },
    abort: async () => {},
  });
  const task = await main.commit(async (tx) => {
    const state = await tx.doc(Library);
    state.items = items;
    const id = await tx.createTask(legacy, "memory", {
      ownership: { kind: "conversation" },
      background: true,
    });
    state.progress.memory = { task: id, lastRunAt: 1 };
    return id;
  }, ctx);
  await f.settle();
  assert.equal((await main.commit((tx) => tx.task(task), ctx))?.state.status, "terminal");

  await f.owner("My brother Max lives in Oslo.");
  f.tick(60);
  await f.settle();
  assert.equal(f.faux.state.callCount, 0);
  assert.deepEqual(await f.items(), []);
  assert.equal(await services.intelligenceContext?.(), "[]");
  await f.remove(memoryId, 404);

  await f.close();
  const reopened = await f.open();
  await f.settle();
  const kept = await reopened.zorro.harness.snapshot(Library, ctx);
  assert.deepEqual(kept?.items, items);
  assert.deepEqual(kept?.progress.memory, { task, lastRunAt: 1 });
});

test("reviews use owner quotes and resume independent verification; forgetting prevents replay", {
  timeout: 8000,
}, async (t) => {
  const f = fixture(t, "2027-01-02T02:59Z", 120);
  await f.open();
  await f.settle();
  assert.equal(f.faux.state.callCount, 0);
  const sentence = "Your summaries are too long, so keep them to three lines.";
  await f.owner(sentence);
  await f.owner("My password is TopSecret123!");
  let started!: () => void;
  const verifying = new Promise<void>((resolve) => {
    started = resolve;
  });
  f.faux.setResponses([
    (context) => {
      const data = JSON.parse(contentText(context.messages.at(-1)!.content)) as {
        evidence: { ref: string; text: string }[];
      };
      assert.deepEqual(
        data.evidence.map((entry) => entry.text),
        [sentence],
      );
      const ref = data.evidence[0]!.ref;
      return fauxAssistantMessage(
        JSON.stringify([
          {
            kind: "reflection",
            title: "Summary length",
            text: sentence,
            sources: [{ ref, quote: sentence }],
          },
          {
            kind: "idea",
            title: "Shorter summaries",
            text: "Idea: end each report with a three-line summary.",
            sources: [{ ref, quote: "three lines" }],
          },
          {
            kind: "memory",
            title: "Summary preference",
            text: "The owner prefers short summaries.",
            sources: [{ ref, quote: sentence }],
          },
          {
            kind: "reflection",
            title: "Fabricated quote",
            text: "The owner likes oranges.",
            sources: [{ ref, quote: "I like oranges" }],
          },
        ]),
      );
    },
    async (context, options) => {
      const data = JSON.parse(contentText(context.messages.at(-1)!.content)) as { candidates: unknown[] };
      assert.equal(data.candidates.length, 2);
      started();
      const signal = options?.signal;
      if (signal && !signal.aborted)
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
      return fauxAssistantMessage("[0,1]");
    },
  ]);
  f.tick();
  await verifying;
  assert.deepEqual(await f.items(), []);
  await f.close();

  f.faux.setResponses([
    (context) => {
      const data = JSON.parse(contentText(context.messages.at(-1)!.content)) as { candidates: unknown[] };
      assert.equal(data.candidates.length, 2);
      return fauxAssistantMessage("[0,1]");
    },
  ]);
  await f.open();
  await f.settle();
  const items = await f.items();
  assert.equal(items.length, 2);
  const reflection = items.find((item) => item.kind === "reflection");
  assert.equal(reflection?.source.quote, sentence);
  assert.equal(reflection?.source.speaker, "owner");
  assert.ok(reflection);
  assert.equal((await f.remove(reflection.id)).removed.length, 2);
  assert.deepEqual(await f.items(), []);

  await f.owner(sentence);
  f.faux.setResponses([
    (context) => {
      const { evidence } = JSON.parse(contentText(context.messages.at(-1)!.content)) as {
        evidence: { ref: string; text: string }[];
      };
      assert.equal(evidence.length, 1);
      return fauxAssistantMessage(
        JSON.stringify([
          {
            kind: "reflection",
            title: "Summary length",
            text: sentence,
            sources: [{ ref: evidence[0]!.ref, quote: sentence }],
          },
        ]),
      );
    },
  ]);
  f.tick(24 * 60);
  await f.settle();
  assert.deepEqual(await f.items(), []);
  assert.equal(f.faux.getPendingResponseCount(), 0);
});

test("goal study uses active goal evidence and refreshes stale briefings", { timeout: 5000 }, async (t) => {
  const f = fixture(t);
  const app = await f.open();
  await f.settle();
  const setGoal = async (next: string, status: "active" | "done" = "active") => {
    await app.zorro.main.commit(async (tx) => {
      const { goals } = await tx.doc(Goals);
      goals["Learn Spanish"] = { title: "Learn Spanish", status, next, notes: [] };
    }, app.zorro.ctx);
  };
  const plan = (step: string) => {
    f.faux.setResponses([
      (context) => {
        const { evidence } = JSON.parse(contentText(context.messages.at(-1)!.content)) as {
          evidence: { ref: string; text: string }[];
        };
        assert.match(evidence[0]!.text, new RegExp(step));
        return fauxAssistantMessage(
          JSON.stringify([
            {
              kind: "briefing",
              title: "Learn Spanish",
              text: `Suggestion: ${step}`,
              sources: [{ ref: evidence[0]!.ref, quote: step }],
            },
          ]),
        );
      },
      fauxAssistantMessage("[0]"),
    ]);
  };
  await setGoal("Find a tutor");
  plan("Find a tutor");
  f.tick();
  await f.settle();
  const initial = (await f.items())[0];
  assert.equal(initial?.source.quote, "Find a tutor");
  await setGoal("Book a first lesson");
  assert.deepEqual(await f.items(), []);
  plan("Book a first lesson");
  f.tick();
  await f.settle();
  const updated = (await f.items())[0];
  assert.equal(updated?.source.quote, "Book a first lesson");
  assert.equal(updated?.id, initial?.id);
  assert.equal(updated?.previous?.[0]?.text, "Suggestion: Find a tutor");
  await setGoal("Book a first lesson", "done");
  f.tick();
  await f.settle();
  assert.deepEqual(await f.items(), []);
  assert.equal(f.faux.state.callCount, 4);
});

test("a briefing whose words still fit the changed goal is not new, so a dismissal holds", {
  timeout: 5000,
}, async (t) => {
  const f = fixture(t);
  const app = await f.open();
  await f.settle();
  const study = async (next: string) => {
    await app.zorro.main.commit(async (tx) => {
      const { goals } = await tx.doc(Goals);
      goals["Learn Spanish"] = { title: "Learn Spanish", status: "active", next, notes: [] };
    }, app.zorro.ctx);
    f.faux.setResponses([
      (context) => {
        const { evidence } = JSON.parse(contentText(context.messages.at(-1)!.content)) as {
          evidence: { ref: string }[];
        };
        const sources = [{ ref: evidence[0]!.ref, quote: "Learn Spanish" }];
        const text = "Suggestion: practise every day.";
        return fauxAssistantMessage(
          JSON.stringify([{ kind: "briefing", title: "Learn Spanish", text, sources }]),
        );
      },
      fauxAssistantMessage("[0]"),
    ]);
    f.tick();
    await f.settle();
    assert.equal(f.faux.getPendingResponseCount(), 0);
  };
  const dismiss = async (id: string, dismissed: boolean) => {
    const response = await app.fetch(
      new Request("http://localhost/intelligence/dismiss", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id, dismissed }),
      }),
    );
    assert.equal(response.status, 200);
  };
  await study("Find a tutor");
  const [first] = await f.items();
  assert.ok(first);
  await dismiss(first.id, true);
  await study("Book a first lesson");
  assert.deepEqual(await f.items(), []);
  await dismiss(first.id, false);
  const [kept] = await f.items();
  assert.deepEqual([kept?.id, kept?.at, kept?.previous], [first.id, first.at, undefined]);
  assert.notEqual(kept?.goalVersion, first.goalVersion);
});

test("nightly review verifies reflections, skills, feeds, and ideas against source material", {
  timeout: 5000,
}, async (t) => {
  const f = fixture(t, "2027-01-02T02:59Z", 120, {}, intelligence, { skills });
  const app = await f.open();
  await f.settle();
  const first = "The weekly review worked when we started by sorting open tickets.";
  const second = "Writing a three-item summary after sorting tickets worked again today.";
  await f.owner(first);
  await f.owner(second);
  f.faux.setResponses([
    (context) => {
      const { evidence } = JSON.parse(contentText(context.messages.at(-1)!.content)) as {
        evidence: { ref: string; text: string }[];
      };
      const [a, b] = evidence;
      assert.ok(a && b);
      const sources = [
        { ref: a.ref, quote: "sorting open tickets" },
        { ref: b.ref, quote: "worked again today" },
      ];
      return fauxAssistantMessage(
        JSON.stringify([
          {
            kind: "reflection",
            title: "Weekly review format",
            text: "Keep the established short weekly review format.",
            sources,
          },
          {
            kind: "skill",
            title: "Run a weekly ticket review",
            text: "Sort the open tickets, then write a three-item summary.",
            sources,
          },
          {
            kind: "feed",
            title: "Weekly review update",
            text: "The ticket sorting and recap worked again today.",
            sources,
          },
          {
            kind: "idea",
            title: "Automate the recap",
            text: "Idea: draft three bullets after the next ticket review.",
            sources,
          },
          {
            kind: "skill",
            title: "Unsupported workflow",
            text: "Use an untested unrelated process.",
            sources: sources.slice(0, 1),
          },
        ]),
      );
    },
    (context) => {
      const { candidates } = JSON.parse(contentText(context.messages.at(-1)!.content)) as {
        candidates: unknown[];
      };
      assert.equal(candidates.length, 4);
      return fauxAssistantMessage("[0,1,2,3]");
    },
  ]);
  f.tick();
  await f.settle();
  assert.deepEqual((await f.items()).map((item) => item.kind).sort(), [
    "feed",
    "idea",
    "reflection",
    "skill",
  ]);
  const summary = await app.zorro.services.intelligenceContext?.();
  assert.match(summary ?? "", /Weekly review format/);
  assert.doesNotMatch(summary ?? "", /Automate the recap/);
  const state = async () => await (await app.fetch(new Request("http://localhost/skills/state"))).json();
  const proposed = await state();
  assert.equal(proposed.proposals.length, 1);
  assert.equal(proposed.skills.length, 0);
  const proposal = proposed.proposals[0];
  assert.equal(proposal.title, "Run a weekly ticket review");
  const decision = { action: "approve", token: proposal.token, expected: proposal.expected };
  const approve = () =>
    app.fetch(
      new Request("http://localhost/skills/update", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(decision),
      }),
    );
  assert.equal((await approve()).status, 200);
  assert.equal(
    (await state()).skills[0].current.body,
    "Sort the open tickets, then write a three-item summary.",
  );
  assert.equal((await state()).proposals.length, 0);
  assert.equal((await approve()).status, 409);
  const original = (await f.items()).find((item) => item.kind === "skill")!;
  await f.remove(original.id);
  assert.deepEqual(await state(), { skills: [], proposals: [] });
});

test("opt-in public goal references publish grounded citations and skip unchanged results", {
  timeout: 5000,
}, async (t) => {
  let text = "Beginner classes are offered on Tuesdays.";
  const url = "https://courses.example.org/spanish";
  const goals = { "Learn Spanish": [url] };
  const reads: string[] = [];
  const f = fixture(
    t,
    undefined,
    1,
    { goalReferences: goals },
    createIntelligence(async (reference) => {
      reads.push(reference.href);
      return text;
    }),
  );
  const app = await f.open();
  await f.settle();
  assert.deepEqual(reads, []);
  await app.zorro.main.commit(async (tx) => {
    (await tx.doc(Goals)).goals["Learn Spanish"] = { title: "Learn Spanish", status: "active", notes: [] };
  }, app.zorro.ctx);
  const plan = () =>
    f.faux.setResponses([
      (context) => {
        const { evidence } = JSON.parse(contentText(context.messages.at(-1)!.content)) as {
          evidence: { ref: string; text: string }[];
        };
        const [goal, page] = evidence;
        assert.ok(goal && page);
        assert.equal(page.text, text);
        return fauxAssistantMessage(
          JSON.stringify([
            {
              kind: "briefing",
              title: "Learn Spanish",
              text,
              sources: [
                { ref: goal.ref, quote: "Learn Spanish" },
                { ref: page.ref, quote: text },
              ],
            },
          ]),
        );
      },
      fauxAssistantMessage("[0]"),
    ]);
  plan();
  f.tick();
  await f.settle();
  let item = (await f.items())[0];
  assert.equal(item?.sources[1]?.url, url);
  assert.equal(item?.sources[1]?.quote, text);
  assert.equal(item?.sources[1]?.at, Date.now());
  assert.equal(f.faux.state.callCount, 2);
  f.tick();
  await f.settle();
  assert.equal(f.faux.state.callCount, 2);
  text = "Beginner classes have moved to Thursdays.";
  plan();
  f.tick();
  await f.settle();
  item = (await f.items())[0];
  assert.equal(item?.sources[1]?.quote, text);
  assert.equal(f.faux.state.callCount, 4);
  assert.deepEqual(reads, [url, url, url]);
});

test("study rejects unsafe configured references before fetching", async (t) => {
  const f = fixture(
    t,
    undefined,
    1,
    { goalReferences: { "Learn Spanish": ["https://127.0.0.1/"] } },
    createIntelligence(async () => {
      assert.fail("An unsafe URL was read.");
    }),
  );
  await assert.rejects(f.open(), /public HTTPS hostname/);
});
