/** A large library costs little while nothing in it changes, and what the owner took back leaves the database. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import chat from "../plugins/chat/index.ts";
import { type Item, itemId, type Kind, type Source } from "../plugins/intelligence/evidence.ts";
import intelligence, { Library, standingNotes } from "../plugins/intelligence/index.ts";
import type { Config } from "../src/config.ts";
import type { ChatItem } from "../src/history.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";

type App = Awaited<ReturnType<typeof openZorro>>;

const options = { timeout: 20_000 };

function fixture(t: TestContext, plugins: Record<string, Plugin>, settings: Record<string, unknown>) {
  const home = mkdtempSync(join(tmpdir(), "zorro-intelligence-scale-"));
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  /** What the model was sent, one text per request. */
  const requests: string[] = [];
  faux.setResponses(
    Array.from({ length: 50 }, () => (context: unknown) => {
      requests.push(JSON.stringify(context));
      return fauxAssistantMessage("Noted.");
    }),
  );
  const config: Config = {
    owner: "Owner",
    timezone: "UTC",
    port: 7800,
    model: `${model.provider}/${model.id}`,
    thinking: "off",
    providers: {},
    plugins: { intelligence: settings },
  };
  let app: App;
  t.after(async () => {
    await app?.close();
    rmSync(home, { recursive: true, force: true });
  });
  const f = {
    requests,
    async open() {
      app = await openZorro({ config, home, models, persona: "test", plugins });
      return app;
    },
    async settle() {
      for (let i = 0; app.zorro.harness.wake().active && i < 300; i++) await delay(10);
      assert.equal(app.zorro.harness.wake().active, false);
    },
    async library() {
      const state = await app.zorro.harness.snapshot(Library, app.zorro.ctx);
      assert.ok(state);
      return state;
    },
    async put(items: readonly Item[]) {
      await app.zorro.main.commit(async (tx) => {
        const state = await tx.doc(Library);
        for (const item of items) state.items[item.id] = item;
      }, app.zorro.ctx);
    },
    async progress(lastRunAt: number) {
      await app.zorro.main.commit(async (tx) => {
        (await tx.doc(Library)).progress.study.lastRunAt = lastRunAt;
      }, app.zorro.ctx);
    },
    async call(path: string, body?: object): Promise<unknown> {
      const init = body && {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      };
      const response = await app.fetch(new Request(`http://localhost${path}`, init));
      const text = await response.text();
      assert.equal(response.status, 200, `${path}: ${text}`);
      return JSON.parse(text);
    },
    /** Closes Zorro and returns the rows its database has for the library, oldest first. */
    async stored() {
      await app.close();
      const database = new DatabaseSync(join(home, "zorro.sqlite"));
      try {
        return database
          .prepare(
            `SELECT revision.kind, revision.content FROM document_revisions AS revision
             JOIN documents AS document ON document.id = revision.document_id
             WHERE document.kind = 'zorro.intelligence' ORDER BY revision.seq`,
          )
          .all()
          .map((row) => ({ kind: String(row.kind), content: String(row.content) }));
      } finally {
        database.close();
      }
    },
  };
  return f;
}

function clock(t: TestContext) {
  let now = Date.parse("2027-01-02T12:00Z");
  t.mock.method(Date, "now", () => now);
  return (minutes: number) => {
    now += minutes * 60_000;
  };
}

function entry(kind: Kind, title: string, text: string, at: number, message: string): Item {
  const source: Source = { kind: "chat", id: message, speaker: "owner", quote: "please" };
  return { id: itemId({ kind, title }), kind, title, text, at, source, sources: [source] };
}

const feed = (count: number) =>
  Array.from({ length: count }, (_, i) =>
    entry("feed", `Digest ${i}`, `Digest text ${i}. `.repeat(20), 10_000 + i, String(800_000 + i)),
  );

test("an empty review stores its progress alone, and a restart has everything", options, async (t) => {
  const tick = clock(t);
  const f = fixture(t, { intelligence }, { studyMinutes: 1 });
  let app = await f.open();
  await f.settle();
  await f.put(feed(400));
  for (let i = 0; i < 5; i++) {
    tick(1);
    app.zorro.harness.resume();
    await f.settle();
  }
  const before = await f.library();
  assert.equal(before.progress.study.lastRunAt, Date.now());
  assert.equal(Object.keys(before.items).length, 400);

  const [base, ...changes] = await f.stored();
  assert.equal(base?.kind, "base");
  assert.ok(base.content.length > 100_000);
  assert.equal(changes.length, 5);
  for (const { kind, content } of changes) {
    assert.equal(kind, "delta");
    assert.ok(content.length < 1_000, content);
    assert.doesNotMatch(content, /Digest/);
    const paths = (JSON.parse(content) as [string, string[]][]).map(([, path]) => path.slice(0, 2));
    assert.ok(paths.length);
    for (const path of paths) assert.deepEqual(path, ["progress", "study"]);
  }

  app = await f.open();
  await f.settle();
  // Also the task ids, so no lane runs twice.
  assert.deepEqual(await f.library(), before);
});

test("the stored progress changes are bounded", options, async (t) => {
  clock(t);
  const f = fixture(t, { intelligence }, {});
  await f.open();
  await f.settle();
  await f.put(feed(3));
  for (let i = 1; i <= 70; i++) await f.progress(i);
  // After 64 changes the next one writes the library whole, and five follow it.
  assert.deepEqual(
    (await f.stored()).map(({ kind }) => kind),
    ["base", ...Array<string>(5).fill("delta")],
  );
  await f.open();
  const { items, progress } = await f.library();
  assert.equal(progress.study.lastRunAt, 70);
  assert.equal(Object.keys(items).length, 3);
});

test("a removed entry and its earlier versions leave the database at once", options, async (t) => {
  clock(t);
  const f = fixture(t, { intelligence }, {});
  await f.open();
  await f.settle();
  const amber = entry("reflection", "Answer length", "Keep to amber lines.", 2, "900001");
  amber.previous = [{ text: "Keep to crimson lines.", at: 1, sources: amber.sources }];
  const cobalt = entry("skill", "Checking numbers", "Add up the cobalt column.", 2, "900002");
  await f.put([amber, cobalt]);
  await f.progress(1);
  await f.progress(2);
  assert.deepEqual(await f.call("/intelligence/remove", { id: amber.id }), { removed: [amber.id] });
  await f.progress(3);

  const rows = await f.stored();
  assert.deepEqual(
    rows.map(({ kind }) => kind),
    ["base", "delta"],
  );
  const text = rows.map(({ content }) => content).join("\n");
  assert.doesNotMatch(text, /amber|crimson|Answer length/);
  assert.match(text, /cobalt/);

  await f.open();
  const { items, forgottenItems, excludedSources, progress } = await f.library();
  assert.deepEqual(items, { [cobalt.id]: cobalt });
  assert.deepEqual(forgottenItems, { [amber.id]: true });
  assert.deepEqual(excludedSources, { "chat:900001": true });
  assert.equal(progress.study.lastRunAt, 3);
});

test("the notes are picked again only when an entry changes", options, async (t) => {
  clock(t);
  const f = fixture(t, { intelligence }, {});
  await f.open();
  await f.settle();
  const older = entry("reflection", "Older", "One.", 1, "900001");
  const newer = entry("skill", "Newer", "Two.", 2, "900002");
  await f.put([older, ...feed(50), newer]);
  const first = await f.library();
  const picked = standingNotes(first.items);
  assert.deepEqual(picked, [newer, older]);

  await f.progress(5);
  const second = await f.library();
  assert.equal(second.progress.study.lastRunAt, 5);
  assert.ok(standingNotes(second.items) === picked, "progress does not cause another pass");

  const newest = entry("reflection", "Newest", "Three.", 3, "900003");
  await f.put([newest]);
  assert.deepEqual(standingNotes((await f.library()).items), [newest, newer, older]);
  assert.deepEqual(picked, [newer, older]);
});

test("a prompt has the newest notes that still stand, however large the library is", options, async (t) => {
  // Half a day away, so that no review asks the model meanwhile.
  const f = fixture(t, { chat, intelligence }, { nightHour: (new Date().getUTCHours() + 12) % 24 });
  let app = await f.open();
  const say = async (text: string) => {
    await f.call("/send", { thread: "main", text });
    await app.zorro.main.waitForIdle(app.zorro.ctx);
    const { messages } = (await f.call("/history?thread=main")) as { messages: ChatItem[] };
    return messages.findLast((message) => message.role === "owner" && message.text === text)!.id;
  };
  /** The numbers of the notes in the request this message leads to. */
  const shown = async (text: string) => {
    await say(text);
    const block = /<intelligence>(.*?)<\/intelligence>/.exec(f.requests.at(-1)!)?.[1] ?? "";
    assert.doesNotMatch(block, /Digest/);
    return Array.from(block.matchAll(/Note (\d+)/g), ([, number]) => Number(number));
  };
  const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
  const change = (id: string, action: "hide" | "show") =>
    f.call("/messages/context", { thread: "main", id, action, turn: false });

  const message = await say("Shorter answers, please.");
  const notes = range(0, 19).map((i) =>
    entry(
      i % 2 ? "skill" : "reflection",
      `Note ${i}`,
      `Wording ${i}.`,
      1_000 - i,
      i < 2 ? message : String(900_000 + i),
    ),
  );
  // Newer than all the others, but its goal is gone.
  const stale = entry("reflection", "Note 99", "Wording 99.", 2_000, "900099");
  stale.sources = [{ kind: "goal", id: "gone", speaker: "goal", quote: "please" }];
  stale.goalVersion = "old";
  await f.put([...feed(300), ...notes, stale]);

  assert.deepEqual(await shown("What do you know?"), range(0, 15));
  await change(message, "hide");
  // Older notes take the place of the hidden ones.
  assert.deepEqual(await shown("And with that hidden?"), range(2, 17));
  await app.close();
  app = await f.open();
  assert.deepEqual(await shown("And after a restart?"), range(2, 17));
  await change(message, "show");
  assert.deepEqual(await shown("And shown again?"), range(0, 15));

  await f.call("/intelligence/remove", { id: notes[5]!.id });
  assert.deepEqual(await shown("And with one removed?"), [...range(0, 4), ...range(6, 16)]);
  await f.put([entry("skill", "Note 50", "Wording 50.", 3_000, "900050")]);
  assert.deepEqual(await shown("And with a new one?"), [50, ...range(0, 4), ...range(6, 15)]);
});
