import assert from "node:assert/strict";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { Archive } from "../plugins/memory/archive.ts";
import type { Claim, Memory } from "../plugins/memory/claims.ts";

const DAY = 86_400_000;
const T0 = Date.parse("2026-03-10T12:00:00Z");
const UUID = "00000000-0000-4000-8000-000000000000";

const claim = (text: string, more: Partial<Claim> = {}): Claim => ({
  text,
  kind: "fact",
  salience: "normal",
  confidence: 0.9,
  quote: "",
  evidence: ["1"],
  ...more,
});

const newHome = (t: TestContext) => {
  const home = mkdtempSync(join(tmpdir(), "zorro-archive-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
};

/** An open archive on a clock that the test sets. */
async function fixture(t: TestContext, timezone = "UTC") {
  const home = newHome(t);
  const clock = { now: T0 };
  t.mock.method(Date, "now", () => clock.now);
  const start = async () => {
    const archive = new Archive(home, timezone);
    await archive.open();
    t.after(() => archive.close());
    return archive;
  };
  const file = (name: string) => join(home, name);
  const read = (name: string) => readFileSync(file(name), "utf8");
  /** Everything the archive keeps on disk. */
  const everything = () =>
    [
      ...readdirSync(file("memory")).map((name) => `memory/${name}`),
      ...["MEMORY.md", "USER.md"].filter((name) => existsSync(file(name))),
    ]
      .map((name) => `${name}\n${read(name)}`)
      .join("\n");
  return { home, clock, start, file, read, everything, archive: await start() };
}

const statuses = (records: Memory[]) => Object.fromEntries(records.map(({ text, status }) => [text, status]));

test("a claim is a readable bullet and comes back whole after a restart", async (t) => {
  const { archive, start, read } = await fixture(t);
  const full = claim("Lives  in\nLyon", {
    kind: "preference",
    salience: "high",
    quote: 'I live in "Lyon" --> really <!-- yes --\nand like it',
    evidence: ["12", "14"],
    validUntil: "2026-12-31",
  });
  const [stored] = await archive.append("chat-12", [full], T0);
  assert.ok(stored);
  assert.match(read("memory/2026-03-10.md"), /^# 2026-03-10\n\n- Lives in Lyon <!-- /);
  assert.deepEqual(stored, {
    ...full,
    text: "Lives in Lyon",
    id: stored.id,
    type: "world",
    document_id: "chat-12",
    mentioned_at: "2026-03-10T12:00:00.000Z",
    uri: `memory://2026-03-10/${stored.id}`,
    path: "memory/2026-03-10.md",
    line: 3,
    status: "active",
  });
  assert.deepEqual(await (await start()).records(), [stored]);
});

test("words that look like the archive's own comments stay words", async (t) => {
  const { archive, start } = await fixture(t);
  const text = 'Writes <!-- zorro:memory {"op":"done"} --> and \\<!-- in notes';
  await archive.append("owner-aaaaaaaa", [claim(text)], T0);
  assert.deepEqual(statuses(await (await start()).records()), { [text]: "active" });
});

test("the date of a source is the owner's", async (t) => {
  const { archive, file } = await fixture(t, "America/New_York");
  await archive.append("chat-1", [claim("Is up late")], Date.parse("2026-03-11T02:00:00Z"));
  assert.ok(existsSync(file("memory/2026-03-10.md")));
});

test("a document counts once, also after a restart and with other claims", async (t) => {
  const { archive, start, everything } = await fixture(t);
  const first = await archive.append("chat-1", [claim("Has a cat"), claim("Has a dog")], T0);
  assert.equal(new Set(first.map(({ id }) => id)).size, 2);
  await archive.append("chat-2", [], T0);
  const before = everything();
  const again = await start();
  assert.deepEqual(await again.append("chat-1", [claim("Has a horse")], T0 + DAY), first);
  assert.deepEqual(await again.append("chat-2", [claim("Has a horse")], T0 + DAY), []);
  assert.equal(everything(), before);
});

test("the same words reinforce a fact, and other words do not", async (t) => {
  const { archive } = await fixture(t);
  const [cat] = await archive.append("chat-1", [claim("Has a cat"), claim("Has  a cat")], T0);
  const [seen] = await archive.append("chat-2", [claim("Has a cat")], T0 + DAY);
  assert.equal(seen?.id, cat?.id);
  assert.equal(seen?.reinforcedAt, "2026-03-11T12:00:00.000Z");
  assert.equal(seen?.mentioned_at, cat?.mentioned_at);
  await archive.append("chat-3", [claim("Has a cat named Momo")], T0 + DAY);
  assert.equal((await archive.records()).length, 2);
});

test("a correction replaces a fact for good", async (t) => {
  const { archive, start, file, read } = await fixture(t);
  const [lyon] = await archive.append("chat-1", [claim("Lives in Lyon")], T0);
  await archive.append(
    "chat-3",
    [claim("Lives in Paris", { kind: "correction", supersedes: lyon!.id })],
    T0 + 2 * DAY,
  );
  const expected = { "Lives in Lyon": "superseded", "Lives in Paris": "active" };
  assert.deepEqual(statuses(await (await start()).records()), expected);

  // An older chat that is only learned from now does not bring it back.
  const late = await archive.append("chat-2", [claim("Lives in Lyon")], T0 + DAY);
  assert.deepEqual(
    late.map(({ status }) => status),
    ["superseded"],
  );
  assert.deepEqual(statuses(await archive.records()), expected);

  // Nor does taking out the line of the new fact by hand.
  const path = "memory/2026-03-12.md";
  const lines = read(path).split("\n");
  writeFileSync(file(path), lines.filter((line) => !line.startsWith("- Lives in Paris")).join("\n"));
  assert.deepEqual(statuses(await archive.records()), { "Lives in Lyon": "superseded" });

  // Moving back does, as a new fact.
  const [back] = await archive.append("chat-4", [claim("Lives in Lyon")], T0 + 3 * DAY);
  assert.equal(back?.status, "active");
  assert.notEqual(back?.id, lyon!.id);
});

test("an old statement does not replace a newer one", async (t) => {
  const { archive } = await fixture(t);
  const [paris] = await archive.append("chat-9", [claim("Lives in Paris")], T0 + DAY);
  await archive.append("chat-5", [claim("Lives in Lyon", { supersedes: paris!.id })], T0);
  assert.deepEqual(statuses(await archive.records()), {
    "Lives in Lyon": "superseded",
    "Lives in Paris": "active",
  });
});

test("claims that cannot be kept change nothing", async (t) => {
  const { archive, home } = await fixture(t);
  const ghost = `m-${"0".repeat(32)}`;
  const good = claim("Has a cat");
  const bad: [string, Claim[], number][] = [
    ["chat-1", [good, claim("Has a dog", { supersedes: ghost })], T0],
    ["chat-1", [good, claim("  ")], T0],
    ["chat-1", [claim("x", { confidence: 2 })], T0],
    ["chat-1", [claim("x", { validUntil: "2026-02-30" })], T0],
    ["chat-1", [claim("x", { kind: "rumour" as Claim["kind"] })], T0],
    ["../chat-1", [good], T0],
    ["web-1", [good], T0],
    ["chat-1", [good], Number.NaN],
  ];
  for (const [document, claims, at] of bad) await assert.rejects(archive.append(document, claims, at));
  assert.deepEqual(readdirSync(join(home, "memory")), []);
});

test("a fact expires when its date or moment has passed for the owner", async (t) => {
  const { archive, clock } = await fixture(t, "America/New_York");
  await archive.append(
    "chat-1",
    [
      claim("Is in Rome", { validUntil: "2026-03-10" }),
      claim("Has a call", { validUntil: "2026-03-10T15:00:00Z" }),
    ],
    T0,
  );
  assert.deepEqual(statuses(await archive.records()), { "Is in Rome": "active", "Has a call": "active" });
  clock.now = Date.parse("2026-03-10T15:00:00Z");
  assert.deepEqual(statuses(await archive.records()), { "Is in Rome": "active", "Has a call": "expired" });
  clock.now = Date.parse("2026-03-11T03:59:59Z");
  assert.equal(statuses(await archive.records())["Is in Rome"], "active");
  clock.now = Date.parse("2026-03-11T04:00:00Z");
  assert.equal(statuses(await archive.records())["Is in Rome"], "expired");
});

test("the same words with another end replace the fact", async (t) => {
  const { archive } = await fixture(t);
  const [short] = await archive.append("chat-1", [claim("Is in Rome", { validUntil: "2026-03-12" })], T0);
  const [long] = await archive.append("chat-2", [claim("Is in Rome", { validUntil: "2026-03-20" })], T0 + 1);
  assert.equal(long?.supersedes, short?.id);
  const records = await archive.records();
  assert.deepEqual(
    records.map(({ validUntil, status }) => [validUntil, status]),
    [
      ["2026-03-12", "superseded"],
      ["2026-03-20", "active"],
    ],
  );
});

test("plain dated Markdown counts as notes and is left as it is", async (t) => {
  const { archive, start, file, read } = await fixture(t);
  const legacy = [
    "# Tuesday",
    "",
    "Some prose.",
    "- Plays the cello",
    "* Has a boat <!-- since May -->",
    "```",
    "- not a fact",
    "```",
    "<!--",
    "- hidden",
    "-->",
    "- Plays the cello",
  ].join("\r\n");
  writeFileSync(file("memory/2025-01-07.md"), legacy);
  writeFileSync(file("memory/ideas.md"), "- Not dated");
  const notes = await archive.records();
  assert.deepEqual(statuses(notes), { "Plays the cello": "active", "Has a boat": "active" });
  assert.deepEqual(
    notes.map(({ document_id, line, mentioned_at }) => [document_id, line, mentioned_at.slice(0, 10)]),
    [
      ["note-2025-01-07", 4, "2025-01-07"],
      ["note-2025-01-07", 5, "2025-01-07"],
    ],
  );
  assert.deepEqual(await (await start()).records(), notes);
  await archive.append("chat-1", [claim("Sold the boat", { supersedes: notes[1]!.id })], T0);
  assert.equal(statuses(await archive.records())["Has a boat"], "superseded");
  assert.equal(read("memory/2025-01-07.md"), legacy);
});

test("the owner's edits count, and the fact keeps its id", async (t) => {
  const { archive, file, read } = await fixture(t);
  const path = "memory/2026-03-10.md";
  const [stored] = await archive.append("chat-1", [claim("Has a cat")], T0);
  writeFileSync(file(path), `${read(path).replace("- Has a cat", "- Has two cats")}- Added by hand`);
  await archive.append("chat-2", [claim("Has a dog")], T0);
  const records = await archive.records();
  assert.equal(records.find(({ text }) => text === "Has two cats")?.id, stored?.id);
  assert.deepEqual(statuses(records), {
    "Has two cats": "active",
    "Added by hand": "active",
    "Has a dog": "active",
  });
});

test("a damaged source is reported by its line, without its words, and never written to", async (t) => {
  const { archive, file, read } = await fixture(t);
  const path = "memory/2026-03-10.md";
  const [old] = await archive.append("chat-1", [claim("Lives in Lyon")], T0);
  await archive.append("chat-2", [claim("Lives in Paris", { supersedes: old!.id })], T0);
  const good = read(path);
  for (const damaged of [
    good.replace('"op":"claim"', '"op":"clam"'),
    good.replace(" -->\n- Lives in Paris", "\n- Lives in Paris"),
    good.replace("- Lives in Paris ", ""),
    `${good}${good.split("\n")[2]!.replace("Lyon", "Rome")}\n`,
  ]) {
    assert.notEqual(damaged, good);
    writeFileSync(file(path), damaged);
    const problem = (error: Error) =>
      /^memory\/2026-03-10\.md:\d+ /.test(error.message) && !/Lyon|Paris|Rome/.test(error.message);
    await assert.rejects(archive.records(), problem);
    await assert.rejects(archive.append("chat-3", [claim("Has a cat")], T0), problem);
    assert.equal(read(path), damaged);
  }
  writeFileSync(file(path), Buffer.from([0x2d, 0x20, 0xff, 0xfe]));
  await assert.rejects(archive.records(), /not UTF-8/);
  writeFileSync(file(path), good);
  assert.equal((await archive.records()).length, 2);
});

test("calls at the same time do not lose anything", async (t) => {
  const { archive } = await fixture(t);
  await Promise.all(
    Array.from({ length: 20 }, (_, i) => archive.append(`chat-${i % 10}`, [claim(`Fact ${i % 10}`)], T0)),
  );
  const records = await archive.records();
  assert.equal(records.length, 10);
  assert.equal(new Set(records.map(({ id }) => id)).size, 10);
});

test("two archives on one home see each other's facts", async (t) => {
  const { archive, start } = await fixture(t);
  const other = await start();
  await archive.append("chat-1", [claim("Has a cat")], T0);
  await other.append("chat-2", [claim("Has a dog")], T0);
  assert.equal((await archive.records()).length, 2);
});

test("a standing page is replaced only as it was read, after its demotions are put on record", async (t) => {
  const { archive, clock, file, read } = await fixture(t);
  const empty = await archive.page("USER.md");
  assert.equal(empty.text, "");
  assert.equal(await archive.promote(empty, "- Likes tea\n- Rows on Sundays\n", [], T0), true);

  const page = await archive.page("USER.md");
  writeFileSync(file("USER.md"), `${page.text}- Typed meanwhile\n`);
  assert.equal(await archive.promote(page, "- Likes tea\n", ["- Rows on Sundays"], T0), false);
  assert.match(read("USER.md"), /Typed meanwhile/);
  assert.equal(existsSync(file("memory/2026-03-10.md")), false);

  const fresh = await archive.page("USER.md");
  const changed = fresh.text.replace("- Rows on Sundays\n", "");
  assert.equal(await archive.promote(fresh, changed, ["- Rows on Sundays"], T0), true);
  assert.equal(read("USER.md"), changed);
  // As after a crash between the two: the demotion is on record, and the page is still the old one.
  writeFileSync(file("USER.md"), fresh.text);
  clock.now += DAY;
  assert.equal(await archive.promote(fresh, changed, ["- Rows on Sundays"], T0 + DAY), true);
  const logged = readdirSync(file("memory")).flatMap((name) => read(`memory/${name}`).split("\n"));
  assert.equal(logged.filter((line) => line.startsWith("- Rows on Sundays")).length, 1);
  assert.deepEqual(await archive.records(), []);
});

test("a standing page does not take up what has ended", async (t) => {
  const { archive } = await fixture(t);
  const [old] = await archive.append("chat-1", [claim("Lives in Lyon")], T0);
  await archive.append("chat-2", [claim("Lives in Paris", { supersedes: old!.id })], T0 + 1);
  const page = await archive.page("USER.md");
  assert.equal(await archive.promote(page, "- Lives in Lyon\n", [], T0), false);
  assert.equal(await archive.promote(page, "- Lives in Paris\n", [], T0), true);
});

test("forgetting takes the words out of everything and leaves the rest", async (t) => {
  const { archive, start, clock, file, read, everything } = await fixture(t);
  const quote = "I'm allergic to penicillin and I row";
  const [secret, rowing] = await archive.append(
    "chat-1",
    [claim("Is allergic to penicillin", { quote }), claim("Rows on Sundays", { quote })],
    T0,
  );
  await archive.append("chat-2", [claim("Is allergic to penicillin")], T0 + DAY);
  writeFileSync(file("memory/2025-01-07.md"), "# Notes\n\nPenicillin allergy found today.\nSunny weather.\n");
  writeFileSync(file("memory/ideas.md"), "Unrelated");
  const user = await archive.page("USER.md");
  await archive.promote(user, "# About\n\n- Severe penicillin allergy\n- Rows on Sundays\n", [], T0);
  const memory = await archive.page("MEMORY.md");
  await archive.promote(memory, "- Tea\n", ["Penicillin is dangerous", "Drinks tea"], T0);
  const running = await archive.page("MEMORY.md");

  clock.now = T0 + 2 * DAY;
  await archive.forget([secret!.id, secret!.id]);

  assert.doesNotMatch(everything(), /penicillin|allerg/i);
  assert.equal(read("USER.md"), "# About\n\n- Rows on Sundays\n");
  assert.equal(read("MEMORY.md"), "- Tea\n");
  assert.equal(read("memory/2025-01-07.md"), "# Notes\n\nSunny weather.\n");
  assert.equal(read("memory/ideas.md"), "Unrelated");
  assert.match(read("memory/2026-03-10.md"), /^- Drinks tea /m);
  assert.equal(existsSync(file("memory/.forget.json")), false);

  const again = await start();
  const records = await again.records();
  const gone = records.find(({ id }) => id === secret!.id);
  assert.equal(gone?.status, "forgotten");
  assert.deepEqual([gone?.text, gone?.quote, gone?.evidence], ["", "", []]);
  const left = records.find(({ id }) => id === rowing!.id);
  assert.deepEqual([left?.text, left?.quote, left?.status], ["Rows on Sundays", "", "active"]);

  // A page that was read before cannot bring it back, whatever it says.
  assert.equal(await archive.promote(running, "- Tea\n- Avoid certain antibiotics\n", [], clock.now), false);
  const page = await archive.page("MEMORY.md");
  assert.equal(await archive.promote(page, "- Is allergic to penicillin\n", [], clock.now), false);
  // Nor can the documents it came from, or one from before it was forgotten.
  const same = [claim("Is allergic to penicillin")];
  assert.deepEqual(
    (await again.append("chat-1", same, T0)).map(({ id }) => id),
    [rowing!.id],
  );
  assert.deepEqual(await again.append("chat-7", same, T0 + DAY), []);
  assert.doesNotMatch(everything(), /penicillin/i);
  // The owner can, by saying it again.
  clock.now += DAY;
  const [anew] = await again.append("owner-aaaaaaaa", same, clock.now);
  assert.equal(anew?.status, "active");
});

test("forgetting is all or nothing for unknown facts, and can be repeated", async (t) => {
  const { archive, everything } = await fixture(t);
  const [cat] = await archive.append("chat-1", [claim("Has a cat")], T0);
  const before = everything();
  await assert.rejects(archive.forget([cat!.id, "guess"]), /1 of 2 facts do not exist/);
  assert.equal(everything(), before);
  await archive.forget([cat!.id]);
  const after = everything();
  await archive.forget([cat!.id]);
  await archive.forget([]);
  assert.equal(everything(), after);
});

test("a note can be forgotten, on every line it is on", async (t) => {
  const { archive, file, everything } = await fixture(t);
  writeFileSync(file("memory/2025-01-07.md"), "- Plays the cello\n- Has a boat\n- Plays the cello\n");
  const [cello] = await archive.records();
  await archive.forget([cello!.id]);
  assert.doesNotMatch(everything(), /cello/);
  assert.deepEqual((await archive.records()).map(({ text, status }) => [text, status]).sort(), [
    ["", "forgotten"],
    ["Has a boat", "active"],
  ]);
});

test("opening finishes a forgetting that a crash cut short and clears its own leftovers only", async (t) => {
  const { archive, start, file, everything } = await fixture(t);
  const [cat] = await archive.append("chat-1", [claim("Has a cat")], T0);
  await archive.close();
  writeFileSync(file("USER.md"), "- Has a cat\n");
  writeFileSync(file("memory/.forget.json"), JSON.stringify([cat!.id]));
  writeFileSync(file(`memory/.2026-03-10.md.${UUID}.tmp`), "- Has a cat, half written");
  writeFileSync(file("memory/.mine.tmp"), "keep");
  const records = await (await start()).records();
  assert.deepEqual(
    records.map(({ status }) => status),
    ["forgotten"],
  );
  assert.doesNotMatch(everything(), /Has a cat/);
  assert.deepEqual(readdirSync(file("memory")).sort(), [".mine.tmp", "2026-03-10.md"]);
});

test("files are private, and links are not followed", async (t) => {
  const { archive, file, home } = await fixture(t);
  const mode = (name: string) => statSync(file(name)).mode & 0o777;
  await archive.append("chat-1", [claim("Has a cat")], T0);
  assert.equal(mode("memory"), 0o700);
  assert.equal(mode("memory/2026-03-10.md"), 0o600);
  chmodSync(file("memory/2026-03-10.md"), 0o644);
  await archive.records();
  assert.equal(mode("memory/2026-03-10.md"), 0o600);

  const outside = join(newHome(t), "outside.md");
  writeFileSync(outside, "- Not ours\n");
  symlinkSync(outside, file("USER.md"));
  await assert.rejects(archive.page("USER.md"), /is a link/);
  symlinkSync(outside, file("memory/2026-03-11.md"));
  await assert.rejects(archive.append("chat-2", [claim("Has a dog")], T0 + DAY), /is a link/);
  assert.equal(readFileSync(outside, "utf8"), "- Not ours\n");
  await assert.rejects(archive.page("../secrets.env" as "USER.md"), /no such standing page/);

  const linked = newHome(t);
  mkdirSync(join(home, "elsewhere"));
  symlinkSync(join(home, "elsewhere"), join(linked, "memory"));
  await assert.rejects(new Archive(linked, "UTC").open(), /not a folder/);
});

test("an archive works only while it is open, and closing waits for what is under way", async (t) => {
  const { home, archive } = await fixture(t);
  await assert.rejects(new Archive(home, "UTC").records(), /not open/);
  const last = archive.append("chat-1", [claim("Has a cat")], T0);
  await archive.close();
  assert.equal((await last).length, 1);
  await assert.rejects(archive.records(), /not open/);
  await assert.rejects(archive.open(), /closed/);
});

test("a change made outside is seen without a restart", async (t) => {
  const { archive, file } = await fixture(t);
  await archive.append("chat-1", [claim("Has a cat")], T0);
  await archive.records();
  appendFileSync(file("memory/2026-03-10.md"), "- Has a boat\n");
  assert.deepEqual(statuses(await archive.records()), { "Has a cat": "active", "Has a boat": "active" });
});
