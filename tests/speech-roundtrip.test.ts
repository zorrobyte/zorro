/**
 * From a request in the chat to a recording under Podcasts, with the real speech, library and gallery plugins. The model
 * is scripted and Friday is a stand-in on a local port that answers with silence. No sound is played.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import gallery from "../plugins/gallery/index.ts";
import library, { MAX_FILE } from "../plugins/library/index.ts";
import { Index } from "../plugins/library/records.ts";
import speech from "../plugins/speech/index.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";
import { serve } from "../src/server.ts";

type App = Awaited<ReturnType<typeof openZorro>>;
type Entry = { id: string; title: string; type: string; ext: string; version: number; by: string };

const model = await import(new URL("../plugins/gallery/model.js", import.meta.url).href);
const TOKEN_ENV = "ZORRO_TEST_ROUNDTRIP_TOKEN";
const WORDS = "The heron waits by the pond.";

/** Silence, built by hand so that the plugin's own WAV code is not what checks it. */
function wav(seconds: number, rate = 24_000): Buffer {
  const sound = Buffer.alloc(Math.round(seconds * rate) * 2);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "latin1");
  header.writeUInt32LE(36 + sound.length, 4);
  header.write("WAVEfmt ", 8, "latin1");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "latin1");
  header.writeUInt32LE(sound.length, 40);
  return Buffer.concat([header, sound]);
}

type Answer = (request: Request) => Response | Promise<Response>;

/** Zorro in a home of its own. With `hooks.again` a tool call is repeated, as after a crash, and it runs in between. */
async function fixture(
  t: TestContext,
  answer: Answer = () => new Response(new Uint8Array(wav(65)), { headers: { "content-type": "audio/wav" } }),
) {
  const friday = { spoken: 0 };
  const server = await serve(0, (request) => {
    assert.equal(new URL(request.url).pathname, "/v1/tts");
    friday.spoken++;
    return answer(request);
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const home = mkdtempSync(join(tmpdir(), "zorro-roundtrip-"));
  process.env[TOKEN_ENV] = "test-token";

  const results: { text: string; failed: boolean }[] = [];
  const hooks: { again?: () => Promise<void> } = {};
  const watched: Plugin = async (zorro, options) => {
    const parts = await speech(zorro, options);
    const tools = parts.extension?.tools?.map((tool) => ({
      ...tool,
      execute: (async (...args) => {
        const call = async () => {
          const result = await tool.execute(...args);
          const part = result.output?.[0];
          assert.ok(part?.type === "text");
          results.push({ text: part.text, failed: result.isError === true });
          return result;
        };
        const first = await call();
        if (!hooks.again) return first;
        await hooks.again();
        return call();
      }) as typeof tool.execute,
    }));
    return { ...parts, extension: { ...parts.extension, tools } };
  };

  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const chosen = faux.getModel();
  const config: Config = {
    owner: "Owner",
    timezone: "UTC",
    // Nothing listens here: a request to Zorro's own address would fail.
    port: 1,
    model: `${chosen.provider}/${chosen.id}`,
    thinking: "off",
    providers: {},
    plugins: { speech: { url: `http://127.0.0.1:${address.port}`, tokenEnv: TOKEN_ENV } },
  };
  let app: App | undefined;
  t.after(async () => {
    await app?.close();
    server.close();
    server.closeAllConnections();
    delete process.env[TOKEN_ENV];
    rmSync(home, { recursive: true, force: true });
  });
  /** Starts, or restarts. */
  const open = async () => {
    await app?.close();
    app = await openZorro({
      config,
      home,
      models,
      persona: "test",
      plugins: { gallery, library, speech: watched },
    });
    const { recordings } = app.zorro.services;
    assert.ok(recordings);
    return { app, recordings };
  };
  const ask = async (app: App, title: string) => {
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("speech_narrate", { title, text: WORDS }), { stopReason: "toolUse" }),
      fauxAssistantMessage("Done."),
    ]);
    const { main, message, ctx } = app.zorro;
    return main.submit(message("Please narrate this.", "owner"), ctx);
  };
  const narrate = async (app: App, title: string) => {
    results.length = 0;
    const submission = await ask(app, title);
    assert.equal((await submission.wait(app.zorro.ctx)).status, "done");
    return [...results];
  };
  const disk = join(home, "library");
  const stored = () => (existsSync(disk) ? readdirSync(disk) : []);
  return { friday, hooks, open, ask, narrate, stored };
}

const get = async (app: App, path: string) => app.fetch(new Request(`http://localhost${path}`));
const post = async (app: App, path: string, body: unknown) => {
  const response = await app.fetch(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  assert.equal(response.status, 200, path);
};
const entries = async (app: App): Promise<Entry[]> => (await (await get(app, "/library")).json()).items;

test("a narrated text is kept by Zorro under Podcasts", { timeout: 30_000 }, async (t) => {
  const f = await fixture(t);
  let { app } = await f.open();
  const [result] = await f.narrate(app, "Heron");
  assert.ok(result && !result.failed, result?.text);
  assert.match(result.text, /1:05 long/);
  assert.equal(f.friday.spoken, 1);

  for (const restart of [false, true]) {
    if (restart) ({ app } = await f.open());
    const [item, ...others] = await entries(app);
    assert.deepEqual(others, []);
    assert.ok(item && result.text.includes(item.id));
    assert.deepEqual(
      [item.title, item.type, item.ext, item.version, item.by],
      ["Heron", "file", "wav", 1, "zorro"],
    );
    const shown = model.libraryItem(item);
    assert.equal(shown.kind, "podcasts");
    assert.equal(model.mediaType(shown.ext), "audio/wav");
    assert.deepEqual(model.choose([shown], { view: "podcasts" }), [shown]);
    const file = await get(app, shown.download);
    assert.match(file.headers.get("content-disposition") ?? "", /Heron\.wav/);
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), wav(65));
    assert.equal(f.stored().length, 1);
  }
});

test("a repeated call speaks nothing and undoes nothing", { timeout: 30_000 }, async (t) => {
  const f = await fixture(t);
  const { app } = await f.open();
  f.hooks.again = async () => {
    const [item] = await entries(app);
    await post(app, "/library/rename", { id: item!.id, title: "Our heron" });
  };
  const [first, second] = await f.narrate(app, "Heron");
  const [item] = await entries(app);
  assert.equal(item!.title, "Our heron");
  assert.equal(second!.text, first!.text.replace('"Heron"', '"Our heron"'));

  f.hooks.again = async () => {
    const newest = (await entries(app)).find(({ title }) => title === "Egret");
    await post(app, "/library/delete", { id: newest!.id });
  };
  const inTrash = await f.narrate(app, "Egret");
  assert.deepEqual(
    inTrash.map(({ failed }) => failed),
    [false, false],
  );
  assert.deepEqual(
    (await entries(app)).map(({ title }) => title),
    ["Our heron"],
  );
  assert.equal(f.friday.spoken, 2, "Once for each request");
  assert.equal(f.stored().length, 2);
});

test("a full library is noticed before anything is spoken", { timeout: 30_000 }, async (t) => {
  const f = await fixture(t);
  const { app, recordings } = await f.open();
  const request = { title: "Heron", requestId: "speech:test" };
  assert.equal(await recordings.check(request), undefined);
  assert.deepEqual(await entries(app), [], "Asking keeps nothing");

  await app.zorro.harness.commit(async (tx) => {
    const { items } = await tx.doc(Index);
    for (let n = 1; n <= 500; n++) {
      const id = n.toString(16).padStart(12, "0");
      items[id] = { id, title: id, type: "text", at: n, createdAt: n, version: 1, size: 1, by: "owner" };
    }
  }, app.zorro.ctx);
  const [result] = await f.narrate(app, "Heron");
  assert.equal(result!.failed, true);
  assert.match(result!.text, /could not be saved in the library\. The library is full/);
  assert.equal(f.friday.spoken, 0);
  assert.deepEqual(f.stored(), []);
});

test("the service keeps only whole speech with a usable title and request", async (t) => {
  const f = await fixture(t);
  const { app, recordings } = await f.open();
  const request = { title: "Heron", requestId: "speech:test" };
  const good = wav(0.25);
  const bad: Record<string, Buffer> = {
    empty: Buffer.alloc(0),
    text: Buffer.from("../../zorro.sqlite"),
    silent: wav(0),
    "another rate": wav(0.25, 16_000),
    "cut short": good.subarray(0, -2),
    "too large": Buffer.alloc(MAX_FILE + 1),
  };
  for (const [name, bytes] of Object.entries(bad))
    assert.ok("error" in (await recordings.save({ ...request, bytes })), name);
  for (const wrong of [{ title: " \n " }, { title: "x".repeat(201) }, { requestId: "" }]) {
    const unusable = { ...request, ...wrong };
    const checked = await recordings.check(unusable);
    assert.ok(checked && "error" in checked, JSON.stringify(wrong));
    assert.ok("error" in (await recordings.save({ ...unusable, bytes: good })), JSON.stringify(wrong));
  }
  assert.deepEqual(await entries(app), []);
  assert.deepEqual(f.stored(), []);

  // None of that is remembered, and a title is never a path.
  const saved = await recordings.save({ ...request, title: "../../heron", bytes: good });
  assert.ok(!("error" in saved));
  assert.deepEqual(saved, { id: saved.id, title: "../../heron", mimeType: "audio/wav", durationMs: 250 });
  assert.deepEqual(await recordings.check(request), saved);
  assert.deepEqual(await recordings.save({ ...request, bytes: wav(1) }), saved);
  assert.equal(f.stored().length, 1);
});

test("saves at the same moment with one request make one recording", async (t) => {
  const f = await fixture(t);
  const { app, recordings } = await f.open();
  const saved = await Promise.all(
    Array.from({ length: 6 }, (_, n) =>
      recordings.save({ title: "Heron", requestId: "speech:test", bytes: wav(1 + n) }),
    ),
  );
  for (const each of saved) assert.deepEqual(each, saved[0]);
  assert.equal((await entries(app)).length, 1);
  assert.equal(f.stored().length, 1);
});

test("stopping ends the speaking and keeps nothing", { timeout: 30_000 }, async (t) => {
  const reached = Promise.withResolvers<void>();
  const dropped = Promise.withResolvers<void>();
  const f = await fixture(t, async ({ signal }) => {
    reached.resolve();
    if (!signal.aborted)
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    dropped.resolve();
    return new Response();
  });
  const { app, recordings } = await f.open();
  await f.ask(app, "Heron");
  await reached.promise;
  await app.zorro.main.abort(app.zorro.ctx);
  await dropped.promise;

  // Stopped after the sound was made, but before it was recorded.
  const late = { title: "Heron", requestId: "speech:test", bytes: wav(1), signal: AbortSignal.abort() };
  assert.deepEqual(await recordings.save(late), { error: "Stopped." });
  assert.deepEqual(await entries(app), []);
  assert.deepEqual(f.stored(), []);
});
