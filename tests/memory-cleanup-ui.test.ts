/** What the forgetting dialog of /knowledge gets from the memory plugin as it is installed, over real files and chats. */
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import type { EntryId } from "@earendil-works/pi-durable";
import chat from "../plugins/chat/index.ts";
import { type Item, itemId, type Kind, type Source } from "../plugins/intelligence/evidence.ts";
import { Library } from "../plugins/intelligence/index.ts";
import { Archive } from "../plugins/memory/archive.ts";
import type { DerivedItem, Trace } from "../plugins/memory/cleanup.ts";
import memory from "../plugins/memory/index.ts";
import type { ShownFact } from "../plugins/memory/types.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";

type Answer = {
  error?: string;
  plan: string;
  facts: ShownFact[];
  derived: { checked: boolean; items: DerivedItem[]; option?: { plan: string } };
  reachable: Trace[];
  remains: string;
  forgotten: string[];
  derivedRemoved: string[];
};

const GOLF = "I play golf on Sundays.";

/** A home where the owner said this in the main chat and memory learned it, opened with the memory plugin itself. */
async function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "zorro-cleanup-ui-"));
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
  let app: Awaited<ReturnType<typeof openZorro>> | undefined;
  t.after(async () => {
    await app?.close();
    rmSync(home, { recursive: true, force: true });
  });
  const open = async (plugins: Record<string, Plugin>) => {
    app = await openZorro({ config, home, models, persona: "test", plugins });
    return app.zorro;
  };

  const before = await open({ chat });
  const at = Date.now();
  const entry = before.message(GOLF, "owner").entry!;
  const said = [{ role: "user" as const, content: GOLF, timestamp: at }];
  const written = await before.main.submit({ type: "write", entry: { ...entry, model: said } }, before.ctx);
  await written.wait(before.ctx);
  const message = String(await before.harness.commit((tx) => tx.latestEntryId(before.main.id), before.ctx));
  await app!.close();
  app = undefined;

  const archive = new Archive(home, "UTC");
  await archive.open();
  await archive.append(
    `chat-${message}`,
    [{ text: GOLF, kind: "fact", salience: "normal", confidence: 0.9, quote: GOLF, evidence: [message] }],
    at,
  );
  await archive.close();

  const zorro = await open({ chat, memory });
  const call = async (path: string, body?: object) => {
    const response = await app!.fetch(
      new Request(`http://localhost${path}`, body && { method: "POST", body: JSON.stringify(body) }),
    );
    return { ...((await response.json()) as Answer), code: response.status };
  };
  const facts = async () => (await call("/knowledge/facts")).facts;
  const [golf] = await facts();
  assert.equal(golf?.text, GOLF);
  return {
    zorro,
    message,
    golf: golf!,
    facts,
    plan: () => call("/knowledge/forget/plan", { ids: [golf!.id] }),
    confirm: (plan: string) => call("/knowledge/forget/confirm", { plan, confirm: true }),
    entries: async () => Object.keys((await zorro.harness.snapshot(Library, zorro.ctx))?.items ?? {}).sort(),
    /** All that is written in the dated files. */
    log: () =>
      readdirSync(join(home, "memory"))
        .filter((name) => name.endsWith(".md"))
        .map((name) => readFileSync(join(home, "memory", name), "utf8"))
        .join("\n"),
    /** Puts an entry in the library as a review would have, and returns its id. */
    async entry(kind: Kind, title: string, cites = message) {
      const source: Source = { kind: "chat", id: cites, speaker: "owner", quote: "as said" };
      const id = itemId({ kind, title });
      const item: Item = { kind, title, text: `${title}.`, id, at, source, sources: [source] };
      await zorro.harness.commit(async (tx) => {
        (await tx.doc(Library)).items[id] = item;
      }, zorro.ctx);
      return id;
    },
  };
}

test("the installed plugin finds the entries made from a fact's message, and removes them when chosen", {
  timeout: 20_000,
}, async (t) => {
  const f = await fixture(t);
  // It looked and found nothing, which is not the same as being unable to look.
  assert.deepEqual((await f.plan()).derived, { checked: true, items: [] });

  const feed = await f.entry("feed", "Golf this week");
  const idea = await f.entry("idea", "Book a tee time");
  const other = await f.entry("feed", "Cello practice", "999999");
  const plan = await f.plan();
  assert.equal(plan.code, 200);
  assert.deepEqual(
    plan.facts.map(({ text }) => text),
    [GOLF],
  );
  assert.deepEqual(plan.derived.items.map(({ id }) => id).sort(), [feed, idea].sort());
  assert.deepEqual(
    plan.derived.items.find(({ id }) => id === idea),
    { id: idea, kind: "idea", title: "Book a tee time", href: "/desk#ideas" },
  );
  assert.deepEqual(
    plan.reachable.flatMap(({ kind, href }) => (kind === "message" ? [href] : [])),
    [`/#thread/main/message/${f.message}`],
  );
  assert.match(plan.remains, /original chat messages.*backups/);
  assert.deepEqual(await f.entries(), [feed, idea, other].sort(), "a plan changes nothing");
  assert.match(f.log(), /golf/);

  const done = await f.confirm(plan.derived.option!.plan);
  assert.equal(done.code, 200);
  assert.deepEqual(done.forgotten, [f.golf.id]);
  assert.deepEqual(done.derivedRemoved.toSorted(), [feed, idea].sort());
  assert.deepEqual(await f.entries(), [other]);
  assert.deepEqual(await f.facts(), []);
  assert.doesNotMatch(f.log(), /golf/);

  // The message it all came from is still in the chat, as the plan said.
  const { harness, ctx } = f.zorro;
  const entry = await harness.commit((tx) => tx.entry(Number(f.message) as EntryId), ctx);
  assert.match(JSON.stringify(entry?.data), /golf on Sundays/);
});

test("the installed plugin keeps the entries unless they were chosen as they are now", {
  timeout: 20_000,
}, async (t) => {
  const f = await fixture(t);
  const feed = await f.entry("feed", "Golf this week");
  const stale = await f.plan();
  const idea = await f.entry("idea", "Book a tee time");
  const refused = await f.confirm(stale.derived.option!.plan);
  assert.equal(refused.code, 409);
  assert.match(refused.error!, /nothing was removed/);
  assert.deepEqual(await f.entries(), [feed, idea].sort());
  assert.equal((await f.facts()).length, 1);

  const { plan } = await f.plan();
  const done = await f.confirm(plan);
  assert.equal(done.code, 200);
  assert.deepEqual(done.derivedRemoved, []);
  assert.deepEqual(await f.entries(), [feed, idea].sort());
  assert.deepEqual(await f.facts(), []);
});
