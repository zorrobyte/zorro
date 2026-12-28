/**
 * `zorro.services.narration` of the real speech plugin, used directly and by the real podcasts plugin, with the real
 * library in a temporary home. Friday is a stand-in on a local port; `say` and Python are small stand-ins. No sound is
 * played and nothing leaves this machine.
 */
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import library from "../plugins/library/index.ts";
import { Index } from "../plugins/library/records.ts";
import podcasts from "../plugins/podcasts/index.ts";
import { MAX_TEXT, SpeechError } from "../plugins/speech/friday.ts";
import { createSpeech } from "../plugins/speech/index.ts";
import type { System } from "../plugins/speech/local.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";
import { serve } from "../src/server.ts";

type App = Awaited<ReturnType<typeof openZorro>>;
/** What an engine was asked to say, in its own terms. */
type Spoken = { text: string; voice: string | undefined; rate: number | undefined };
type Engine = {
  options: Record<string, unknown>;
  system?: System;
  spoken(): Spoken[];
  /** A voice id, and how the engine is told of it. */
  voice: { id: string; name: string };
  /** The slowest and the fastest speed, as the engine is told of them. */
  rates: [number, number];
  /** Makes it unable to work, for the reason given. */
  spoil(): void;
  reason: RegExp;
};

const TOKEN_ENV = "ZORRO_TEST_NARRATION_TOKEN";
const WORDS = "The heron waits by the pond.";
const EPISODE = { requestId: "episode-1", title: "Heron", text: WORDS };
const LIMIT = { timeout: 30_000 };

/** A tenth of a second of silence, built by hand so that the plugin's own WAV code is not what checks it. */
const SOUND = (() => {
  const samples = Buffer.alloc(4_800);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "latin1");
  header.writeUInt32LE(36 + samples.length, 4);
  header.write("WAVEfmt ", 8, "latin1");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(24_000, 24);
  header.writeUInt32LE(48_000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "latin1");
  header.writeUInt32LE(samples.length, 40);
  return Buffer.concat([header, samples]);
})();
const sound = () => new Response(new Uint8Array(SOUND), { headers: { "content-type": "audio/wav" } });

async function friday(
  t: TestContext,
  speak: (request: Request) => Response | Promise<Response> = sound,
): Promise<Engine> {
  const spoken: Spoken[] = [];
  let engines = "real";
  const server = await serve(0, async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname === "/health") return Response.json({ ok: true, engines });
    if (pathname === "/v1/voices")
      return Response.json({ voices: [{ id: "af_heart", name: "Heart" }], default: "af_heart" });
    assert.equal(pathname, "/v1/tts");
    const { text, voice, speed } = await request.json();
    spoken.push({ text, voice, rate: speed });
    return speak(request);
  });
  process.env[TOKEN_ENV] = "test-token";
  t.after(() => {
    delete process.env[TOKEN_ENV];
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    options: { url: `http://127.0.0.1:${address.port}`, tokenEnv: TOKEN_ENV },
    spoken: () => [...spoken],
    voice: { id: "af_heart", name: "af_heart" },
    rates: [0.5, 2],
    spoil: () => {
      engines = "test";
    },
    reason: /test engines/,
  };
}

async function mac(t: TestContext): Promise<Engine> {
  const root = mkdtempSync(join(tmpdir(), "zorro-narration-mac-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const log = join(root, "spoken.jsonl");
  const program = (name: string, body: string) => {
    const path = join(root, name);
    writeFileSync(
      path,
      `#!${process.execPath}\nconst fs = require("node:fs");\nconst args = process.argv.slice(2);\n${body}`,
      { mode: 0o755 },
    );
    return path;
  };
  const say = program(
    "say",
    `if (args.join(" ") === "-v ?") process.stdout.write("Samantha   en_US    # Hello!\\n");
else {
  const after = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
  const text = fs.readFileSync(0, "utf8");
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ text, voice: after("-v"), rate: after("-r") }) + "\\n");
  fs.writeFileSync(after("-o"), Buffer.from("${SOUND.toString("base64")}", "base64"));
}
`,
  );
  const python = program("python", `process.stdout.write(JSON.stringify({ ready: true }));\n`);
  const model = join(root, "model");
  mkdirSync(model);
  const turbo = { n_mels: 128, n_vocab: 51_866, n_audio_layer: 32, n_text_layer: 4 };
  writeFileSync(join(model, "config.json"), JSON.stringify(turbo));
  writeFileSync(join(model, "weights.safetensors"), "weights");
  return {
    options: { engine: "mac", enabled: true, python, model },
    system: { platform: "darwin", say },
    spoken: () =>
      (existsSync(log) ? readFileSync(log, "utf8").split("\n") : []).filter(Boolean).map((line) => {
        const { text, voice, rate } = JSON.parse(line);
        return { text, voice, rate: rate === undefined ? undefined : Number(rate) };
      }),
    voice: { id: "samantha_en_us", name: "Samantha" },
    // Words a minute, where 175 are normal.
    rates: [88, 350],
    spoil: () => rmSync(python),
    reason: /speech\.python/,
  };
}

const ENGINES: [string, (t: TestContext) => Promise<Engine>][] = [
  ["Friday", (t) => friday(t)],
  ["the Mac", mac],
];

/** Zorro with the real plugins, in the order in which it loads them. */
function fixture(
  t: TestContext,
  { options, system }: Pick<Engine, "options" | "system">,
  withLibrary = true,
) {
  const home = mkdtempSync(join(tmpdir(), "zorro-narration-"));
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
    plugins: { speech: options },
  };
  const speech: Plugin = (zorro, given) => createSpeech(zorro, given, system);
  let app: App | undefined;
  t.after(async () => {
    await app?.close();
    rmSync(home, { recursive: true, force: true });
  });
  /** Starts, or restarts. */
  const open = async () => {
    await app?.close();
    const plugins: Record<string, Plugin> = { ...(withLibrary ? { library } : {}), podcasts, speech };
    app = await openZorro({ config, home, models, persona: "test", plugins });
    const { narration } = app.zorro.services;
    assert.ok(narration);
    return { app, narration };
  };
  /** The model calls speech_narrate after a message from this source. */
  const narrate = async ({ zorro }: App, source: string) => {
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("speech_narrate", { title: "Heron", text: WORDS }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("Done."),
    ]);
    const submission = await zorro.main.submit(zorro.message("Please narrate this.", source), zorro.ctx);
    assert.equal((await submission.wait(zorro.ctx)).status, "done");
  };
  const disk = join(home, "library");
  const stored = () => (existsSync(disk) ? readdirSync(disk).length : 0);
  return { open, narrate, stored };
}

const post = async (app: App, body: unknown) =>
  app.fetch(
    new Request("http://localhost/podcasts/record", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
const status = async (app: App) => (await app.fetch(new Request("http://localhost/podcasts/status"))).json();
/** The request ids in the library, without the mark that the library puts before those of plugins. */
const requests = async ({ zorro }: App) =>
  Object.values((await zorro.harness.snapshot(Index, zorro.ctx))?.items ?? {}).map(({ requestId }) => {
    assert.ok(requestId !== undefined, "An artifact without a request id");
    assert.ok(requestId.startsWith("service:"), requestId);
    return requestId.slice("service:".length);
  });
const never = () => new AbortController().signal;
const failure = (code: number, message: RegExp) => (error: unknown) => {
  assert.ok(error instanceof SpeechError, String(error));
  assert.equal(error.status, code, error.message);
  assert.match(error.message, message);
  return true;
};

for (const [name, start] of ENGINES) {
  test(`a podcast is spoken by ${name} into the library, once`, LIMIT, async (t) => {
    const engine = await start(t);
    const f = fixture(t, engine);
    let { app } = await f.open();
    assert.deepEqual(await status(app), { ready: true });
    assert.deepEqual(engine.spoken(), [], "Asking says nothing");
    assert.deepEqual(await requests(app), [], "Asking keeps nothing");

    const response = await post(app, { ...EPISODE, voice: engine.voice.id, speed: 2 });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    const { recording } = body;
    assert.deepEqual(recording, {
      id: recording.id,
      title: "Heron",
      mimeType: "audio/wav",
      durationMs: 100,
    });
    assert.deepEqual(engine.spoken(), [{ text: WORDS, voice: engine.voice.name, rate: engine.rates[1] }]);
    const file = await app.fetch(new Request(`http://localhost/library/file?id=${recording.id}`));
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), SOUND);

    ({ app } = await f.open());
    const again = await post(app, { ...EPISODE, voice: engine.voice.id, speed: 2 });
    assert.deepEqual(await again.json(), { recording });
    assert.equal(engine.spoken().length, 1);
    assert.equal(f.stored(), 1);
  });

  test(`${name}: one request id is one recording, apart from those of the tool`, LIMIT, async (t) => {
    const engine = await start(t);
    const f = fixture(t, engine);
    let { app, narration } = await f.open();
    await f.narrate(app, "owner");
    const [ofTool, ...none] = await requests(app);
    assert.deepEqual(none, []);
    assert.match(ofTool ?? "", /^speech:./);

    // Even the very id of the tool call means something else here.
    const input = { title: "Egret", text: "The egret waits.", requestId: ofTool! };
    const made = await narration.record(input, never());
    assert.equal(made.title, "Egret");
    assert.deepEqual((await requests(app)).sort(), [`narration:${ofTool}`, ofTool].sort());
    assert.equal(engine.spoken().length, 2);

    // The library itself remembers it, also when the caller does not and everything was restarted.
    assert.deepEqual(await narration.record(input, never()), made);
    ({ app, narration } = await f.open());
    assert.deepEqual(await narration.record(input, never()), made);
    assert.equal(engine.spoken().length, 2);
    assert.equal(f.stored(), 2);

    // The service opens no way around the rule for the tool.
    t.mock.method(console, "log", () => {});
    await f.narrate(app, "schedule");
    assert.equal(engine.spoken().length, 2);
    assert.equal((await requests(app)).length, 2);
  });

  test(`${name}: input out of bounds is refused before anything is spoken`, LIMIT, async (t) => {
    const engine = await start(t);
    const f = fixture(t, engine);
    const { app, narration } = await f.open();
    type Wrong = [number, RegExp, Partial<Parameters<typeof narration.record>[0]>];
    const wrong: Wrong[] = [
      ...[0.49, 2.01, -1, Number.NaN, Number.POSITIVE_INFINITY].map(
        (speed): Wrong => [400, /speed/, { speed }],
      ),
      [400, /voice/, { voice: "../voice.pt" }],
      [400, /voice/, { voice: "x".repeat(65) }],
      [400, /text/, { text: " \n " }],
      [400, /plain text/, { text: "a\u0000b" }],
      [413, /at most/, { text: "x".repeat(MAX_TEXT + 1) }],
      [400, /title/, { title: " \n " }],
      [400, /title/, { title: "x".repeat(151) }],
      [400, /request id/, { requestId: "" }],
      [400, /request id/, { requestId: "x".repeat(91) }],
    ];
    for (const [code, message, change] of wrong)
      await assert.rejects(narration.record({ ...EPISODE, ...change }, never()), failure(code, message));
    assert.deepEqual(engine.spoken(), []);
    assert.deepEqual(await requests(app), []);

    // The bounds themselves are fine.
    const [slow, fast] = engine.rates;
    const longest = { title: "x".repeat(150), text: "x".repeat(MAX_TEXT), requestId: "x".repeat(90) };
    await narration.record({ ...longest, speed: 0.5 }, never());
    await narration.record({ ...EPISODE, speed: 2 }, never());
    assert.deepEqual(engine.spoken(), [
      { text: longest.text, voice: undefined, rate: slow },
      { text: WORDS, voice: undefined, rate: fast },
    ]);
  });

  test(`${name}: what is in the way is told`, LIMIT, async (t) => {
    t.mock.method(console, "log", () => {});
    const engine = await start(t);
    const f = fixture(t, engine);
    const { app, narration } = await f.open();
    const { zorro } = app;

    await zorro.harness.commit(async (tx) => {
      const { items } = await tx.doc(Index);
      for (let n = 1; n <= 500; n++) {
        const id = n.toString(16).padStart(12, "0");
        items[id] = { id, title: id, type: "text", at: n, createdAt: n, version: 1, size: 1, by: "owner" };
      }
    }, zorro.ctx);
    const full = await status(app);
    assert.equal(full.ready, false);
    assert.match(full.reason, /library is full/);
    const refused = await post(app, EPISODE);
    assert.equal(refused.status, 500);
    assert.match((await refused.json()).error, /could not be saved.*library is full/);
    await zorro.harness.commit(async (tx) => {
      const { items } = await tx.doc(Index);
      for (const id of Object.keys(items)) delete items[id];
    }, zorro.ctx);
    assert.deepEqual(await status(app), { ready: true });

    const { recordings } = zorro.services;
    assert.ok(recordings);
    const fault = t.mock.method(recordings, "check", async () => {
      throw new Error("The disk is gone");
    });
    assert.deepEqual(await status(app), { ready: false, reason: "The library could not be checked." });
    await assert.rejects(
      narration.record(EPISODE, never()),
      failure(500, /^The recording could not be saved in the library\.$/),
    );
    fault.mock.restore();

    engine.spoil();
    const spoiled = await status(app);
    assert.equal(spoiled.ready, false);
    assert.match(spoiled.reason, engine.reason);
    assert.deepEqual(engine.spoken(), []);
  });

  test(`${name}: without a library nothing is spoken`, LIMIT, async (t) => {
    t.mock.method(console, "log", () => {});
    const engine = await start(t);
    const { app } = await fixture(t, engine, false).open();
    const reason = "The library is not available to keep a recording.";
    assert.deepEqual(await status(app), { ready: false, reason });
    const response = await post(app, EPISODE);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: reason });
    assert.deepEqual(engine.spoken(), []);
  });
}

test("speech that is off says why", LIMIT, async (t) => {
  t.mock.method(console, "log", () => {});
  const { options, system } = await mac(t);
  assert.ok(system);
  const cases: [Pick<Engine, "options" | "system">, RegExp][] = [
    [{ options: {} }, /not set up/],
    [{ options: { ...options, enabled: false }, system }, /switched off/],
    [{ options: { ...options, enabled: undefined }, system }, /speech\.enabled/],
    [{ options, system: { ...system, platform: "linux" } }, /macOS/],
  ];
  for (const [settings, reason] of cases) {
    const f = fixture(t, settings);
    const { app } = await f.open();
    const found = await status(app);
    assert.equal(found.ready, false);
    assert.match(found.reason, reason);
    const response = await post(app, EPISODE);
    assert.equal(response.status, 503);
    assert.match((await response.json()).error, reason);
    assert.equal(f.stored(), 0);
  }
});

test("leaving and stopping end the speaking and keep nothing", LIMIT, async (t) => {
  const calls: { reached: () => void; dropped: () => void }[] = [];
  let hang = true;
  const engine = await friday(t, async ({ signal }) => {
    if (!hang) return sound();
    const call = calls.shift();
    assert.ok(call);
    call.reached();
    if (!signal.aborted)
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    call.dropped();
    return new Response();
  });
  const f = fixture(t, engine);
  let { app, narration } = await f.open();
  for (const how of ["leave", "stop"]) {
    const reached = Promise.withResolvers<void>();
    const dropped = Promise.withResolvers<void>();
    calls.push({ reached: reached.resolve, dropped: dropped.resolve });
    const caller = new AbortController();
    const refused = assert.rejects(narration.record(EPISODE, caller.signal), failure(499, /Stopped/));
    await reached.promise;
    if (how === "leave") caller.abort();
    else ({ app, narration } = await f.open());
    await refused;
    await dropped.promise;
    assert.deepEqual(await requests(app), [], how);
    assert.equal(f.stored(), 0, how);
  }

  // The same request can be tried again.
  hang = false;
  assert.equal((await narration.record(EPISODE, never())).title, "Heron");
  assert.deepEqual(await requests(app), ["narration:episode-1"]);
});
