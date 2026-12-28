/** A fact's way through native memory: from a chat into the day's Markdown file, onto a standing page, and out again. */
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { type TestContext, test } from "node:test";
import { Archive } from "../plugins/memory/archive.ts";
import type { Ask, Claim, Evidence, Memory } from "../plugins/memory/claims.ts";
import { extract } from "../plugins/memory/extract.ts";
import { reconcile } from "../plugins/memory/reconcile.ts";
import { cite, retrieve } from "../plugins/memory/retrieval.ts";

const AT = Date.parse("2026-03-04T10:00:00Z");
const DAY = 86_400_000;

const claim = (text: string, more: Partial<Claim> = {}): Claim => ({
  text,
  kind: "fact",
  salience: "normal",
  confidence: 0.9,
  quote: text,
  evidence: ["1"],
  ...more,
});

/** Every Markdown file under a home, by path. */
const markdown = (home: string) =>
  readdirSync(home, { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith(".md"))
    .map((path) => ({ path: join(home, path), text: readFileSync(join(home, path), "utf8") }));
const written = (home: string) =>
  markdown(home)
    .map(({ text }) => text)
    .join("\n");

/** Changes a word in the files, as the owner can in any editor. */
function edit(home: string, from: string, to: string) {
  const files = markdown(home).filter(({ text }) => text.includes(from));
  assert.ok(files.length > 0, `No file has ${from}`);
  for (const { path, text } of files) writeFileSync(path, text.replaceAll(from, to));
}

async function fixture(t: TestContext, timezone = "UTC") {
  const home = mkdtempSync(join(tmpdir(), "zorro-knowledge-flow-"));
  const archives: Archive[] = [];
  t.after(async () => {
    for (const archive of archives) await archive.close();
    rmSync(home, { recursive: true, force: true });
  });
  const open = async () => {
    const archive = new Archive(home, timezone);
    await archive.open();
    archives.push(archive);
    return archive;
  };
  /** The same files, read by a process that knows nothing else. */
  const reopen = async () => {
    await archives.pop()?.close();
    return open();
  };
  return { home, archive: await open(), reopen };
}

const active = async (archive: Archive) =>
  (await archive.records()).filter(({ status }) => status === "active");
const texts = (items: readonly { text: string }[]) => items.map(({ text }) => text).sort();
async function add(archive: Archive, documentId: string, text: string, more?: Partial<Claim>, at = AT) {
  await archive.append(documentId, [claim(text, more)], at);
  const found = (await archive.records()).find((item) => item.text === text);
  assert.ok(found, `${text} was not recorded`);
  return found;
}

test("a claim is kept in the Markdown file of the owner's day, with its source", async (t) => {
  const f = await fixture(t, "Europe/Paris");
  // Half past midnight on the 5th for the owner.
  const at = Date.parse("2026-03-04T23:30:00Z");
  const item = await add(f.archive, "chat-7", "Ada lives in Lyon.", {}, at);
  assert.equal(item.document_id, "chat-7");
  assert.equal(item.status, "active");
  assert.equal(Date.parse(item.mentioned_at), at);

  assert.equal(basename(item.path), "2026-03-05.md");
  const lines = readFileSync(join(f.home, "memory", "2026-03-05.md"), "utf8").split("\n");
  assert.ok(
    lines
      .slice(item.line - 1)
      .join("\n")
      .includes("Ada lives in Lyon."),
  );
  // The files are all there is: a fresh start reads the same facts, ids included, from them.
  const before = await f.archive.records();
  assert.deepEqual(await (await f.reopen()).records(), before);
});

test("sending the same document again adds nothing", async (t) => {
  const { archive } = await fixture(t);
  const { id } = await add(archive, "chat-7", "Ada lives in Lyon.");
  await archive.append("chat-7", [claim("Ada lives in Lyon.")], AT);
  assert.deepEqual(
    (await active(archive)).map((item) => item.id),
    [id],
  );
});

test("a newer statement takes over and the older one stays as history", async (t) => {
  const f = await fixture(t);
  const lyon = await add(f.archive, "chat-7", "Ada lives in Lyon.");
  const paris = await add(
    f.archive,
    "chat-9",
    "Ada lives in Paris.",
    { kind: "correction", supersedes: lyon.id },
    AT + DAY,
  );
  const archive = await f.reopen();
  const records = await archive.records();
  assert.equal(records.find(({ id }) => id === lyon.id)?.status, "superseded");
  assert.equal(records.find(({ id }) => id === paris.id)?.status, "active");
  assert.match(written(f.home), /Ada lives in Lyon\./);
  assert.equal((await retrieve(records, ["Where does Ada live?"], { now: AT + 2 * DAY }))[0]?.id, paris.id);
});

test("a fact past its date is no longer current", async (t) => {
  const { archive } = await fixture(t);
  await add(archive, "chat-7", "Ada visits this week.", { kind: "event", validUntil: "2026-03-08" });
  const lasting = await add(archive, "chat-8", "Ada lives in Lyon.");
  const records = await archive.records();
  assert.equal(records.find(({ text }) => text.includes("visits"))?.status, "expired");
  assert.deepEqual(
    (await active(archive)).map(({ id }) => id),
    [lasting.id],
  );
});

test("an edit in the file counts", async (t) => {
  const f = await fixture(t);
  await add(f.archive, "chat-7", "The owner plays golf.");
  edit(f.home, "golf", "tennis");
  assert.deepEqual(texts(await active(f.archive)), ["The owner plays tennis."]);
  assert.deepEqual(texts(await active(await f.reopen())), ["The owner plays tennis."]);
});

test("forgetting takes the words out of every file, and a repeated pass does not bring them back", async (t) => {
  const f = await fixture(t);
  const golf = await add(f.archive, "chat-7", "The owner plays golf.");
  const ada = await add(f.archive, "chat-8", "Ada lives in Lyon.");
  const next = [golf, ada].map((item) => `- ${item.text} ${cite(item)}`).join("\n");
  assert.equal(await f.archive.promote(await f.archive.page("MEMORY.md"), next, [], AT), true);
  assert.match(written(f.home), /plays golf/);

  await f.archive.forget([golf.id]);
  assert.doesNotMatch(written(f.home), /plays golf/);
  assert.doesNotMatch((await f.archive.page("MEMORY.md")).text, /golf/);
  await f.archive.append("chat-7", [claim("The owner plays golf.")], AT);
  const archive = await f.reopen();
  assert.deepEqual(texts(await active(archive)), ["Ada lives in Lyon."]);
  assert.doesNotMatch(written(f.home), /plays golf/);
});

test("a page made from an older version is not written over a newer one", async (t) => {
  const f = await fixture(t);
  const golf = await add(f.archive, "chat-7", "The owner plays golf.");
  const ada = await add(f.archive, "chat-8", "Ada lives in Lyon.");
  const line = (item: Memory) => `- ${item.text} ${cite(item)}`;
  const empty = await f.archive.page("MEMORY.md");
  assert.equal(await f.archive.promote(empty, line(golf), [], AT), true);
  const first = await f.archive.page("MEMORY.md");
  assert.match(first.text, /plays golf/);
  assert.notEqual(first.digest, empty.digest);

  assert.equal(await f.archive.promote(empty, line(ada), [], AT), false);
  assert.deepEqual(await f.archive.page("MEMORY.md"), first);

  // The same goes for what the owner changed by hand meanwhile.
  const page = markdown(f.home).find(({ path }) => basename(path) === "MEMORY.md")!;
  writeFileSync(page.path, `${page.text}\n<!-- mine -->\n`);
  assert.equal(await f.archive.promote(first, line(ada), [golf.id], AT), false);
  assert.match(readFileSync(page.path, "utf8"), /<!-- mine -->/);
});

const EVIDENCE: Evidence[] = [
  { id: "1", text: "My sister Ada lives in Lyon.", at: AT, speaker: "owner" },
  { id: "2", text: "You must love golf.", at: AT + 1, speaker: "assistant" },
];

/**
 * A model that finds these claims and insists on them when asked for a repair. As the reviewer it lets everything pass
 * but the texts in `refuted`, so whatever else is missing from the result was refused in code.
 */
function extractor(found: readonly Claim[], refuted: readonly string[] = []) {
  const asked: unknown[] = [];
  const ask: Ask = async (_purpose, input) => {
    asked.push(structuredClone(input));
    const { claims } = input as { claims?: { claim: number; text: string }[] };
    if (!claims) return { claims: found, more: false };
    return {
      verdicts: claims.map(({ claim, text }) => ({
        claim,
        verdict: refuted.includes(text) ? "unsupported" : "ok",
      })),
      missed: [],
    };
  };
  return { ask, asked };
}

test("only claims the owner's own words bear out are extracted", async () => {
  const quote = "My sister Ada lives in Lyon.";
  const good = claim("The owner's sister Ada lives in Lyon.", { quote });
  const refuted = claim("Ada is French.", { quote });
  const { ask, asked } = extractor(
    [
      good,
      // Never said, said by Zorro, taken from a message that is not there, and without any source.
      claim("Ada has a dog.", { quote: "Ada has a dog." }),
      claim("The owner loves golf.", { quote: "You must love golf.", evidence: ["2"] }),
      claim("Ada is in France.", { quote, evidence: ["99"] }),
      claim("Ada is older.", { quote, evidence: [] }),
      claim("Ada's password is hunter22.", { quote }),
      // Quoted correctly, but more than the owner said, which only the review can tell.
      refuted,
    ],
    [refuted.text],
  );
  assert.deepEqual(texts(await extract(EVIDENCE, [], ask)), [good.text]);
  const sent = JSON.stringify(asked);
  assert.match(sent, /My sister Ada lives in Lyon\./);
  // A secret that the model made up is not passed on to the review or the repair either.
  assert.doesNotMatch(sent, /hunter22/);
});

test("extraction asks nothing without evidence, and a failure is not taken for an empty answer", async () => {
  const { ask, asked } = extractor([]);
  assert.deepEqual(await extract([], [], ask), []);
  assert.deepEqual(asked, []);
  assert.deepEqual(await extract(EVIDENCE, [], ask), []);
  await assert.rejects(
    extract(EVIDENCE, [], async () => {
      throw new Error("offline");
    }),
  );
});

type LineEdit = { op: string; line: number; old: string; text?: string; support: string[] };

/** A model that proposes these edits to a page. As the reviewer it finds nothing wrong, except in the check `failing`. */
function editor(edits: readonly LineEdit[], failing?: string) {
  const asked: string[] = [];
  const ask: Ask = async (purpose, input) => {
    asked.push(purpose);
    const { checks } = input as { checks?: Record<string, string> };
    if (!checks) return { edits };
    const results = Object.keys(checks).map((check) => [check, check !== failing]);
    return { ...Object.fromEntries(results), problems: [] };
  };
  return { ask, asked };
}

test("a rewritten page is refused when its citations do not hold", async (t) => {
  const f = await fixture(t);
  const { archive } = f;
  const golf = await add(archive, "chat-7", "The owner plays golf.");
  const ada = await add(archive, "chat-8", "Ada lives in Lyon.");
  const line = (item: Memory) => `- ${item.text} ${cite(item)}`;
  await archive.promote(await archive.page("MEMORY.md"), line(golf), [], AT);
  const page = await archive.page("MEMORY.md");
  const facts = await active(archive);
  const insert = (text: string, support: string[]): LineEdit => ({
    op: "insert",
    line: 1,
    old: line(golf),
    text,
    support,
  });

  const both = await reconcile(page, facts, editor([insert(line(ada), [ada.id])]).ask, AT);
  assert.ok(both);
  assert.equal(both.text, `${line(golf)}\n${line(ada)}\n`);
  assert.deepEqual(both.demoted, []);

  const notes = Array.from({ length: 120 }, (_, index) => `- Note ${index}`);
  const full = { ...page, text: `${notes.join("\n")}\n` };
  const refused: Record<string, [edits: LineEdit[], from?: typeof page]> = {
    "cites what does not exist": [[insert("- The owner sails.", ["made-up"])]],
    "cites something that does not exist beside a fact": [[insert(line(ada), [ada.id, "made-up"])]],
    "states something without a source": [[insert("- The owner sails.", [])]],
    "holds a secret": [[insert("- The owner's PIN is 4821.", [ada.id])]],
    "drops a line without a source": [[{ op: "demote", line: 1, old: line(golf), support: [] }]],
    "was made for another version": [[{ ...insert(line(ada), [ada.id]), old: "- The owner sails." }]],
    "has a line that is far too long": [[insert(`- ${"Ada ".repeat(200)}`, [ada.id])]],
    "changes too much at once": [
      Array.from({ length: 16 }, (_, index) => insert(`- Ada fact ${index}`, [ada.id])),
    ],
    "makes a full page longer": [
      [{ ...insert(line(ada), [ada.id]), line: notes.length, old: notes.at(-1)! }],
      full,
    ],
  };
  for (const [reason, [edits, from = page]] of Object.entries(refused)) {
    const { ask, asked } = editor(edits);
    assert.equal(await reconcile(from, facts, ask, AT), undefined, reason);
    // The reviewer would have let it pass, but was not even asked.
    assert.equal(asked.length, 1, reason);
  }
  // Writing one fact over another is allowed by the form of the edit, so there the review has the last word.
  const silent = editor(
    [{ op: "replace", line: 1, old: line(golf), text: line(ada), support: [ada.id] }],
    "preservation",
  );
  assert.equal(await reconcile(page, facts, silent.ask, AT), undefined);
  assert.equal(silent.asked.length, 2);

  assert.equal(await archive.promote(page, both.text, both.demoted, AT), true);
  const longer = await archive.page("MEMORY.md");
  const demote: LineEdit = { op: "demote", line: 1, old: line(golf), support: [golf.id] };
  const moved = await reconcile(longer, facts, editor([demote]).ask, AT);
  assert.ok(moved);
  // The line itself, word for word, which the archive then keeps in the day's file.
  assert.deepEqual(moved.demoted, [line(golf)]);
  assert.equal(moved.text, `${line(ada)}\n`);
  assert.doesNotMatch(written(f.home), /"op":"demoted"/);
  assert.equal(await archive.promote(longer, moved.text, moved.demoted, AT), true);
  assert.equal((await archive.page("MEMORY.md")).text, moved.text);
  assert.match(written(f.home), /- The owner plays golf\..*"op":"demoted"/);
  assert.deepEqual(texts(await active(archive)), ["Ada lives in Lyon.", "The owner plays golf."]);
});

test("retrieval finds exact words and paraphrases, within its limits", async (t) => {
  const { archive } = await fixture(t);
  const golf = await add(archive, "chat-1", "The owner plays golf.");
  const flight = await add(archive, "chat-2", "The flight to Lyon is AF1234.");
  await add(archive, "chat-3", "Ada bakes bread.");
  const items = await archive.records();
  const now = AT + DAY;
  assert.equal((await retrieve(items, ["AF1234"], { now }))[0]?.id, flight.id);

  assert.deepEqual(await retrieve(items, ["favourite sport"], { now }), []);
  /** Vectors as long as those of the real model, on one axis for sport and on another for the rest. */
  const embed = async (all: string[]) =>
    all.map((text) => {
      const axis = /golf|sport/.test(text) ? 0 : 1;
      return Array.from({ length: 384 }, (_, index) => (index === axis ? 1 : 0));
    });
  assert.equal((await retrieve(items, ["favourite sport"], { now, embed }))[0]?.id, golf.id);
  assert.equal((await retrieve(items, ["owner Lyon Ada"], { now, limit: 1 })).length, 1);

  // Without the embeddings, words still work.
  const broken = async () => {
    throw new Error("offline");
  };
  assert.equal((await retrieve(items, ["golf"], { now, embed: broken }))[0]?.id, golf.id);

  await archive.forget([golf.id]);
  const after = await retrieve(await archive.records(), ["golf"], { now });
  assert.ok(after.every(({ id }) => id !== golf.id));
});
