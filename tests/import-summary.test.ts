import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { MAX_FILE } from "../plugins/importer/file.ts";
import { importerWith } from "../plugins/importer/index.ts";
import { type Excerpt, MAX_MESSAGE, MAX_MESSAGES } from "../plugins/importer/select.ts";
import { readPart, summarize } from "../plugins/importer/summary.ts";
import type { Ask } from "../plugins/memory/claims.ts";
import { createAsker } from "../plugins/memory/model.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";

const AT = Date.parse("2025-03-14T10:00:00Z");
const EXPORT = JSON.stringify([
  {
    name: "Moving",
    chat_messages: [
      { sender: "human", text: "I live in Lyon.", created_at: new Date(AT).toISOString() },
      { sender: "assistant", text: "You must love golf." },
      { sender: "human", text: "My password is hunter22" },
    ],
  },
]);

const claim = (text: string, quote: string, more: object = {}) => ({
  text,
  kind: "fact",
  salience: "normal",
  confidence: 0.9,
  quote,
  evidence: ["1"],
  ...more,
});

/** A model that proposes these claims and then confirms whatever it is asked to review. */
function modelWith(...claims: object[]) {
  const inputs: unknown[] = [];
  const ask: Ask = async (_purpose, input) => {
    inputs.push(input);
    const { claims: numbered } = input as { claims?: { claim: number }[] };
    if (!numbered) return { claims, more: false };
    return { verdicts: numbered.map((entry) => ({ claim: entry.claim, verdict: "ok" })), missed: [] };
  };
  return { ask, inputs };
}
const run = (part: Excerpt[], ...claims: object[]) =>
  summarize(part, modelWith(...claims).ask, new AbortController().signal);

test("facts come with the owner's words, and invented quotes are dropped", async () => {
  const part = [{ text: "I live in Lyon.", chat: "Moving", at: AT }];
  const { found, dropped } = await run(
    part,
    claim("The owner lives in Lyon.", "I live in Lyon"),
    claim("The owner plays golf.", "I play golf"),
  );
  assert.deepEqual(found, [
    { text: "The owner lives in Lyon.", source: { quote: "I live in Lyon", chat: "Moving", at: AT } },
  ]);
  assert.equal(dropped, 0);
});

test("facts that are over, and dates nobody wrote, are left out", async () => {
  const text = "I fly to Rome. I moved here in March 2019.";
  const over = claim("The owner is in Rome until 2025-04-01.", "I fly to Rome", { validUntil: "2025-04-01" });
  assert.deepEqual(await run([{ text, chat: "Trips", at: AT }], over), { found: [], dropped: 1 });

  // Without a time for the message, only dates in its words count.
  const undated = await run(
    [{ text, chat: "Trips" }],
    claim("The owner flies to Rome on 5 June 2026.", "I fly to Rome"),
    claim("The owner moved in March 2019.", "I moved here in March 2019"),
  );
  assert.deepEqual(
    undated.found.map((fact) => fact.text),
    ["The owner moved in March 2019."],
  );
  assert.equal(undated.dropped, 1);
});

test("only a part of the size the page was given is taken", () => {
  const entry = { text: "I like tea.", chat: "Tea", at: AT };
  assert.deepEqual(readPart([{ ...entry, speaker: "assistant" }]), [entry]);
  for (const value of [
    undefined,
    [],
    "I like tea.",
    [null],
    [{ ...entry, text: " " }],
    [{ ...entry, chat: 1 }],
    [{ ...entry, at: "2025" }],
    [{ ...entry, at: Number.MAX_VALUE }],
    [{ ...entry, text: "x".repeat(MAX_MESSAGE + 1) }],
    Array.from({ length: MAX_MESSAGES + 1 }, () => entry),
    Array.from({ length: 4 }, () => ({ ...entry, text: "x".repeat(MAX_MESSAGE) })),
  ])
    assert.equal(readPart(value), undefined);
});

async function fixture(t: TestContext, ask?: Ask) {
  const faux = fauxProvider({ models: [{ id: "one" }, { id: "two" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const { provider, id } = faux.getModel();
  const home = mkdtempSync(join(tmpdir(), "zorro-import-summary-"));
  const config: Config = {
    owner: "Owner",
    timezone: "UTC",
    port: 7800,
    model: `${provider}/${id}`,
    thinking: "off",
    providers: {},
    plugins: {},
  };
  let app: Awaited<ReturnType<typeof openZorro>> | undefined;
  t.after(async () => {
    await app?.close();
    rmSync(home, { recursive: true, force: true });
  });
  const importer = importerWith((zorro) => ask ?? createAsker(zorro, { models }));
  app = await openZorro({ config, home, models, persona: "test", plugins: { importer } });
  const { zorro, fetch } = app;
  const post = async (path: string, body: BodyInit, headers: Record<string, string> = {}) => {
    const response = await fetch(
      new Request(`http://localhost/import-memory/${path}`, { method: "POST", body, headers }),
    );
    return { code: response.status, ...((await response.json()) as Record<string, unknown>) } as {
      code: number;
      error?: string;
      kind?: string;
      model?: string;
      parts?: Excerpt[][];
      skipped?: unknown;
      items?: { text: string; status: string }[];
    };
  };
  return {
    faux,
    home,
    zorro,
    model: config.model,
    upload: (body: BodyInit, headers?: Record<string, string>) => post("upload", body, headers),
    summarize: (body: unknown) =>
      post("summarize", JSON.stringify(body), { "content-type": "application/json" }),
  };
}

test("an upload asks no model and leaves nothing on disk", { timeout: 15_000 }, async (t) => {
  const f = await fixture(t);
  const read = await f.upload(EXPORT);
  assert.deepEqual([read.code, read.kind, read.model], [200, "chats", f.model]);
  assert.deepEqual(read.parts, [[{ text: "I live in Lyon.", chat: "Moving", at: AT }]]);
  assert.deepEqual(read.skipped, { secret: 1, private: 0, long: 0, quoted: 0 });
  assert.equal(f.faux.state.callCount, 0);
  const kept = readdirSync(f.home, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => readFileSync(join(entry.parentPath, entry.name), "latin1"))
    .join("\n");
  assert.doesNotMatch(kept, /I live in Lyon|hunter22/);

  assert.equal((await f.upload("- I like tea.")).kind, "facts");
  assert.equal((await f.upload("")).code, 400);
  assert.equal((await f.upload('{"some": "settings"}')).code, 422);
  assert.equal((await f.upload("x", { "content-length": String(MAX_FILE + 1) })).code, 413);
});

test("a body that lies about its length is cut off at the limit", { timeout: 30_000 }, async (t) => {
  const f = await fixture(t);
  const chunk = new Uint8Array(8 * 1024 * 1024).fill(32);
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      sent += chunk.length;
      controller.enqueue(chunk);
    },
  });
  const request = new Request("http://localhost/import-memory/upload", {
    method: "POST",
    body,
    duplex: "half",
  } as RequestInit);
  const app = importerWith(() => modelWith().ask)(f.zorro, {});
  const response = await (await app).routes!["POST /import-memory/upload"]!(request);
  assert.equal(response.status, 413);
  assert.ok(sent <= MAX_FILE + 3 * chunk.length);
});

test("the configured model is asked once the owner asks, about their words only", {
  timeout: 15_000,
}, async (t) => {
  const f = await fixture(t);
  const requests: string[] = [];
  const reply = (value: unknown) => (context: unknown) => {
    requests.push(JSON.stringify(context));
    return fauxAssistantMessage(JSON.stringify(value));
  };
  f.faux.setResponses([
    reply({ claims: [claim("The owner lives in Lyon.", "I live in Lyon")], more: false }),
    reply({ verdicts: [{ claim: 1, verdict: "ok" }], missed: [] }),
  ]);
  const [messages] = (await f.upload(EXPORT)).parts!;
  const result = await f.summarize({ messages, model: f.model });
  assert.equal(result.code, 200, result.error);
  assert.deepEqual(
    result.items!.map(({ text, status }) => [text, status]),
    [["The owner lives in Lyon.", "new"]],
  );
  assert.equal(requests.length, 2);
  assert.match(requests[0]!, /I live in Lyon/);
  assert.doesNotMatch(requests.join("\n"), /golf|hunter22/);
});

test("nothing is sent to a model the owner was not shown, or without a proper part", {
  timeout: 15_000,
}, async (t) => {
  const { ask, inputs } = modelWith();
  const f = await fixture(t, ask);
  const messages = [{ text: "I live in Lyon.", chat: "Moving" }];
  const { main, ctx } = f.zorro;
  const { model } = await main.agent(ctx);
  await main.configure({ model: { provider: model!.provider, modelId: "two" } }, ctx);
  const changed = await f.summarize({ messages, model: f.model });
  assert.deepEqual([changed.code, changed.model], [409, `${model!.provider}/two`]);
  assert.equal((await f.summarize({ messages })).code, 409);
  assert.equal((await f.summarize({ messages: [], model: changed.model })).code, 400);
  assert.deepEqual(inputs, []);
  assert.equal((await f.summarize({ messages, model: changed.model })).code, 200);
});

test("a failing model is reported without its words, and only one summary runs at a time", {
  timeout: 15_000,
}, async (t) => {
  const asked = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<unknown>();
  const f = await fixture(t, () => {
    asked.resolve();
    return answer.promise;
  });
  const logs = t.mock.method(f.zorro, "log", () => {});
  const body = { messages: [{ text: "I live in Lyon.", chat: "Moving" }], model: f.model };
  const first = f.summarize(body);
  await asked.promise;
  assert.equal((await f.summarize(body)).code, 409);
  answer.reject(new Error("Quoting: I live in Lyon."));
  const failed = await first;
  assert.equal(failed.code, 502);
  assert.match(failed.error!, /Nothing was saved/);
  const logged = JSON.stringify(logs.mock.calls.map((call) => call.arguments));
  assert.match(logged, /importer/);
  assert.doesNotMatch(logged + failed.error, /Lyon/);
});
