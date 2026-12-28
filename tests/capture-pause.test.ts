/** Pausing learning while the model reads a batch, with the real learner, memory and files, and a scripted model. */
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import chat from "../plugins/chat/index.ts";
import type { Claim, Evidence } from "../plugins/memory/claims.ts";
import { createLearner, Learned } from "../plugins/memory/learn.ts";
import { createNative, type NativeOptions } from "../plugins/memory/native.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";

const claim = (text: string, evidence: string[]): Claim => ({
  text,
  kind: "fact",
  salience: "normal",
  confidence: 0.9,
  quote: text,
  evidence,
});

async function setup(t: TestContext, options: Partial<NativeOptions> = {}) {
  const home = mkdtempSync(join(tmpdir(), "zorro-capture-pause-"));
  const cleanup: (() => Promise<void>)[] = [];
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
    rmSync(home, { recursive: true, force: true });
  });
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const { provider, id } = faux.getModel();
  const config: Config = {
    owner: "Owner",
    timezone: "UTC",
    port: 7800,
    model: `${provider}/${id}`,
    thinking: "off",
    providers: {},
    plugins: {},
  };
  const app = await openZorro({ config, home, models, persona: "test", plugins: { chat } });
  cleanup.push(() => app.close());
  const { zorro } = app;

  const model = {
    /** The new messages it was given to find claims in. */
    read: [] as string[],
    /** Happens once, while the model works on its next request. */
    meanwhile: undefined as (() => Promise<void>) | undefined,
  };
  /** Takes each new message of the owner's for a fact as it stands, and confirms every claim. */
  const ask: NativeOptions["ask"] = async (_purpose, input) => {
    const { messages, claims } = input as {
      messages: { id: string; speaker: string; new: boolean; text: string }[];
      claims?: { claim: number }[];
    };
    if (claims) return { verdicts: claims.map((item) => ({ claim: item.claim, verdict: "ok" })), missed: [] };
    const fresh = messages.filter((message) => message.new && message.speaker === "owner");
    model.read.push(...fresh.map(({ text }) => text));
    const { meanwhile } = model;
    model.meanwhile = undefined;
    await meanwhile?.();
    return { claims: fresh.map((message) => claim(message.text, [message.id])), more: false };
  };

  const log: string[] = [];
  const shutdown = new AbortController();
  const native = createNative(zorro, {
    ask,
    log: (message) => void log.push(message),
    signal: shutdown.signal,
    ...options,
  });
  cleanup.push(() => native.close());
  assert.equal(await native.open(), true);
  const learner = createLearner(zorro, {
    capture: native.capture,
    log: (message) => void log.push(message),
    stopping: () => shutdown.signal.aborted,
    quietMs: 0,
  });
  await learner.start();

  const post = async (path: string, body: object) => {
    const response = await app.fetch(
      new Request(`http://localhost${path}`, { method: "POST", body: JSON.stringify(body) }),
    );
    const text = await response.text();
    assert.equal(response.status, 200, `${path}: ${text}`);
    return JSON.parse(text);
  };
  const conversation = async (thread: string) =>
    thread === "main"
      ? zorro.main
      : (await zorro.harness.conversation(Number(thread) as ConversationId, zorro.ctx))!;

  return {
    zorro,
    model,
    log,
    native,
    learner,
    create: async () => (await post("/threads", { title: "Side plans" })).id as string,
    /** Learning from one chat, or from all without an id. */
    async enable(enabled: boolean, id?: string) {
      const body = JSON.stringify({ enabled, ...(id === undefined ? {} : { id }) });
      const request = new Request("http://localhost/memory/capture", { method: "POST", body });
      assert.equal((await learner.routes["POST /memory/capture"]!(request)).status, 200);
    },
    /** Puts a message of the owner's in a chat without a run, and returns its entry id. */
    async write(thread: string, text: string) {
      const { harness, ctx, message } = zorro;
      const target = await conversation(thread);
      const model = [{ role: "user" as const, content: text, timestamp: Date.now() }];
      const entry = { ...message(text, "owner").entry!, model };
      await (await target.submit({ type: "write", entry }, ctx)).wait(ctx);
      return String(await harness.commit((tx) => tx.latestEntryId(target.id), ctx));
    },
    /** The owner says this in the main chat, and Zorro answers. */
    async say(text: string, answer: string) {
      faux.setResponses([fauxAssistantMessage(answer)]);
      await post("/send", { thread: "main", text });
      await zorro.main.waitForIdle(zorro.ctx);
    },
    facts: async () => (await native.active()).map(({ text }) => text).sort(),
    /** Everything in the Markdown files. */
    written: () =>
      readdirSync(home, { recursive: true, encoding: "utf8" })
        .filter((path) => path.endsWith(".md"))
        .map((path) => readFileSync(join(home, path), "utf8"))
        .join("\n"),
  };
}

for (const scope of ["everything", "the main chat", "a thread"])
  for (const resumed of [false, true])
    test(`pausing ${scope} ${resumed ? "and resuming " : ""}while the model reads keeps the batch out`, {
      timeout: 15_000,
    }, async (t) => {
      const f = await setup(t);
      const place = scope === "the main chat" ? "main" : await f.create();
      const paused = scope === "everything" ? undefined : place;
      const stamps = await f.write(place, "I collect stamps.");
      let chess = "";
      const resume = async () => {
        await f.write(place, "I am writing a novel.");
        await f.enable(true, paused);
        chess = await f.write(place, "I play chess.");
      };
      f.model.meanwhile = async () => {
        await f.enable(false, paused);
        if (resumed) await resume();
      };
      await f.learner.pass();
      // The model did read the message, and what it made of it was thrown away.
      assert.deepEqual(f.model.read, ["I collect stamps."]);
      assert.deepEqual(await f.native.all(), []);
      assert.doesNotMatch(f.written(), /stamps/);

      if (!resumed) {
        await f.learner.pass();
        assert.deepEqual(f.model.read, ["I collect stamps."]);
        await resume();
      }
      await f.learner.pass();
      await f.learner.pass();
      assert.deepEqual(f.model.read, ["I collect stamps.", "I play chess."]);
      assert.deepEqual(await f.facts(), ["I play chess."]);
      const [fact] = await f.native.all();
      assert.notEqual(chess, stamps);
      assert.equal(fact!.document_id, `chat-${chess}`);
      assert.deepEqual(fact!.evidence, [chess]);
      assert.doesNotMatch(f.written(), /stamps|novel/);
      assert.doesNotMatch(f.log.join("\n"), /could not/);
    });

test("pausing another chat, or turning on what is on, does not cost a batch", {
  timeout: 15_000,
}, async (t) => {
  const f = await setup(t);
  const thread = await f.create();
  await f.write("main", "I collect stamps.");
  await f.write(thread, "I am writing a novel.");
  f.model.meanwhile = async () => {
    await f.enable(false, thread);
    await f.enable(true, "main");
    await f.enable(true);
  };
  await f.learner.pass();
  assert.deepEqual(f.model.read, ["I collect stamps."]);
  assert.deepEqual(await f.facts(), ["I collect stamps."]);
  await f.enable(true, thread);
  await f.learner.pass();
  assert.deepEqual(await f.facts(), ["I collect stamps."]);
  assert.doesNotMatch(f.written(), /novel/);
});

test("a reply is learned with the question before it, also one from an earlier batch", {
  timeout: 15_000,
}, async (t) => {
  const batches: Evidence[][] = [];
  let meanwhile = async () => {};
  const f = await setup(t, {
    // Cites all it was given, Zorro's question too.
    extract: async (evidence) => {
      batches.push(evidence);
      await meanwhile();
      return [
        claim(
          evidence.map(({ text }) => text).join(" "),
          evidence.map(({ id }) => id),
        ),
      ];
    },
  });
  await f.say("Let us plan a visit to my sister.", "Good idea. Where does Ada live?");
  await f.learner.pass();
  const { upTo } = (await f.zorro.harness.snapshot(Learned, f.zorro.ctx))!;
  await f.write("main", "Lyon");
  await f.learner.pass();
  const [question, reply] = batches[1]!;
  assert.deepEqual([question!.speaker, reply!.speaker], ["assistant", "owner"]);
  assert.ok(Number(question!.id) <= upTo!);
  const learned = ["Let us plan a visit to my sister.", "Where does Ada live? Lyon"];
  assert.deepEqual(await f.facts(), learned);

  // The question is no way around a pause.
  await f.say("I want to call my brother.", "Sure. Where does Ben live?");
  await f.learner.pass();
  const before = await f.facts();
  assert.equal(before.length, 3);
  await f.write("main", "Porto");
  meanwhile = async () => {
    await f.enable(false);
    await f.enable(true);
  };
  await f.learner.pass();
  assert.deepEqual(
    batches[3]!.map(({ text }) => text),
    ["Where does Ben live?", "Porto"],
  );
  assert.deepEqual(await f.facts(), before);
  assert.doesNotMatch(f.written(), /Porto/);
});
