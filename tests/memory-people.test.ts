/** People and groups: labels the owner puts on facts, kept in the Markdown files, and the view worked out from them. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import chat from "../plugins/chat/index.ts";
import { Archive } from "../plugins/memory/archive.ts";
import type { Claim, Label } from "../plugins/memory/claims.ts";
import memoryPlugin from "../plugins/memory/index.ts";
import { knowledgeRoutes } from "../plugins/memory/manage.ts";
import { createNative, type NativeOptions } from "../plugins/memory/native.ts";
import { factLines } from "../plugins/memory/runtime-recall.ts";
import type { People, ShownFact } from "../plugins/memory/types.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import type { Zorro } from "../src/plugin.ts";

type Answer = People & { error?: string; facts: ShownFact[]; stored: ShownFact[] };

const DAY = "2025-12-01";
const SOURCE = `memory/${DAY}.md`;
const AT = Date.parse(`${DAY}T10:00:00Z`);
const NOBODY = { people: [], groups: [] };

const person = (name: string): Label => ({ type: "person", name });
const group = (name: string): Label => ({ type: "group", name });
const claim = (text: string, more: Partial<Claim> = {}): Claim => ({
  text,
  kind: "fact",
  salience: "normal",
  confidence: 0.9,
  quote: text,
  evidence: ["1"],
  ...more,
});

function temporary(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "zorro-memory-people-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, "memory"));
  return home;
}

/** Writes facts of the first day while nothing else uses the home. */
async function seed(home: string, ...claims: Claim[]) {
  const archive = new Archive(home, "UTC");
  await archive.open();
  try {
    return await archive.append("chat-7", claims, AT);
  } finally {
    await archive.close();
  }
}

/** The knowledge API over real files, without a model or the rest of Zorro. */
async function open(t: TestContext, home: string, options: Partial<NativeOptions> = {}) {
  const zorro = { config: { owner: "Owner", timezone: "UTC" }, home } as unknown as Zorro;
  const memory = createNative(zorro, {
    ask: async () => assert.fail("Labels do not ask the model"),
    log: () => {},
    signal: new AbortController().signal,
    ...options,
  });
  assert.equal(await memory.open(), true);
  t.after(() => memory.close());
  const routes = knowledgeRoutes({
    memory,
    owner: "Owner",
    changed: () => {},
    origins: async () => new Map([["chat-7", { label: "From the main chat" }]]),
    log: () => {},
  });
  const call = async (path: string, body?: object) => {
    const request = new Request(
      `http://localhost${path}`,
      body && { method: "POST", body: JSON.stringify(body) },
    );
    const response = await routes[`${request.method} ${new URL(request.url).pathname}`]!(request);
    return { ...((await response.json()) as Answer), code: response.status };
  };
  const people = async () => {
    const { people, groups } = await call("/knowledge/people");
    return { people, groups };
  };
  const label = async (id: string, ...about: Label[]) => {
    const { code, stored } = await call("/knowledge/label", { id, about });
    assert.equal(code, 200);
    return stored[0]!;
  };
  const idOf = async (text: string) => {
    const fact = (await memory.active()).find((item) => item.text === text);
    assert.ok(fact, `No active fact says: ${text}`);
    return fact.id;
  };
  return { memory, call, people, label, idOf };
}

const read = (home: string, path = SOURCE) => readFileSync(join(home, path), "utf8");
const everything = (home: string) =>
  readdirSync(join(home, "memory"))
    .map((name) => read(home, `memory/${name}`))
    .join("\n");
const texts = (facts: readonly { text: string }[]) => facts.map(({ text }) => text).sort();

test("an old file reads as before, and takes labels without losing a word", async (t) => {
  const home = temporary(t);
  const id = `m-${"a".repeat(32)}`;
  const meta = `{"op":"claim","id":"${id}","doc":"chat-7","at":${AT},"kind":"fact","salience":"normal","confidence":0.9,"quote":"Ada lives in Lyon.","evidence":["7"]}`;
  const old = `# ${DAY}\n\n- Ada lives in Lyon. <!-- zorro:memory ${meta} -->\n* Ben plays the cello.\n\nFree text.\n`;
  writeFileSync(join(home, SOURCE), old);
  const f = await open(t, home);
  const { facts } = await f.call("/knowledge/facts");
  assert.deepEqual(texts(facts), ["Ada lives in Lyon.", "Ben plays the cello."]);
  assert.ok(facts.every((fact) => !("about" in fact)));
  // Names in the words make nobody appear.
  assert.deepEqual(await f.people(), NOBODY);
  assert.equal(read(home), old);

  const labelled = await f.label(id, person(" Ada "), person("ada"), group("Family"));
  assert.deepEqual(labelled.about, [person("Ada"), group("Family")]);
  assert.deepEqual(labelled.origin, { label: "From the main chat" });
  const note = await f.idOf("Ben plays the cello.");
  assert.equal((await f.label(note, person("Ben <!-- --> B."))).id, note);
  const lines = read(home).split("\n");
  assert.match(lines[2]!, /^- Ada lives in Lyon\. <!-- .*"about":\[\{"type":"person","name":"Ada"\}/);
  assert.match(lines[3]!, /^\* Ben plays the cello\. <!-- zorro:memory /);
  assert.deepEqual([lines[0], lines[5], lines.length], [`# ${DAY}`, "Free text.", old.split("\n").length]);

  // Everything is in the file: another start gives the same.
  const again = await open(t, home);
  assert.deepEqual(await again.memory.all(), await f.memory.all());
  assert.deepEqual(await again.people(), {
    people: [
      { name: "Ada", facts: 1 },
      { name: "Ben <!-- --> B.", facts: 1 },
    ],
    groups: [{ name: "Family", facts: 1 }],
  });

  // Without labels the line of a claim is what it was, and the note is still the same fact.
  await f.label(id);
  await f.label(note);
  assert.equal(read(home).split("\n")[2], old.split("\n")[2]);
  assert.equal(await f.idOf("Ben plays the cello."), note);
  assert.deepEqual(await f.people(), NOBODY);
});

test("facts are found by person and group, also together with a search", async (t) => {
  const home = temporary(t);
  await seed(
    home,
    claim("Ada lives in Lyon.", { about: [person("ada")] }),
    claim("Ada sings on Mondays.", { about: [person("Ada"), group("Choir")] }),
    claim("Ben moved to Lyon.", { about: [person("Ben")] }),
    claim("Lyon has two rivers."),
  );
  let embedded = 0;
  const f = await open(t, home, {
    embed: async () => {
      embedded++;
      throw new Error("No embeddings here");
    },
  });
  assert.deepEqual(await f.people(), {
    people: [
      { name: "Ada", facts: 2 },
      { name: "Ben", facts: 1 },
    ],
    groups: [{ name: "Choir", facts: 1 }],
  });
  const found = async (query: string) => texts((await f.call(`/knowledge/facts?${query}`)).facts);
  assert.deepEqual(await found("person=ADA"), ["Ada lives in Lyon.", "Ada sings on Mondays."]);
  assert.deepEqual(await found("group=choir"), ["Ada sings on Mondays."]);
  assert.deepEqual(await found("person=Choir"), []);
  assert.deepEqual(await found("q=Lyon&person=Ada"), ["Ada lives in Lyon."]);
  assert.equal(embedded, 0, "a search among some facts leaves the vectors of all of them alone");

  // A search shows the labels, or saving them from its result would drop them.
  const { facts } = await f.call("/knowledge/facts?q=Mondays");
  assert.deepEqual(facts[0]?.about, [person("Ada"), group("Choir")]);
});

test("a correction keeps the labels, and what no longer holds leaves the view", async (t) => {
  const home = temporary(t);
  const [lyon] = await seed(
    home,
    claim("Ada lives in Lyon.", { about: [person("Ada")] }),
    claim("Ben is visiting.", { about: [person("Ben")], validUntil: "2025-12-24" }),
    claim("Cleo has a boat.", { about: [person("Cleo"), group("Sailors")] }),
  );
  const f = await open(t, home);
  const names = async () => {
    const { people, groups } = await f.people();
    return [...people, ...groups].map(({ name, facts }) => `${name} ${facts}`);
  };
  assert.deepEqual(await names(), ["Ada 1", "Cleo 1", "Sailors 1"], "an expired fact is not counted");

  const fix = { id: lyon!.id, text: "Ada lives in Porto.", requestId: "request-1" };
  const [porto] = (await f.call("/knowledge/correct", fix)).stored;
  assert.deepEqual(porto?.about, [person("Ada")]);
  assert.deepEqual(texts((await f.call("/knowledge/facts?person=Ada")).facts), ["Ada lives in Porto."]);
  const stale = await f.call("/knowledge/label", { id: lyon!.id, about: [person("Dora")] });
  assert.equal(stale.code, 409, "history is not labelled");

  // Learning from a chat replaces facts in the same way.
  const moved = claim("Ada lives in Rome.", { kind: "correction", supersedes: porto!.id });
  await f.memory.close();
  const archive = new Archive(home, "UTC");
  await archive.open();
  const [rome] = await archive.append("chat-9", [moved], Date.now() + 1_000);
  assert.deepEqual(rome?.about, [person("Ada")]);
  await archive.close();

  const g = await open(t, home);
  const { people } = await g.people();
  assert.deepEqual(people, [
    { name: "Ada", facts: 1 },
    { name: "Cleo", facts: 1 },
  ]);
  const cleo = await g.idOf("Cleo has a boat.");
  assert.equal((await g.call("/knowledge/forget", { ids: [cleo], confirm: true })).code, 200);
  assert.deepEqual(await g.people(), { people: [{ name: "Ada", facts: 1 }], groups: [] });
  assert.doesNotMatch(everything(home), /Cleo|Sailors/);
  assert.equal((await g.call("/knowledge/label", { id: cleo, about: [person("Cleo")] })).code, 409);
  assert.doesNotMatch(everything(home), /Cleo/);
});

test("a labelled note can be reworded by hand and forgotten", async (t) => {
  const home = temporary(t);
  // Noted twice, which counts as one fact.
  writeFileSync(join(home, SOURCE), `# ${DAY}\n\n- Ben plays the cello.\n- Ben plays the cello.\n`);
  const f = await open(t, home);
  const id = await f.idOf("Ben plays the cello.");
  await f.label(id, person("Ben"));
  assert.deepEqual((await f.people()).people, [{ name: "Ben", facts: 1 }]);
  writeFileSync(join(home, SOURCE), read(home).replace("plays the cello. <", "plays the viola. <"));
  assert.equal(await f.idOf("Ben plays the viola."), id);
  await f.label(id, person("Ben"), group("Quartet"));
  assert.deepEqual((await f.people()).groups, [{ name: "Quartet", facts: 1 }]);
  await f.memory.forget([id]);
  assert.deepEqual(await f.people(), NOBODY);
  assert.doesNotMatch(everything(home), /Ben|Quartet/);
});

test("labels typed into the file count, and damaged ones are not passed over", async (t) => {
  const home = temporary(t);
  await seed(home, claim("Ada lives in Lyon."));
  const f = await open(t, home);
  const plain = read(home);
  const write = (about: string) =>
    writeFileSync(join(home, SOURCE), plain.replace('"evidence":["1"]', `"evidence":["1"],"about":${about}`));
  write('[{"type":"person","name":"Ada"}]');
  assert.deepEqual((await f.people()).people, [{ name: "Ada", facts: 1 }]);
  const damaged = ['"Ada"', "[null]", '[{"type":"pet","name":"Rex"}]', '[{"type":"person","name":" "}]'];
  for (const about of damaged) {
    write(about);
    assert.equal((await f.call("/knowledge/people")).code, 502, about);
  }
});

test("a label that cannot be kept changes nothing", async (t) => {
  const home = temporary(t);
  const note = "- Ben plays the cello. <!-- since school -->";
  writeFileSync(join(home, SOURCE), `# ${DAY}\n\n${note}\n`);
  await seed(home, claim("Ada lives in Lyon."));
  const f = await open(t, home);
  const before = everything(home);
  const id = await f.idOf("Ada lives in Lyon.");
  const refused: [id: unknown, about: unknown, code: number][] = [
    [undefined, [], 400],
    [id, undefined, 400],
    [id, [{ type: "pet", name: "Rex" }], 400],
    [id, [person("  ")], 400],
    [id, [person("x".repeat(101))], 400],
    [id, Array.from({ length: 21 }, (_, i) => person(`Friend ${i}`)), 400],
    [id, [person("My password is hunter22")], 422],
    [`m-${"0".repeat(32)}`, [person("Ada")], 409],
    [await f.idOf("Ben plays the cello."), [person("Ben")], 409],
  ];
  for (const [fact, about, code] of refused)
    assert.equal((await f.call("/knowledge/label", { id: fact, about })).code, code, JSON.stringify(about));
  assert.equal(everything(home), before);
});

test("two files with the same fact are left as they are", async (t) => {
  const home = temporary(t);
  await seed(home, claim("Ada lives in Lyon."));
  // As a sync tool can leave it.
  const copy = read(home).replace(`# ${DAY}`, "# 2025-12-02");
  writeFileSync(join(home, "memory/2025-12-02.md"), copy);
  const f = await open(t, home);
  const before = everything(home);
  const id = await f.idOf("Ada lives in Lyon.");
  assert.equal((await f.call("/knowledge/label", { id, about: [person("Ada")] })).code, 502);
  assert.equal(everything(home), before);
  assert.equal(await f.idOf("Ada lives in Lyon."), id);
});

test("the model is not given labels", async (t) => {
  const home = temporary(t);
  await seed(home, claim("Ada sings on Mondays.", { about: [person("Ada"), group("Zephyr")] }));
  const f = await open(t, home);
  const found = await f.memory.search(["Who sings on Mondays?"], { tokens: 1_000, limit: 5 });
  assert.match(
    factLines(found, () => "- "),
    /Ada sings on Mondays/,
  );
  assert.doesNotMatch(JSON.stringify(found), /Zephyr/);
  assert.deepEqual(await f.memory.search(["Zephyr"], { tokens: 1_000, limit: 5 }), []);
});

test("labels work while learning is paused, and are nowhere but in the Markdown", {
  timeout: 20_000,
}, async (t) => {
  const home = temporary(t);
  const [fact] = await seed(home, claim("Ada sings on Mondays."));
  const models = createModels();
  const faux = fauxProvider();
  models.setProvider(faux.provider);
  const { provider, id: model } = faux.getModel();
  const config: Config = {
    owner: "Owner",
    timezone: "UTC",
    port: 7800,
    model: `${provider}/${model}`,
    thinking: "off",
    providers: {},
    plugins: {},
  };
  const plugins = { chat, memory: memoryPlugin };
  const app = await openZorro({ config, home, models, persona: "test", plugins });
  let closed = false;
  const close = async () => {
    if (!closed) await app.close();
    closed = true;
  };
  // Before the home is removed, which was registered earlier and would run first.
  try {
    const call = async (path: string, body?: object) => {
      const init = body && { method: "POST", body: JSON.stringify(body) };
      const response = await app.fetch(new Request(`http://localhost${path}`, init));
      assert.equal(response.status, 200, path);
      return (await response.json()) as Answer & { enabled?: boolean };
    };
    assert.equal((await call("/memory/capture", { enabled: false })).enabled, false);
    await call("/knowledge/label", { id: fact!.id, about: [person("Ada"), group("Zephyr")] });
    assert.deepEqual((await call("/knowledge/people")).groups, [{ name: "Zephyr", facts: 1 }]);
    assert.equal((await call("/memory/capture")).enabled, false);
    const recalled = await app.zorro.services.recall!("Who sings on Mondays?");
    assert.match(recalled, /Ada sings on Mondays/);
    assert.doesNotMatch(recalled, /Zephyr/);
    assert.equal(faux.state.callCount, 0);
    await close();
    const holding = readdirSync(home, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .filter((path) => readFileSync(path, "latin1").includes("Zephyr"));
    assert.deepEqual(holding, [join(home, SOURCE)]);
  } finally {
    await close();
  }
});
