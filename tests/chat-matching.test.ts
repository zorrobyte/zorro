import assert from "node:assert/strict";
import { test } from "node:test";
import { matcher, snippet } from "../plugins/chat/matching.ts";

const FAMILY = "👨‍👩‍👧‍👦";

/** The part of the text that was found, as it is written there. */
function hit(query: string, text: string): string | undefined {
  const match = matcher(query)(text);
  return match?.text.slice(match.start, match.end);
}
function check(cases: [query: string, text: string, found: string | undefined][]) {
  for (const [query, text, found] of cases) assert.equal(hit(query, text), found, `${query} in ${text}`);
}

test("words are whole, except for the end of the last one", () => {
  check([
    ["bill", "Pay the Bill today", "Bill"],
    ["bill", "A bluebill on the lake", undefined],
    ["bill", "A bluebill sent the bill", "bill"],
    ["bil", "Pay the bill", "bil"],
    ["bil pay", "Pay the bill", undefined],
    ["pay bil", "Pay the bill", "Pay"],
    ["note 1", "Note 17", "Note 1"],
    ["1 note", "Note 17", undefined],
    ["ill", "Pay the bill", undefined],
    ["bill lake", "Pay the bill", undefined],
  ]);
  assert.equal(matcher("a bluebill bill")("A bluebill sent the bill")?.start, 0);
  assert.equal(matcher("bill")("A bluebill sent the bill")?.start, 20);
});

test("what the search of all chats finds stays found", () => {
  const notes = Array.from({ length: 90 }, (_, i) => `Note ${i + 1} on tides`);
  const found = (query: string) => notes.filter((note) => matcher(query)(note));
  assert.deepEqual(found("TIDES note 17"), ["Note 17 on tides"]);
  assert.equal(found("tides").length, 90);
  check([
    ["bicycle chain", "- [ ] Oil the bicycle chain", "bicycle chain"],
    ["hey gone", "hey gone", "hey gone"],
  ]);
});

test("a phrase is preferred for the offsets, and required between quotes", () => {
  const text = "The weekend is near. A weekend trip needs a tent.";
  assert.equal(matcher("weekend trip")(text)?.start, text.indexOf("weekend trip"));
  assert.equal(matcher("trip weekend")(text)?.start, text.indexOf("trip"));
  check([
    ['"weekend trip"', text, "weekend trip"],
    ["“weekend  trip”", "A weekend\ntrip", "weekend trip"],
    ['"weekend trip"', "A trip for the weekend", undefined],
    ['"weekend tri"', text, undefined],
    ['"weekend tri', text, "weekend tri"],
    ['tent "weekend trip"', text, "tent"],
  ]);
});

test("email addresses and punctuation can be searched", () => {
  const mail = "Write to Bill.Gray+list@example.com, please";
  check([
    ["bill.gray+list@example.com", mail, "Bill.Gray+list@example.com"],
    ["bill", mail, "Bill"],
    ["@example.com", mail, "@example.com"],
    ["gray please", mail, "Gray"],
    ["ray+list@example.com", mail, undefined],
    ["c++ code", "Some C++ code", "C++ code"],
    ["name", "Set first_name here", "name"],
    ["don't", "I don’t know", "don’t"],
    ["$5", "It was $50", "$5"],
    [".*", "Anything at all", undefined],
    [".*", "Use .* for that", ".*"],
    ["(a+)+$", "aaaaaaaa!", undefined],
    ["[", "- [ ] Milk", "["],
  ]);
});

test("scripts without spaces between words match anywhere, others by word", () => {
  check([
    ["京都", "明日東京都へ行く", "京都"],
    ["東京 行く", "明日東京都へ行く", "東京"],
    ["ラーメン", "味噌ラーメン屋", "ラーメン"],
    ["서울 가요", "내일 서울에서 부산으로 가요", "서울"],
    ["กรุงเทพ", "ไปกรุงเทพพรุ่งนี้", "กรุงเทพ"],
    ["iphone 手机", "新的iPhone手机壳", "iPhone"],
    ["野家", "𠮷野家", "野家"],
    ["мир", "Война и мир", "мир"],
    ["мир", "Владимир", undefined],
  ]);
});

test("emoji match alone and next to words", () => {
  check([
    ["🎉", "Done🎉", "🎉"],
    ["done 🎉", "Done🎉", "Done"],
    ["👍", "Fine 👍🏽", "👍"],
    // With and without the mark that asks for colours.
    ["\u2764\uFE0F", "I \u2764 it", "\u2764"],
    ["\u2764", "I \u2764\uFE0F it", "\u2764"],
    [FAMILY, `Us: ${FAMILY}`, FAMILY],
    ["🎈", "Done 🎉", undefined],
  ]);
});

test("accents count, however they are stored, and case does not", () => {
  check([
    ["café", "Un CAFE\u0301 noir", "CAFÉ"],
    ["cafe\u0301", "Un café noir", "café"],
    ["cafe", "Un café noir", undefined],
    ["οδοσ", "Η ΟΔΟΣ", "ΟΔΟΣ"],
    ["istanbul", "In İstanbul now", "İstanbul"],
    ["İstanbul".toLowerCase(), "In İstanbul now", "İstanbul"],
  ]);
});

test("no change of case moves the offsets", () => {
  let changed = 0;
  for (let code = 0; code <= 0x10ffff; code++) {
    const char = String.fromCodePoint(code);
    if (char.toLowerCase() === char) continue;
    changed++;
    const match = matcher("needle")(`${char} needle`);
    assert.equal(match?.text.slice(match.start, match.end), "needle", `after U+${code.toString(16)}`);
    assert.equal(matcher(char)(`${char} needle`)?.start, 0, `at U+${code.toString(16)}`);
  }
  assert.ok(changed > 1000);
});

test("a query without words finds nothing", () => {
  for (const query of ["", "  \n", '"', '""']) assert.equal(matcher(query)("Some text"), undefined);
  assert.equal(matcher("some")(""), undefined);
});

test("the snippet is one bounded line that shows the hit", () => {
  const show = (query: string, text: string) => snippet(matcher(query)(text)!);
  assert.equal(show("tides", "  Note 61\n\non   tides "), "Note 61 on tides");
  const long = show("needle", `${"before ".repeat(500)}needle${" after".repeat(500)}`);
  assert.match(long, /^…[^\n]{0,50}needle after.*…$/);
  assert.ok(long.length <= 181, `${long.length}`);
  assert.equal(show("a", "a".repeat(180)), "a".repeat(180));
  assert.equal(show("a", "a".repeat(181)), `${"a".repeat(179)}…`);
});

test("the snippet keeps emoji whole at both ends", () => {
  const text = `${FAMILY.repeat(60)} needle ${FAMILY.repeat(60)}`;
  const shown = snippet(matcher("needle")(text)!);
  assert.ok(shown.isWellFormed());
  assert.ok(shown.includes(`${FAMILY} needle ${FAMILY}`));
  assert.equal(shown.replaceAll(FAMILY, ""), "… needle …");
});
