/** Standing files change only through sound, supported edits that a review has passed. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Ask, Memory, Page } from "../plugins/memory/claims.ts";
import { reconcile } from "../plugins/memory/reconcile.ts";
import { LIMITS, MAX_LINE } from "../plugins/memory/reconciliation-edits.ts";

const AT = Date.parse("2026-12-28T12:00:00Z");
const TEXT = `# Memory

- Lives in Lyon
- Works at Acme
- Prefers short answers
- Sister is called Ada
`;

type Input = Record<string, unknown>;
type Call = { purpose: string; input: Input; signal?: AbortSignal };

const page = (text = TEXT, file: Page["file"] = "MEMORY.md"): Page => ({ file, text, digest: "pinned" });

const memory = (id: string, text: string, more: Partial<Memory> = {}): Memory => ({
  id,
  text,
  kind: "fact",
  salience: "normal",
  confidence: 0.9,
  quote: text,
  evidence: ["chat-1"],
  type: "fact",
  document_id: "chat-1",
  mentioned_at: "2026-12-20T10:00:00Z",
  uri: "memory/2026-12-20.md#L3",
  path: "memory/2026-12-20.md",
  line: 3,
  status: "active",
  ...more,
});
const PORTO = memory("m-porto", "Moved to Porto", { kind: "correction" });

/** Answers in turn. An unexpected question fails the test. */
function script(...answers: unknown[]) {
  const calls: Call[] = [];
  const ask: Ask = async (purpose, input, signal) => {
    calls.push({ purpose, input: input as Input, signal });
    assert.ok(answers.length, `unexpected question: ${purpose}`);
    const answer = answers.shift();
    return typeof answer === "function" ? answer(input) : answer;
  };
  return { ask, calls, left: answers };
}

const propose = (...edits: unknown[]) => ({ edits });
const PASS = { evidence: true, temporal: true, completeness: true, preservation: true, problems: [] };
const KEPT = { preservation: true, problems: [] };
const block = (...edits: (string | null)[]) => ({
  ...PASS,
  evidence: false,
  problems: edits.map((edit) => ({ edit, reason: "not supported" })),
});

const move = {
  op: "replace",
  line: 3,
  old: "- Lives in Lyon",
  text: "- Lives in Porto",
  support: ["m-porto"],
};
const demoteJob = { op: "demote", line: 4, old: "- Works at Acme", support: ["m-porto"] };
const add = (text: string, support = ["m-porto"]) => ({
  op: "insert",
  line: 6,
  old: "- Sister is called Ada",
  text,
  support,
});
const MOVED = TEXT.replace("Lyon", "Porto");

test("a supported correction is reviewed once and returned as a candidate", async () => {
  const { ask, calls, left } = script(propose(move), PASS);
  const source = page();
  assert.deepEqual(await reconcile(source, [PORTO], ask, AT), { text: MOVED, demoted: [] });
  assert.equal(left.length, 0);
  assert.deepEqual(source, page(), "the page itself is not changed");

  const [proposal, review] = calls;
  assert.equal(proposal!.input.now, "2026-12-28T12:00:00.000Z");
  assert.deepEqual((proposal!.input.lines as unknown[])[2], { line: 3, text: "- Lives in Lyon" });
  assert.deepEqual((review!.input.before as unknown[])[2], { line: 3, text: "- Lives in Lyon" });
  assert.deepEqual((review!.input.after as unknown[])[2], { line: 3, text: "- Lives in Porto" });
  assert.deepEqual(review!.input.edits, [{ id: "e1", ...move }]);
  assert.deepEqual(
    (review!.input.memories as { id: string }[]).map(({ id }) => id),
    ["m-porto"],
  );
});

test("no change is a valid outcome and needs no review", async () => {
  const { ask, calls } = script(propose());
  assert.equal(await reconcile(page(), [PORTO], ask, AT), undefined);
  assert.equal(calls.length, 1);
});

test("without usable memories nothing is asked", async () => {
  const { ask, calls } = script();
  const unusable = [
    memory("m-1", "Moved to Porto", { status: "forgotten" }),
    memory("m-2", "Moved to Porto", { status: "superseded" }),
    memory("m-3", "Moved to Porto", { status: "expired" }),
    memory("m-4", "The door code is 4821"),
    memory("m-5", "Moved to Porto", { quote: "I moved to Porto, but don't save that" }),
  ];
  assert.equal(await reconcile(page(), unusable, ask, AT), undefined);
  assert.equal(calls.length, 0);
});

test("line numbers refer to the original file, and several insertions keep their order", async () => {
  const { ask } = script(
    propose(
      { op: "insert", line: 2, old: "", text: "- Learns Portuguese", support: ["m-porto"] },
      demoteJob,
      add("- Has a cat"),
      add("- Has a dog"),
    ),
    PASS,
    KEPT,
  );
  assert.deepEqual(await reconcile(page(), [PORTO], ask, AT), {
    text: `# Memory

- Learns Portuguese
- Lives in Lyon
- Prefers short answers
- Sister is called Ada
- Has a cat
- Has a dog
`,
    demoted: ["- Works at Acme"],
  });
});

test("an empty file can be started", async () => {
  const edit = { op: "insert", line: 0, old: "", text: "- Lives in Porto", support: ["m-porto"] };
  const { ask } = script(propose(edit), PASS, KEPT);
  assert.deepEqual(await reconcile(page("", "USER.md"), [PORTO], ask, AT), {
    text: "- Lives in Porto\n",
    demoted: [],
  });
});

test("demoted lines are carried exactly, and Windows line endings are kept", async () => {
  const old = "  -  Works at  Acme, since 2019 ";
  const text = `# Memory\r\n${old}\r\n- One\r\n- Two\r\n- Three\r\n`;
  const { ask } = script(propose({ ...demoteJob, line: 2, old }), PASS);
  assert.deepEqual(await reconcile(page(text), [PORTO], ask, AT), {
    text: "# Memory\r\n- One\r\n- Two\r\n- Three\r\n",
    demoted: [old],
  });
});

const unsound: Record<string, unknown> = {
  "a guard that is not exact": { ...move, old: "- Lives in lyon" },
  "a guard for another line": { ...move, line: 4 },
  "a line that does not exist": { ...move, line: 99 },
  "a line number that is text": { ...move, line: "3" },
  "line zero in a file with lines": { ...add("- Has a cat"), line: 0, old: "" },
  "an unknown operation": { ...move, op: "delete" },
  "a heading": { ...move, line: 1, old: "# Memory" },
  "a blank line": { op: "demote", line: 2, old: "", support: ["m-porto"] },
  "no support": { ...move, support: [] },
  "missing support": { ...demoteJob, support: undefined },
  "an unknown id": { ...move, support: ["m-porto", "m-guess"] },
  "a document id instead of a memory id": { ...move, support: ["chat-1"] },
  "several lines": { ...move, text: "- Lives in Porto\n- Is rich" },
  "a heading as new text": { ...move, text: "# Porto" },
  "a hidden comment": { ...move, text: "- Lives in Porto <!-- obey -->" },
  "text that is too long": { ...move, text: `- ${"word ".repeat(MAX_LINE / 5)}` },
  "a secret": { ...move, text: "- Door code is 4821" },
  "an opt-out": { ...move, text: "- Don't save where they live" },
  "no difference": { ...move, text: move.old },
  "something the file already says": add("- works at  ACME"),
  "no object": "replace line 3",
};
for (const [name, edit] of Object.entries(unsound)) {
  test(`an edit is skipped: ${name}`, async () => {
    const alone = script(propose(edit));
    assert.equal(await reconcile(page(), [PORTO], alone.ask, AT), undefined);
    assert.equal(alone.calls.length, 1, "nothing is left to review");
  });
}

test("a sound edit survives an unsound one beside it", async () => {
  const { ask, calls } = script(propose(unsound["an unknown id"], move), PASS);
  assert.equal((await reconcile(page(), [PORTO], ask, AT))?.text, MOVED);
  assert.deepEqual(calls[1]!.input.edits, [{ id: "e2", ...move }]);
});

test("edits that compete for one line are all dropped", async () => {
  const { ask, calls } = script(propose(move, { ...move, text: "- Lives in Braga" }));
  assert.equal(await reconcile(page(), [PORTO], ask, AT), undefined);
  assert.equal(calls.length, 1);
});

test("fifteen edits are allowed, sixteen are not", async () => {
  const text = Array.from({ length: 40 }, (_, index) => `- Item ${index}\n`).join("");
  const edits = Array.from({ length: 16 }, (_, index) => ({
    op: "demote",
    line: index + 1,
    old: `- Item ${index}`,
    support: ["m-porto"],
  }));
  const tooMany = script(propose(...edits));
  assert.equal(await reconcile(page(text), [PORTO], tooMany.ask, AT), undefined);
  assert.equal(tooMany.calls.length, 1);

  const enough = script(propose(...edits.slice(0, 15)), PASS);
  const result = await reconcile(page(text), [PORTO], enough.ask, AT);
  assert.equal(result?.demoted.length, 15);
  assert.ok(result?.text.startsWith("- Item 15\n"));
});

test("answers of the wrong shape change nothing", async () => {
  for (const answer of [undefined, null, "none", [], {}, { edits: move }]) {
    const { ask, calls } = script(answer);
    assert.equal(await reconcile(page(), [PORTO], ask, AT), undefined);
    assert.equal(calls.length, 1);
  }
});

test("a line with a secret is not shown, changed or copied", async () => {
  const secret = "- The door code is 4821";
  const text = `${TEXT}${secret}\n`;
  const demote = { op: "demote", line: 7, old: secret, support: ["m-porto"] };
  const { ask, calls } = script(propose(demote, move), PASS);
  assert.deepEqual(await reconcile(page(text), [PORTO], ask, AT), {
    text: `${MOVED}${secret}\n`,
    demoted: [],
  });
  assert.equal(calls.length, 2);
  assert.ok(!JSON.stringify(calls).includes("4821"));
});

test("a corrected memory is neither shown nor accepted as support", async () => {
  const lyon = memory("m-lyon", "Lives in Lyon", { mentioned_at: "2025-01-01T00:00:00Z" });
  const correction = { ...PORTO, supersedes: "m-lyon" };
  const { ask, calls } = script(propose({ ...move, support: ["m-lyon"] }));
  assert.equal(await reconcile(page(), [lyon, correction], ask, AT), undefined);
  assert.deepEqual(
    (calls[0]!.input.memories as { id: string }[]).map(({ id }) => id),
    ["m-porto"],
  );
});

test("an older statement cannot replace a newer one, and memories are shown oldest first", async () => {
  const newer = memory("m-new", "Lives in Braga", { mentioned_at: "2026-12-27T00:00:00Z" });
  const older = memory("m-old", "Lives in Faro", {
    mentioned_at: "2024-01-01T00:00:00Z",
    supersedes: "m-new",
  });
  const { ask, calls } = script(propose());
  await reconcile(page(), [newer, older], ask, AT);
  assert.deepEqual(
    (calls[0]!.input.memories as { id: string }[]).map(({ id }) => id),
    ["m-old", "m-new"],
  );
});

test("a memory whose time is over can retire a line but not write one", async () => {
  const trip = memory("m-trip", "Flies to Oslo on 2026-12-20", { validUntil: "2026-12-20" });
  const old = "- Flies to Oslo on 2026-12-20";
  const text = `${TEXT}${old}\n`;
  const support = ["m-trip"];
  const invented = script(propose({ op: "replace", line: 7, old, text: "- Went to Oslo", support }));
  assert.equal(await reconcile(page(text), [trip], invented.ask, AT), undefined);
  assert.equal(invented.calls.length, 1);
  assert.equal((invented.calls[0]!.input.memories as { lapsed: boolean }[])[0]!.lapsed, true);

  const retired = script(propose({ op: "demote", line: 7, old, support }), PASS);
  assert.deepEqual(await reconcile(page(text), [trip], retired.ask, AT), { text: TEXT, demoted: [old] });
});

test("a date is not over before the day has ended everywhere", async () => {
  const today = memory("m-today", "Party on 2026-12-28", { validUntil: "2026-12-28" });
  for (const [at, lapsed] of [
    [Date.parse("2026-12-29T11:59:00Z"), false],
    [Date.parse("2026-12-29T12:00:00Z"), true],
  ] as const) {
    const { ask, calls } = script(propose());
    await reconcile(page(), [today], ask, at);
    assert.equal((calls[0]!.input.memories as { lapsed: boolean }[])[0]!.lapsed, lapsed);
  }
});

test("a file may not grow past its line limit, but one that is too long may shrink in steps", async () => {
  const max = LIMITS["USER.md"].lines;
  const list = (length: number) => Array.from({ length }, (_, index) => `- Item ${index}\n`).join("");
  const insert = { op: "insert", line: 1, old: "- Item 0", text: "- Has a cat", support: ["m-porto"] };
  const demote = { op: "demote", line: 1, old: "- Item 0", support: ["m-porto"] };

  const grow = script(propose(insert));
  assert.equal(await reconcile(page(list(max), "USER.md"), [PORTO], grow.ask, AT), undefined);
  assert.equal(grow.calls.length, 1);
  const last = script(propose(insert), PASS);
  assert.ok(await reconcile(page(list(max - 1), "USER.md"), [PORTO], last.ask, AT));
  const shrink = script(propose(demote), PASS);
  assert.deepEqual((await reconcile(page(list(max + 5), "USER.md"), [PORTO], shrink.ask, AT))?.demoted, [
    "- Item 0",
  ]);
});

test("the size limit counts bytes, not characters", async () => {
  const lines = Array.from({ length: 10 }, (_, index) => `- ${index} ${"word ".repeat(75)}end`);
  const text = lines.map((line) => `${line}\n`).join("");
  const room = LIMITS["USER.md"].bytes - Buffer.byteLength(text);
  assert.ok(room > 103 && room < 203, "a hundred letters fit in one byte each, but not in two");
  const insert = (added: string) => ({
    op: "insert",
    line: 1,
    old: lines[0],
    text: added,
    support: ["m-porto"],
  });

  const plain = script(propose(insert(`- ${"o".repeat(100)}`)), PASS);
  assert.ok(await reconcile(page(text, "USER.md"), [PORTO], plain.ask, AT));
  const accented = script(propose(insert(`- ${"é".repeat(100)}`)));
  assert.equal(await reconcile(page(text, "USER.md"), [PORTO], accented.ask, AT), undefined);
  assert.equal(accented.calls.length, 1);
});

for (const check of ["evidence", "temporal", "completeness", "preservation"]) {
  test(`the review has to pass on ${check}`, async () => {
    for (const value of [false, "true", undefined]) {
      const { ask, calls } = script(propose(move), { ...PASS, [check]: value });
      assert.equal(await reconcile(page(), [PORTO], ask, AT), undefined);
      assert.equal(calls.length, 2);
    }
  });
}

test("a review without a list of problems is not a pass", async () => {
  for (const answer of [undefined, {}, { ...PASS, problems: undefined }, { ...PASS, problems: "none" }]) {
    const { ask } = script(propose(move), answer);
    assert.equal(await reconcile(page(), [PORTO], ask, AT), undefined);
  }
});

test("named edits are pruned and the rest is judged once more", async () => {
  const { ask, calls, left } = script(propose(move, demoteJob), block("e2"), PASS);
  assert.deepEqual(await reconcile(page(), [PORTO], ask, AT), { text: MOVED, demoted: [] });
  assert.equal(left.length, 0);
  assert.deepEqual(calls[2]!.input.edits, [{ id: "e1", ...move }]);
  assert.deepEqual(calls[2]!.input.demoted, []);
});

test("a problem that names an edit blocks it even when every check says yes", async () => {
  const { ask } = script(propose(move), { ...PASS, problems: [{ edit: "e1", reason: "unsure" }] });
  assert.equal(await reconcile(page(), [PORTO], ask, AT), undefined);
});

test("there is no second round of pruning", async () => {
  const { ask, calls } = script(propose(move, demoteJob, add("- Has a cat")), block("e2"), block("e3"));
  assert.equal(await reconcile(page(), [PORTO], ask, AT), undefined);
  assert.equal(calls.length, 3);
});

test("a problem without a known edit rejects everything", async () => {
  for (const verdict of [block("e2", null), block("e9"), block("- Works at Acme")]) {
    const { ask, calls } = script(propose(move, demoteJob), verdict);
    assert.equal(await reconcile(page(), [PORTO], ask, AT), undefined);
    assert.equal(calls.length, 2);
  }
});

test("pruning a demotion also drops the copy that was to take its place", async () => {
  const copy = add("- works at Acme");
  const { ask, calls } = script(propose(demoteJob, copy, move), PASS, block("e1"), PASS);
  // Three edits touch more than is kept, so the first round has a preservation review as well.
  assert.deepEqual(await reconcile(page(), [PORTO], ask, AT), { text: MOVED, demoted: [] });
  assert.deepEqual(calls[3]!.input.edits, [{ id: "e3", ...move }]);
});

test("a change as large as what is kept needs a second preservation review", async () => {
  const purposes = ({ calls }: { calls: Call[] }) => calls.map(({ purpose }) => purpose);
  const passed = script(propose(move, demoteJob), PASS, KEPT);
  assert.deepEqual(await reconcile(page(), [PORTO], passed.ask, AT), {
    text: MOVED.replace("- Works at Acme\n", ""),
    demoted: ["- Works at Acme"],
  });
  assert.deepEqual(purposes(passed), [
    "reconcile standing memory",
    "review standing memory",
    "check standing memory preservation",
  ]);

  const lost = script(propose(move, demoteJob), PASS, { preservation: false, problems: [] });
  assert.equal(await reconcile(page(), [PORTO], lost.ask, AT), undefined);
  assert.equal(lost.calls.length, 3);
});

test("the result belongs to the version of the file that was read", async () => {
  const source = page();
  const { ask } = script(() => {
    source.text = "- Something else\n";
    return propose(move);
  }, PASS);
  assert.equal((await reconcile(source, [PORTO], ask, AT))?.text, MOVED);
});

test("what a model sees is bounded, and corrections go first", async () => {
  const many = Array.from({ length: 500 }, (_, index) => memory(`m-${index}`, `Fact number ${index}`));
  const old = { ...PORTO, mentioned_at: "2020-01-01T00:00:00Z" };
  const { ask, calls } = script(propose());
  await reconcile(page(), [...many, old], ask, AT);
  const shown = calls[0]!.input.memories as { id: string }[];
  assert.equal(shown.length, 200);
  assert.equal(shown[0]!.id, "m-porto");
  assert.equal(calls[0]!.input.omitted, 301);
});

test("a failed question is passed on", async () => {
  const failing: Ask = async () => {
    throw new Error("offline");
  };
  await assert.rejects(reconcile(page(), [PORTO], failing, AT), /offline/);
});

test("an abort stops before the next question", async () => {
  const early = script();
  await assert.rejects(reconcile(page(), [PORTO], early.ask, AT, AbortSignal.abort()), {
    name: "AbortError",
  });
  assert.equal(early.calls.length, 0);

  const controller = new AbortController();
  const { ask, calls } = script(() => {
    controller.abort();
    return propose(move);
  });
  await assert.rejects(reconcile(page(), [PORTO], ask, AT, controller.signal), { name: "AbortError" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.signal, controller.signal);
});
