/** The speech plugin against a stand-in for Friday on a local port. No sound is played, recorded or recognised. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import library from "../plugins/library/index.ts";
import type { Recordings } from "../plugins/library/service.ts";
import speech from "../plugins/speech/index.ts";
import { MAX_PCM } from "../plugins/speech/wav.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin, Zorro } from "../src/plugin.ts";
import { serve } from "../src/server.ts";

const TOKEN_ENV = "ZORRO_TEST_SPEECH_TOKEN";
const TOKEN = "test-token-that-stays-private";
const WORDS = "The heron waits by the pond.";

type Asked = {
  method: string;
  path: string;
  type: string | null;
  authorization: string | null;
  body: Buffer;
};
type Answer = (request: Request) => Response | Promise<Response>;

/** Built by hand, so the plugin's own WAV code is not what checks it. */
function wav(samples: number, { rate = 24_000, channels = 1, bits = 16 } = {}): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "latin1");
  header.writeUInt32LE(36 + samples * 2, 4);
  header.write("WAVEfmt ", 8, "latin1");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE((rate * channels * bits) / 8, 28);
  header.writeUInt16LE((channels * bits) / 8, 32);
  header.writeUInt16LE(bits, 34);
  header.write("data", 36, "latin1");
  header.writeUInt32LE(samples * 2, 40);
  return Buffer.concat([header, Buffer.alloc(samples * 2, 7)]);
}
const sound = (bytes: Buffer) =>
  new Response(new Uint8Array(bytes), { headers: { "content-type": "audio/wav" } });

async function listening(t: TestContext, handler: Answer) {
  const server: Server = await serve(0, handler);
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return address.port;
}

/** Friday as its API describes it. A test replaces the answers it is about. */
async function stubFriday(t: TestContext, answers: Record<string, Answer> = {}) {
  const asked: Asked[] = [];
  const usual: Record<string, Answer> = {
    "GET /health": () => Response.json({ ok: true, version: "1", engines: "real", slots: [] }),
    "GET /v1/voices": () =>
      Response.json({
        voices: [
          { id: "af_heart", name: "Heart", lang: "en-us", gender: "female", description: "Warm" },
          { id: "../../secret.pt", name: "Path" },
          null,
        ],
        default: "af_heart",
      }),
    "POST /v1/stt": () =>
      Response.json({ text: WORDS, language: "en", segments: [], duration_ms: 1000, latency_ms: 5 }),
    "POST /v1/tts": () => sound(wav(240)),
  };
  const port = await listening(t, async (request) => {
    const { pathname, search } = new URL(request.url);
    const { method, headers } = request;
    asked.push({
      method,
      path: pathname + search,
      type: headers.get("content-type"),
      authorization: headers.get("authorization"),
      body: Buffer.from(await request.arrayBuffer()),
    });
    if (pathname !== "/health" && headers.get("authorization") !== `Bearer ${TOKEN}`)
      return Response.json({ detail: "unauthorized" }, { status: 401 });
    const answer = answers[`${method} ${pathname}`] ?? usual[`${method} ${pathname}`];
    return answer ? answer(request) : new Response("Not found", { status: 404 });
  });
  return { asked, url: `http://127.0.0.1:${port}` };
}

/** Sets the variable with the token until the test ends; undefined removes it. */
function setToken(t: TestContext, value: string | undefined) {
  const apply = (token: string | undefined) => {
    if (token === undefined) delete process.env[TOKEN_ENV];
    else process.env[TOKEN_ENV] = token;
  };
  const before = process.env[TOKEN_ENV];
  t.after(() => apply(before));
  apply(value);
}

async function open(
  t: TestContext,
  options: Record<string, unknown>,
  plugins: Record<string, Plugin> = { speech },
) {
  const home = mkdtempSync(join(tmpdir(), "zorro-speech-"));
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
    plugins: { speech: options },
  };
  const app = await openZorro({ config, home, models, persona: "test", plugins });
  t.after(async () => {
    await app.close();
    rmSync(home, { recursive: true, force: true });
  });
  const get = async (path: string) => app.fetch(new Request(`http://localhost${path}`));
  const post = async (path: string, type: string, body: string | Buffer, signal?: AbortSignal) =>
    app.fetch(
      new Request(`http://localhost${path}`, {
        method: "POST",
        headers: { "content-type": type },
        body: typeof body === "string" ? body : new Uint8Array(body),
        signal,
      }),
    );
  const hear = (body: Buffer, query = "", signal?: AbortSignal) =>
    post(`/speech/stt${query}`, "application/octet-stream", body, signal);
  const speak = (body: unknown, signal?: AbortSignal) =>
    post("/speech/tts", "application/json", JSON.stringify(body), signal);
  return { app, config, faux, get, post, hear, speak };
}

/** Zorro connected to a stand-in with these answers. */
async function connected(t: TestContext, answers: Record<string, Answer> = {}) {
  setToken(t, TOKEN);
  const { asked, url } = await stubFriday(t, answers);
  return { ...(await open(t, { url, tokenEnv: TOKEN_ENV })), asked };
}

const zorroStub = { config: { owner: "Owner", plugins: {} } } as unknown as Zorro;

test("speech is off until it is configured, and then asks nobody", async (t) => {
  setToken(t, undefined);
  const outside = t.mock.method(globalThis, "fetch", async () => assert.fail("Something was fetched"));
  for (const [options, detail] of [
    [{}, /not set up/],
    [{ url: "http://127.0.0.1:7740" }, /both/],
    [{ tokenEnv: TOKEN_ENV }, /both/],
    [{ url: "http://127.0.0.1:7740", tokenEnv: TOKEN_ENV }, new RegExp(TOKEN_ENV)],
  ] as const) {
    const { get, hear, speak } = await open(t, options);
    const status = await get("/speech/status");
    assert.equal(status.status, 200);
    const body = await status.json();
    assert.equal(body.enabled, false);
    assert.equal(body.ready, false);
    assert.match(body.detail, detail);
    const voices = await get("/speech/voices");
    assert.equal(voices.status, 200);
    assert.deepEqual(await voices.json(), { enabled: false, voices: [] });
    assert.equal((await hear(Buffer.alloc(2))).status, 503);
    assert.equal((await speak({ text: "Hi" })).status, 503);
  }
  assert.equal(outside.mock.callCount(), 0);
  const parts = await speech(zorroStub, {});
  assert.equal(parts.extension, undefined);
});

test("settings that can never work stop the start", (t) => {
  setToken(t, TOKEN);
  const refused: [Record<string, unknown>, RegExp][] = [
    [{ url: "ftp://127.0.0.1" }, /HTTP or HTTPS/],
    [{ url: 7740 }, /HTTP or HTTPS/],
    [{ url: "http://user:pass@127.0.0.1:7740" }, /without credentials/],
    [{ url: "http://127.0.0.1:7740/v1" }, /only the server/],
    [{ url: "http://127.0.0.1:7740/?token=x" }, /only the server/],
    [{ url: "http://192.168.1.20:7740" }, /HTTPS/],
    [{ url: "http://127.0.0.1.example.com" }, /HTTPS/],
    [{ url: "http://127.0.0.1:7740", tokenEnv: "not a name" }, /environment variable/],
  ];
  for (const [options, reason] of refused)
    assert.throws(() => speech(zorroStub, { tokenEnv: TOKEN_ENV, ...options }), reason);
  for (const url of ["http://localhost:7740", "http://[::1]:7740", "https://voice.example.com"])
    assert.ok(speech(zorroStub, { url, tokenEnv: TOKEN_ENV }), url);
});

test("a token that cannot be sent leaves speech off without quoting it", async (t) => {
  setToken(t, "bad\u00e9token");
  const { get } = await open(t, { url: "http://127.0.0.1:7740", tokenEnv: TOKEN_ENV });
  const text = await (await get("/speech/status")).text();
  assert.equal(JSON.parse(text).enabled, false);
  assert.ok(!text.includes("bad"));
});

test("status tells whether the service can be used now", async (t) => {
  await t.test("ready", async (t) => {
    const { get, asked } = await connected(t);
    const { enabled, ready } = await (await get("/speech/status")).json();
    assert.deepEqual([enabled, ready], [true, true]);
    assert.deepEqual(
      asked.map(({ method, path }) => `${method} ${path}`),
      ["GET /health", "GET /v1/voices"],
    );
  });
  await t.test("test engines", async (t) => {
    const { get } = await connected(t, {
      "GET /health": () => Response.json({ ok: true, engines: "mock" }),
    });
    const status = await (await get("/speech/status")).json();
    assert.deepEqual([status.enabled, status.ready], [true, false]);
    assert.match(status.detail, /test engines/);
  });
  await t.test("wrong token", async (t) => {
    const { url } = await stubFriday(t);
    setToken(t, "another-token");
    const { get } = await open(t, { url, tokenEnv: TOKEN_ENV });
    const text = await (await get("/speech/status")).text();
    const status = JSON.parse(text);
    assert.deepEqual([status.enabled, status.ready], [true, false]);
    assert.match(status.detail, /refused the token/);
    assert.ok(!text.includes("another-token"));
  });
  await t.test("not running", async (t) => {
    setToken(t, TOKEN);
    const server = await serve(0, () => new Response());
    const address = server.address();
    assert.ok(address && typeof address === "object");
    await new Promise((resolve) => server.close(resolve));
    const { get } = await open(t, { url: `http://127.0.0.1:${address.port}`, tokenEnv: TOKEN_ENV });
    const response = await get("/speech/status");
    assert.equal(response.status, 200);
    const status = await response.json();
    assert.deepEqual([status.enabled, status.ready], [true, false]);
    assert.match(status.detail, /could not be reached/);
    assert.equal((await get("/speech/voices")).status, 502);
  });
});

test("voices are listed with the fields a page needs, and only with usable ids", async (t) => {
  const { get } = await connected(t);
  const response = await get("/speech/voices");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), {
    enabled: true,
    voices: [{ id: "af_heart", name: "Heart", lang: "en-us", gender: "female" }],
    default: "af_heart",
  });
});

test("raw samples reach the service unchanged, as a WAV it cannot mistake", async (t) => {
  const { hear, asked } = await connected(t);
  // These two bytes also start an MP3 frame.
  const pcm = Buffer.from([0xff, 0xfb, 0x01, 0x80, 0x00, 0x7f]);
  const response = await hear(pcm, "?language=en-US");
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { text: WORDS, language: "en", durationMs: 1000 });
  assert.equal(asked.length, 1);
  const { path, type, authorization, body } = asked[0]!;
  assert.equal(path, "/v1/stt?language=en");
  assert.equal(type, "audio/wav");
  assert.equal(authorization, `Bearer ${TOKEN}`);
  assert.equal(body.toString("latin1", 0, 4), "RIFF");
  assert.equal(body.readUInt32LE(4), body.length - 8);
  assert.equal(body.toString("latin1", 8, 16), "WAVEfmt ");
  assert.deepEqual(
    [body.readUInt16LE(20), body.readUInt16LE(22), body.readUInt32LE(24), body.readUInt16LE(34)],
    [1, 1, 16_000, 16],
  );
  assert.equal(body.readUInt32LE(40), pcm.length);
  assert.deepEqual(body.subarray(44), pcm);

  assert.equal((await hear(pcm)).status, 200);
  assert.equal(asked[1]!.path, "/v1/stt");
});

test("recordings are limited to two minutes of whole samples, and wrong ones stay here", async (t) => {
  const { post, hear, asked } = await connected(t);
  assert.equal(MAX_PCM, 3_840_000);
  assert.equal((await hear(Buffer.alloc(0))).status, 400);
  assert.equal((await hear(Buffer.alloc(3))).status, 400);
  assert.equal((await hear(Buffer.alloc(MAX_PCM + 2))).status, 413);
  assert.equal((await hear(wav(10, { rate: 16_000 }))).status, 415);
  assert.equal((await post("/speech/stt", "audio/webm", Buffer.alloc(2))).status, 415);
  for (const language of ["", "english", "e", "en/../x", "en%26x=1"])
    assert.equal((await hear(Buffer.alloc(2), `?language=${language}`)).status, 400, language);
  assert.equal(asked.length, 0);

  assert.equal((await hear(Buffer.alloc(MAX_PCM))).status, 200);
  assert.equal(asked[0]!.body.length, 44 + MAX_PCM);
});

test("an upload is refused by what arrives, not by what it declares", async (t) => {
  const { app, asked } = await connected(t);
  let sent = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      sent += 1024 * 1024;
      controller.enqueue(new Uint8Array(1024 * 1024));
    },
    cancel() {
      cancelled = true;
    },
  });
  const init = { method: "POST", headers: { "content-type": "audio/pcm" }, body, duplex: "half" };
  const response = await app.fetch(new Request("http://localhost/speech/stt", init as RequestInit));
  assert.equal(response.status, 413);
  assert.equal(cancelled, true);
  assert.ok(sent < 8 * 1024 * 1024, `${sent} bytes were read`);
  assert.equal(asked.length, 0);
});

test("text becomes the WAV the service made", async (t) => {
  const { speak, asked } = await connected(t);
  const response = await speak({ text: WORDS, voice: "af_heart", speed: 1.25, format: "json" });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "audio/wav");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), wav(240));
  const { path, type, authorization, body } = asked[0]!;
  assert.deepEqual([path, type, authorization], ["/v1/tts", "application/json", `Bearer ${TOKEN}`]);
  // Only what was checked goes on, whatever else the caller wrote.
  assert.deepEqual(JSON.parse(body.toString()), {
    text: WORDS,
    voice: "af_heart",
    speed: 1.25,
    format: "wav",
  });
});

test("wrong requests to speak stay here", async (t) => {
  const { post, speak, asked } = await connected(t);
  const refused: [unknown, number][] = [
    [{}, 400],
    [{ text: "" }, 400],
    [{ text: " \n " }, 400],
    [{ text: 7 }, 400],
    [{ text: "a\u0000b" }, 400],
    [{ text: "x".repeat(8001) }, 413],
    [{ text: "x".repeat(100_000) }, 400],
    [{ text: "Hi", voice: "../voice.pt" }, 400],
    [{ text: "Hi", voice: 3 }, 400],
    [{ text: "Hi", speed: 0.4 }, 400],
    [{ text: "Hi", speed: 2.1 }, 400],
    [{ text: "Hi", speed: "1" }, 400],
    [["Hi"], 400],
  ];
  for (const [body, status] of refused)
    assert.equal((await speak(body)).status, status, JSON.stringify(body).slice(0, 60));
  assert.equal((await post("/speech/tts", "text/plain", '{"text":"Hi"}')).status, 400);
  assert.equal((await post("/speech/tts", "application/json", "{")).status, 400);
  assert.equal(asked.length, 0);
  assert.equal((await speak({ text: "x".repeat(8000), speed: 0.5 })).status, 200);
});

test("answers that are not what was asked for are refused", async (t) => {
  let answer: Answer = () => new Response();
  const { hear, speak } = await connected(t, {
    "POST /v1/stt": (request) => answer(request),
    "POST /v1/tts": (request) => answer(request),
  });
  const page = () => new Response("<html>", { headers: { "content-type": "text/html" } });
  for (const [name, wrong] of Object.entries<Answer>({
    page,
    "no text": () => Response.json({ language: "en" }),
    "too much": () => Response.json({ text: "x".repeat(1024 * 1024) }),
  })) {
    answer = wrong;
    assert.equal((await hear(Buffer.alloc(2))).status, 502, name);
  }
  for (const [name, wrong] of Object.entries<Answer>({
    page,
    "another rate": () => sound(wav(240, { rate: 16_000 })),
    stereo: () => sound(wav(240, { channels: 2 })),
    "another depth": () => sound(wav(240, { bits: 8 })),
    "cut short": () => sound(wav(240).subarray(0, 200)),
    "no sound": () => sound(wav(0)),
  })) {
    answer = wrong;
    assert.equal((await speak({ text: "Hi" })).status, 502, name);
  }
  answer = () => {
    const chunk = new Uint8Array(4 * 1024 * 1024);
    return new Response(
      new ReadableStream({
        pull(controller) {
          controller.enqueue(chunk);
        },
      }),
    );
  };
  const endless = await speak({ text: "Hi" });
  assert.equal(endless.status, 502);
  assert.match((await endless.json()).error, /too long/);
});

test("a redirect is not followed", async (t) => {
  let visits = 0;
  const elsewhere = await listening(t, () => {
    visits++;
    return sound(wav(240));
  });
  const { speak } = await connected(t, {
    "POST /v1/tts": () =>
      new Response(null, { status: 307, headers: { location: `http://127.0.0.1:${elsewhere}/v1/tts` } }),
  });
  assert.equal((await speak({ text: "Hi" })).status, 502);
  assert.equal(visits, 0);
});

test("failures tell neither the caller nor the log what was said", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const errors = t.mock.method(console, "error", () => {});
  const { hear, speak } = await connected(t, {
    "POST /v1/stt": () => new Response(`${TOKEN} ${WORDS}`, { status: 500 }),
    "POST /v1/tts": () => Response.json({ detail: `${TOKEN} ${WORDS}` }, { status: 422 }),
  });
  for (const response of [await hear(Buffer.from(WORDS)), await speak({ text: WORDS })]) {
    assert.equal(response.status, 502);
    const { error } = await response.json();
    assert.match(error, /answered with an error \(HTTP (500|422)\)/);
    assert.ok(!error.includes(TOKEN) && !error.includes(WORDS));
  }
  const logged = [...log.mock.calls, ...errors.mock.calls].map((call) =>
    call.arguments.map(String).join(" "),
  );
  assert.equal(logged.filter((line) => line.includes("speech: The voice service answered")).length, 2);
  for (const line of logged) assert.ok(!line.includes(TOKEN) && !line.includes(WORDS), line);
});

/** An answer that never comes. Tells when it was asked for and when the asker gave up. */
function hanging() {
  const reached = Promise.withResolvers<void>();
  const dropped = Promise.withResolvers<void>();
  const answer: Answer = async ({ signal }) => {
    reached.resolve();
    if (!signal.aborted)
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    dropped.resolve();
    return new Response();
  };
  return { answer, reached: reached.promise, dropped: dropped.promise };
}

test("leaving stops the work at the service", { timeout: 10_000 }, async (t) => {
  for (const [route, name] of [
    ["POST /v1/stt", "hear"],
    ["POST /v1/tts", "speak"],
  ] as const) {
    const slow = hanging();
    const { hear, speak } = await connected(t, { [route]: slow.answer });
    const caller = new AbortController();
    const pending =
      name === "hear" ? hear(Buffer.alloc(2), "", caller.signal) : speak({ text: "Hi" }, caller.signal);
    await slow.reached;
    caller.abort();
    assert.equal((await pending).status, 499, name);
    await slow.dropped;
  }
});

test("closing Zorro does not wait for the service", { timeout: 10_000 }, async (t) => {
  const slow = hanging();
  const { app, speak } = await connected(t, { "POST /v1/tts": slow.answer });
  const pending = speak({ text: "Hi" });
  await slow.reached;
  await app.close();
  assert.equal((await pending).status, 499);
  await slow.dropped;
});

test("a service that does not answer is given up", { timeout: 10_000 }, async (t) => {
  const slow = hanging();
  const { speak } = await connected(t, { "POST /v1/tts": slow.answer });
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const limits: number[] = [];
  t.mock.method(AbortSignal, "timeout", (milliseconds: number) => {
    limits.push(milliseconds);
    return timeout(100);
  });
  const response = await speak({ text: "Hi" });
  assert.equal(response.status, 504);
  assert.match((await response.json()).error, /in time/);
  assert.deepEqual(limits, [240_000]);
  await slow.dropped;
});

/** Zorro with a scripted model that calls speech_narrate. Every call runs twice, as after a crash. */
async function narrating(t: TestContext, others: Record<string, Plugin>) {
  setToken(t, TOKEN);
  const { asked, url } = await stubFriday(t);
  const said: { text: string; failed: boolean }[] = [];
  const replaying: Plugin = async (zorro, options) => {
    const parts = await speech(zorro, options);
    const tools = parts.extension?.tools?.map((tool) => ({
      ...tool,
      execute: (async (...args) => {
        const first = await tool.execute(...args);
        assert.deepEqual(await tool.execute(...args), first);
        const part = first.output?.[0];
        assert.ok(part?.type === "text");
        said.push({ text: part.text, failed: first.isError === true });
        return first;
      }) as typeof tool.execute,
    }));
    return { ...parts, extension: { ...parts.extension, tools } };
  };
  const opened = await open(t, { url, tokenEnv: TOKEN_ENV }, { ...others, speech: replaying });
  const { app, faux } = opened;
  const { main, ctx, message } = app.zorro;
  const run = async (source: string, args: Record<string, string>) => {
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("speech_narrate", args), { stopReason: "toolUse" }),
      fauxAssistantMessage("Done."),
    ]);
    const submission = await main.submit(message("Please narrate this.", source), ctx);
    assert.equal((await submission.wait(ctx)).status, "done");
    const result = said.pop();
    assert.ok(result, "The tool did not run");
    return result;
  };
  return { ...opened, asked, run };
}

test("the owner can have a text narrated into the library, once per call", { timeout: 20_000 }, async (t) => {
  const { get, asked, run } = await narrating(t, { library });
  const items = async () => (await (await get("/library")).json()).items;

  const saved = await run("owner", { title: "Heron, part 1.5", text: WORDS, voice: "af_heart" });
  assert.equal(saved.failed, false, saved.text);
  const [item, ...others] = await items();
  assert.equal(others.length, 0);
  assert.deepEqual([item.title, item.type, item.ext, item.version], ["Heron, part 1.5", "file", "wav", 1]);
  assert.equal(item.by, "zorro");
  assert.ok(saved.text.includes(item.id));
  // The repeated call found the recording instead of having it spoken again.
  assert.equal(asked.length, 1);
  const file = await get(`/library/file?id=${item.id}`);
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), wav(240));
  assert.equal(JSON.parse(asked[0]!.body.toString()).text, WORDS);

  // Another call is another recording, even with the same title.
  await run("owner", { title: "Heron, part 1.5", text: WORDS });
  assert.equal((await items()).length, 2);

  const before = asked.length;
  const unattended = await run("schedule", { title: "Night", text: WORDS });
  assert.equal(unattended.failed, true);
  assert.match(unattended.text, /Only a request from Owner/);
  const long = await run("owner", { title: "Long", text: "x".repeat(8001) });
  assert.match(long.text, /at most 8000/);
  assert.equal(asked.length, before);
  assert.equal((await items()).length, 2);
});

test("a recording that cannot be saved is reported, and without a library there is no tool", async (t) => {
  /** A library that offers only this. */
  const offering =
    (recordings: Recordings): Plugin =>
    (zorro) => {
      zorro.services.recordings = recordings;
      return {};
    };
  const save = async () => assert.fail("Nothing should be saved");
  const full = await narrating(t, {
    library: offering({ check: async () => ({ error: "The library is full." }), save }),
  });
  assert.deepEqual(await full.run("owner", { title: "Heron", text: WORDS }), {
    text: "The recording could not be saved in the library. The library is full.",
    failed: true,
  });
  assert.equal(full.asked.length, 0, "It was known before anything was spoken");

  const broken = await narrating(t, {
    library: offering({
      check: async () => undefined,
      save: async () => {
        throw new Error("The disk is gone");
      },
    }),
  });
  assert.deepEqual(await broken.run("owner", { title: "Heron", text: WORDS }), {
    text: "The recording could not be saved in the library.",
    failed: true,
  });

  const missing = await narrating(t, {});
  assert.deepEqual(await missing.run("owner", { title: "Heron", text: WORDS }), {
    text: "The library is not available to keep a recording.",
    failed: true,
  });
  assert.equal(missing.asked.length, 0);

  const options = { url: "http://127.0.0.1:7740", tokenEnv: TOKEN_ENV };
  const without = { config: { owner: "Owner", plugins: { library: false } } } as unknown as Zorro;
  assert.equal((await speech(without, options)).extension, undefined);
  assert.equal((await speech(zorroStub, options)).extension?.tools?.length, 1);
});
