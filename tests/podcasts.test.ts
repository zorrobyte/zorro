/** The podcast routes with the real library in a temporary home. Narration is a stand-in that keeps silence. */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import library from "../plugins/library/index.ts";
import podcasts from "../plugins/podcasts/index.ts";
import type { Narration } from "../plugins/podcasts/narration.ts";
import { Claims } from "../plugins/podcasts/requests.ts";
import { MAX_TEXT, SpeechError } from "../plugins/speech/friday.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";

type App = Awaited<ReturnType<typeof openZorro>>;
type Input = Parameters<Narration["record"]>[0];

const EPISODE = { requestId: "episode-1", title: "Heron", text: "The heron waits by the pond." };

/** Silence: PCM16, mono, 24 kHz. */
function wav(seconds: number): Buffer {
  const sound = Buffer.alloc(seconds * 48_000);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "latin1");
  header.writeUInt32LE(36 + sound.length, 4);
  header.write("WAVEfmt ", 8, "latin1");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(24_000, 24);
  header.writeUInt32LE(48_000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "latin1");
  header.writeUInt32LE(sound.length, 40);
  return Buffer.concat([header, sound]);
}

function fixture(t: TestContext, settings: Config["plugins"] = {}, withNarration = true) {
  const home = mkdtempSync(join(tmpdir(), "zorro-podcasts-"));
  const calls: Input[] = [];
  /** What a test may change about the narration. */
  const voice = {
    ready: async (_signal: AbortSignal): Promise<{ ready: boolean; reason?: string }> => ({ ready: true }),
    speak: async (_signal: AbortSignal): Promise<void> => {},
    /** Runs after the recording is in the library. */
    saved: () => {},
    spoken: 0,
  };
  const narration: Plugin = (zorro) => {
    zorro.services.narration = {
      ready: (signal) => voice.ready(signal),
      async record(input, signal) {
        calls.push(input);
        const { recordings } = zorro.services;
        assert.ok(recordings);
        const request = { title: input.title, requestId: input.requestId };
        const known = await recordings.check(request);
        if (known) {
          assert.ok(!("error" in known), JSON.stringify(known));
          return known;
        }
        voice.spoken++;
        await voice.speak(signal);
        const made = await recordings.save({ ...request, bytes: wav(2), signal });
        if ("error" in made) throw new SpeechError(made.error, 500);
        voice.saved();
        return made;
      },
    };
    return {};
  };

  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const chosen = faux.getModel();
  const config: Config = {
    owner: "Owner",
    timezone: "UTC",
    port: 1,
    model: `${chosen.provider}/${chosen.id}`,
    thinking: "off",
    providers: {},
    plugins: settings,
  };
  let app: App | undefined;
  t.after(async () => {
    await app?.close();
    rmSync(home, { recursive: true, force: true });
  });
  /** Starts, or restarts. The narration loads last, as the speech plugin does. */
  const open = async (): Promise<App> => {
    await app?.close();
    const plugins: Record<string, Plugin> = {
      ...(settings.library === false ? {} : { library }),
      podcasts,
      ...(withNarration ? { narration } : {}),
    };
    app = await openZorro({ config, home, models, persona: "test", plugins });
    return app;
  };
  const disk = join(home, "library");
  const stored = () => (existsSync(disk) ? readdirSync(disk).length : 0);
  return { open, voice, calls, stored };
}

const get = async (app: App, path: string) => app.fetch(new Request(`http://localhost${path}`));
const send = async (app: App, path: string, body: unknown, signal?: AbortSignal) =>
  app.fetch(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
      signal,
    }),
  );
const record = (app: App, body: unknown, signal?: AbortSignal) => send(app, "/podcasts/record", body, signal);
const recorded = async (response: Response) => {
  const text = await response.text();
  assert.equal(response.status, 200, text);
  return JSON.parse(text).recording;
};
const titles = async (app: App): Promise<string[]> =>
  (await (await get(app, "/library")).json()).items.map(({ title }: { title: string }) => title);

/** Speaking that goes on until it is released or stopped. */
function held() {
  const started = Promise.withResolvers<AbortSignal>();
  const released = Promise.withResolvers<void>();
  return {
    started: started.promise,
    release: () => released.resolve(),
    speak: (signal: AbortSignal) => {
      const cut = Promise.withResolvers<never>();
      const stop = () => cut.reject(new SpeechError("Stopped.", 499));
      signal.addEventListener("abort", stop, { once: true });
      if (signal.aborted) stop();
      started.resolve(signal);
      return Promise.race([released.promise, cut.promise]);
    },
  };
}

test("a script becomes one recording in the library, and a repeat gives the same answer", async (t) => {
  const f = fixture(t);
  let app = await f.open();
  const response = await record(app, { ...EPISODE, title: "  Heron\n", voice: "af_heart", speed: 1.5 });
  assert.equal(response.headers.get("cache-control"), "no-store");
  const first = await recorded(response);
  assert.deepEqual(first, { id: first.id, title: "Heron", durationMs: 2_000, mimeType: "audio/wav" });
  assert.equal(f.calls.length, 1);
  const { requestId, ...spoken } = f.calls[0]!;
  assert.deepEqual(spoken, { title: "Heron", text: EPISODE.text, voice: "af_heart", speed: 1.5 });
  // Short enough for the library, with room for a prefix of the speech plugin.
  assert.match(requestId, /^podcast:[0-9a-f]{64}$/);
  const file = await get(app, `/library/file?id=${first.id}`);
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), wav(2));

  for (const restart of [false, true]) {
    if (restart) app = await f.open();
    const again = await record(app, { ...EPISODE, voice: "af_heart", speed: 1.5 });
    assert.deepEqual(await recorded(again), first);
    assert.deepEqual(await titles(app), ["Heron"]);
    assert.equal(f.stored(), 1);
  }
  assert.equal(f.calls.length, 1);

  // Another id is another recording, also of the same script.
  const other = await recorded(await record(app, { ...EPISODE, requestId: "episode-2" }));
  assert.notEqual(other.id, first.id);
  assert.notEqual(f.calls[1]!.requestId, requestId);
  assert.equal(f.stored(), 2);
});

test("a deleted recording is not made again by a late repeat", async (t) => {
  const f = fixture(t);
  const app = await f.open();
  const first = await recorded(await record(app, EPISODE));
  assert.equal((await send(app, "/library/delete", { id: first.id })).status, 200);
  assert.equal((await send(app, "/library/purge", { id: first.id })).status, 200);
  assert.deepEqual(await recorded(await record(app, EPISODE)), first);
  assert.deepEqual(await titles(app), []);
  assert.equal(f.stored(), 0);
  assert.equal(f.voice.spoken, 1);
});

const CHANGES = [{ title: "Egret" }, { text: "The egret waits." }, { voice: "af_heart" }, { speed: 1.5 }];

test("a request id with other contents is refused while recording, afterwards and after a restart", async (t) => {
  const f = fixture(t);
  let app = await f.open();
  const hold = held();
  f.voice.speak = hold.speak;
  const refused = async () => {
    for (const change of CHANGES) {
      const response = await record(app, { ...EPISODE, ...change });
      assert.equal(response.status, 409, JSON.stringify(change));
      assert.match((await response.json()).error, /already used/);
    }
  };
  const first = record(app, EPISODE);
  await hold.started;
  await refused();
  const same = record(app, EPISODE);
  hold.release();
  const made = await recorded(await first);
  assert.deepEqual(await recorded(await same), made);
  await refused();
  app = await f.open();
  await refused();
  assert.equal(f.voice.spoken, 1);
  assert.deepEqual(await titles(app), ["Heron"]);
});

test("of different scripts sent with one id at once, only one is recorded", async (t) => {
  const f = fixture(t);
  const app = await f.open();
  const answers = await Promise.all(
    ["One.", "Two.", "Three."].map((text) => record(app, { ...EPISODE, text })),
  );
  assert.deepEqual(answers.map(({ status }) => status).sort(), [200, 409, 409]);
  assert.equal(f.voice.spoken, 1);
  assert.equal(f.stored(), 1);
});

test("equal requests at once share one recording", async (t) => {
  const f = fixture(t);
  const app = await f.open();
  const answers = await Promise.all(Array.from({ length: 6 }, () => record(app, EPISODE)));
  const made = await Promise.all(answers.map(recorded));
  for (const each of made) assert.deepEqual(each, made[0]);
  assert.equal(f.voice.spoken, 1);
  assert.equal(f.stored(), 1);
});

test("recording goes on while someone waits, and stops when the last one leaves", async (t) => {
  const f = fixture(t);
  const app = await f.open();
  const hold = held();
  f.voice.speak = hold.speak;
  const [one, two] = [new AbortController(), new AbortController()];
  const first = record(app, EPISODE, one.signal);
  const speaking = await hold.started;

  // The second has joined once its own look at the claim is committed.
  const commit = t.mock.method(app.zorro.harness, "commit");
  const second = record(app, EPISODE, two.signal);
  while (!commit.mock.callCount()) await turn();
  await commit.mock.calls[0]!.result;
  await turn();
  commit.mock.restore();

  one.abort();
  assert.equal(speaking.aborted, false);
  two.abort();
  assert.equal(speaking.aborted, true);
  for (const response of await Promise.all([first, second])) assert.equal(response.status, 499);
  assert.deepEqual(await titles(app), []);
  assert.equal(f.stored(), 0);

  // The id still stands for this script, which can be tried again.
  f.voice.speak = async () => {};
  assert.equal((await record(app, { ...EPISODE, text: "Other." })).status, 409);
  await recorded(await record(app, EPISODE));
  assert.deepEqual(await titles(app), ["Heron"]);
});

test("stopping Zorro ends the recording, and the same request works after the restart", async (t) => {
  const f = fixture(t);
  let app = await f.open();
  const hold = held();
  f.voice.speak = hold.speak;
  const cut = record(app, EPISODE);
  const speaking = await hold.started;
  app = await f.open();
  assert.equal(speaking.aborted, true);
  assert.equal((await cut).status, 499);
  assert.equal(f.stored(), 0);
  f.voice.speak = async () => {};
  assert.equal((await record(app, { ...EPISODE, title: "Egret" })).status, 409);
  await recorded(await record(app, EPISODE));
  assert.equal(f.stored(), 1);
});

test("a failure after saving leaves one copy, which the repeat finds after a restart", async (t) => {
  const f = fixture(t);
  t.mock.method(console, "log", () => {});
  let app = await f.open();
  f.voice.saved = () => {
    throw new Error("The connection was lost");
  };
  assert.equal((await record(app, EPISODE)).status, 500);
  assert.deepEqual(await titles(app), ["Heron"]);
  app = await f.open();
  const made = await recorded(await record(app, EPISODE));
  assert.equal(made.durationMs, 2_000);
  assert.deepEqual(await titles(app), ["Heron"]);
  assert.equal(f.stored(), 1);
  assert.equal(f.voice.spoken, 1);
});

test("wrong requests reach nothing and use up no id", async (t) => {
  const f = fixture(t);
  const app = await f.open();
  const wrong: [number, unknown][] = [
    [400, "not JSON"],
    [400, []],
    ...["", " ", "x".repeat(101), "../up", "a b", "-a", "é", 7, null, undefined].map(
      (requestId): [number, unknown] => [400, { ...EPISODE, requestId }],
    ),
    ...["", " \n ", "x".repeat(151), 7, undefined].map((title): [number, unknown] => [
      400,
      { ...EPISODE, title },
    ]),
    ...["", " \n ", "a\u0000b", 7, undefined].map((text): [number, unknown] => [400, { ...EPISODE, text }]),
    [413, { ...EPISODE, text: "x".repeat(MAX_TEXT + 1) }],
    [413, { ...EPISODE, text: "x".repeat(20 * MAX_TEXT) }],
    ...["", "../voice.pt", 7, null].map((voice): [number, unknown] => [400, { ...EPISODE, voice }]),
    ...[0.4, 2.1, "1", null].map((speed): [number, unknown] => [400, { ...EPISODE, speed }]),
  ];
  for (const [status, body] of wrong) {
    const response = await record(app, body);
    assert.equal(response.status, status, JSON.stringify(body)?.slice(0, 200));
    assert.equal(typeof (await response.json()).error, "string");
  }
  const form = new Request("http://localhost/podcasts/record", {
    method: "POST",
    headers: { "content-type": "text/plain" },
    body: JSON.stringify(EPISODE),
  });
  assert.equal((await app.fetch(form)).status, 415);
  assert.deepEqual(f.calls, []);

  // The longest that fits, under the same id.
  const longest = { requestId: EPISODE.requestId, title: "x".repeat(150), text: "\u20ac".repeat(MAX_TEXT) };
  await recorded(await record(app, longest));
  await recorded(await record(app, { ...EPISODE, requestId: "x".repeat(100) }));
});

test("the status asks the narration with the signal of the request and makes nothing", async (t) => {
  const f = fixture(t);
  t.mock.method(console, "log", () => {});
  const app = await f.open();
  const status = async (signal?: AbortSignal) => {
    const response = await app.fetch(new Request("http://localhost/podcasts/status", { signal }));
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.deepEqual(await status(), { ready: true });
  f.voice.ready = async () => ({ ready: false, reason: "The voice service could not be reached." });
  assert.deepEqual(await status(), { ready: false, reason: "The voice service could not be reached." });
  f.voice.ready = async () => {
    throw new Error("secret detail");
  };
  assert.deepEqual(await status(), { ready: false, reason: "Speech could not be checked." });

  const asked = Promise.withResolvers<AbortSignal>();
  f.voice.ready = (signal) =>
    new Promise((resolve) => {
      signal.addEventListener("abort", () => resolve({ ready: false, reason: "Stopped." }), { once: true });
      asked.resolve(signal);
    });
  const caller = new AbortController();
  const answer = status(caller.signal);
  const seen = await asked.promise;
  assert.equal(seen.aborted, false);
  caller.abort();
  assert.equal(seen.aborted, true);
  assert.deepEqual(await answer, { ready: false, reason: "Stopped." });

  assert.equal((await get(app, "/podcasts/record")).status, 404);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(await titles(app), []);
  assert.equal(f.stored(), 0);
});

test("without speech or the library both routes say why", async (t) => {
  t.mock.method(console, "log", () => {});
  const cases: [Config["plugins"], boolean, RegExp][] = [
    [{ speech: false }, false, /speech plugin/],
    [{ library: false }, true, /library plugin/],
  ];
  for (const [settings, withNarration, reason] of cases) {
    const f = fixture(t, settings, withNarration);
    const app = await f.open();
    const status = await (await get(app, "/podcasts/status")).json();
    assert.equal(status.ready, false);
    assert.match(status.reason, reason);
    const response = await record(app, EPISODE);
    assert.equal(response.status, 503);
    assert.match((await response.json()).error, reason);
    assert.deepEqual(f.calls, []);
  }
});

test("neither the log nor the claim holds the script", async (t) => {
  const f = fixture(t);
  const app = await f.open();
  const lines: string[] = [];
  const keep = (...parts: unknown[]) => void lines.push(parts.map(String).join(" "));
  t.mock.method(console, "log", keep);
  t.mock.method(console, "error", keep);

  f.voice.speak = async () => {
    throw new Error(`Cannot say ${JSON.stringify(EPISODE)}`);
  };
  const failed = await record(app, EPISODE);
  assert.equal(failed.status, 500);
  assert.deepEqual(await failed.json(), { error: "The recording could not be made." });
  f.voice.speak = async () => {
    throw new SpeechError("The voice service could not be reached.", 502);
  };
  const unreachable = await record(app, EPISODE);
  assert.equal(unreachable.status, 502);
  assert.deepEqual(await unreachable.json(), { error: "The voice service could not be reached." });

  const claim = async () => {
    const key = f.calls[0]!.requestId.replace("podcast:", "");
    return app.zorro.harness.snapshot(Claims, key, app.zorro.ctx);
  };
  assert.equal((await claim())?.status, "failed");
  f.voice.speak = async () => {};
  const made = await recorded(await record(app, EPISODE));
  assert.equal((await record(app, { ...EPISODE, text: "Other words." })).status, 409);
  const kept = await claim();
  assert.equal(kept?.status, "done");
  assert.deepEqual(kept?.recording, made);
  assert.ok(!JSON.stringify(kept).includes(EPISODE.text));

  assert.equal(lines.length, 2, lines.join("\n"));
  for (const secret of [EPISODE.text, EPISODE.title, EPISODE.requestId])
    assert.ok(!lines.join("\n").includes(secret), secret);
});
