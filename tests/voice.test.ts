/**
 * Dictation, live mode and calls with the owner's own speech service: the real page scripts and the real /speech routes,
 * between a made-up browser and a stand-in for Friday. No sound is recorded or played.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import speech from "../plugins/speech/index.ts";
import { MAX_PCM } from "../plugins/speech/wav.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import { serve } from "../src/server.ts";

const TOKEN_ENV = "ZORRO_TEST_VOICE_TOKEN";
const TOKEN = "test-token-for-voice";
const WORDS = "The heron waits by the pond.";
const scripts = ["voice.js", "call.js"].map((name) =>
  readFileSync(new URL(`../app/public/${name}`, import.meta.url), "utf8"),
);

/** Waits for something that takes a few real requests to happen. */
async function until(check: () => unknown, what: string) {
  for (let tries = 0; tries < 1000; tries++) {
    if (check()) return;
    await sleep(5);
  }
  assert.fail(`Never happened: ${what}`);
}

// ---- The server ----

type Answer = (request: Request) => Response | Promise<Response>;
type Asked = { path: string; body: Buffer };

/** A tenth of a second in the one format that Friday answers with. */
function wav(): Uint8Array<ArrayBuffer> {
  const size = 4800;
  const bytes = Buffer.alloc(44 + size);
  bytes.write("RIFF", 0, "latin1");
  bytes.writeUInt32LE(36 + size, 4);
  bytes.write("WAVEfmt ", 8, "latin1");
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(24_000, 24);
  bytes.writeUInt32LE(48_000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36, "latin1");
  bytes.writeUInt32LE(size, 40);
  return new Uint8Array(bytes);
}

/** Zorro with the speech plugin, in a home folder of its own. */
async function server(t: TestContext, answers: Record<string, Answer>, configured: boolean) {
  const asked: Asked[] = [];
  const usual: Record<string, Answer> = {
    "GET /health": () => Response.json({ ok: true, engines: "real" }),
    "GET /v1/voices": () =>
      Response.json({ voices: [{ id: "af_heart", name: "Heart", lang: "en-us" }], default: "af_heart" }),
    "POST /v1/stt": () => Response.json({ text: WORDS, language: "en" }),
    "POST /v1/tts": () => new Response(wav(), { headers: { "content-type": "audio/wav" } }),
  };
  const friday = await serve(0, async (request) => {
    const { pathname, search } = new URL(request.url);
    asked.push({ path: pathname + search, body: Buffer.from(await request.arrayBuffer()) });
    const key = `${request.method} ${pathname}`;
    return (answers[key] ?? usual[key])!(request);
  });
  const address = friday.address();
  assert.ok(address && typeof address === "object");

  const before = process.env[TOKEN_ENV];
  process.env[TOKEN_ENV] = TOKEN;
  const home = mkdtempSync(join(tmpdir(), "zorro-voice-"));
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
    plugins: {
      speech: configured ? { url: `http://127.0.0.1:${address.port}`, tokenEnv: TOKEN_ENV } : {},
    },
  };
  const app = await openZorro({ config, home, models, persona: "test", plugins: { speech } });
  t.after(async () => {
    await app.close();
    friday.close();
    friday.closeAllConnections();
    rmSync(home, { recursive: true, force: true });
    if (before === undefined) delete process.env[TOKEN_ENV];
    else process.env[TOKEN_ENV] = before;
  });
  return { app, asked };
}

// ---- The browser ----

type Handler = (event: unknown) => unknown;
class Listeners {
  #all: [string, Handler][] = [];
  addEventListener(name: string, handler: Handler) {
    this.#all.push([name, handler]);
  }
  fire(name: string, event: unknown = {}) {
    for (const [wanted, handler] of this.#all) if (wanted === name) handler(event);
  }
}

class FakeElement extends Listeners {
  static all: FakeElement[] = [];
  id = "";
  textContent = "";
  value = "";
  hidden = false;
  disabled = false;
  dataset: Record<string, string> = {};
  attributes: Record<string, string> = {};
  children: unknown[] = [];
  classList = { toggle() {} };
  onclick?: Handler;
  onchange?: Handler;
  requestSubmit?: () => void;
  constructor() {
    super();
    FakeElement.all.push(this);
  }
  /** Enough of a parser for the controls that a script looks up afterwards. */
  set innerHTML(html: string) {
    for (const [, attributes = ""] of html.matchAll(/<[a-z]+(\s[^>]*)>/g)) {
      const id = /\sid="([^"]+)"/.exec(attributes)?.[1];
      const needs = /\sdata-needs="([^"]+)"/.exec(attributes)?.[1];
      if (!id && !needs) continue;
      const element = new FakeElement();
      element.id = id ?? "";
      element.hidden = /\shidden(?![\w=-])/.test(attributes);
      if (needs) element.dataset.needs = needs;
    }
  }
  append(...nodes: unknown[]) {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes: unknown[]) {
    this.children = nodes;
  }
  before() {}
  focus() {}
  setAttribute(name: string, value: string) {
    this.attributes[name] = value;
  }
  contains(other: unknown): boolean {
    return other === this;
  }
  querySelectorAll(selector: string) {
    return selector === "[data-needs=speech]"
      ? FakeElement.all.filter(({ dataset }) => dataset.needs === "speech")
      : [];
  }
  dispatchEvent(event: Event) {
    this.fire(event.type, event);
  }
}

type Port = {
  onmessage?: ((event: { data: unknown }) => void) | null;
  postMessage: (data: unknown) => void;
};
function ports(): [Port, Port] {
  const inside: Port = { postMessage: (data) => outside.onmessage?.({ data: structuredClone(data) }) };
  const outside: Port = { postMessage: (data) => inside.onmessage?.({ data: structuredClone(data) }) };
  return [inside, outside];
}
class Processor {
  port: Port;
  outside: Port;
  constructor() {
    [this.port, this.outside] = ports();
  }
}
type Capture = Processor & { process: (inputs: Float32Array[][]) => boolean };

class FakeTrack {
  live = true;
  onended: (() => void) | null = null;
  stop() {
    this.live = false;
  }
}
const streamOf = (track: FakeTrack) => ({ getTracks: () => [track], getAudioTracks: () => [track] });

type Options = {
  /** False leaves the plugin without its settings. */
  configured?: boolean;
  answers?: Record<string, Answer>;
  storage?: Record<string, string>;
  /** Samples a second of the browser's sound system. */
  rate?: number;
  getUserMedia?: () => Promise<unknown>;
};
/** For tests that are not about the question. */
const AGREED = { "zorro.voice.localConsent": "yes" };

async function open(t: TestContext, options: Options = {}) {
  const { app, asked } = await server(t, options.answers ?? {}, options.configured ?? true);
  const rate = options.rate ?? 48_000;
  FakeElement.all = [];
  const make = (id: string) => Object.assign(new FakeElement(), { id });
  const [form, text] = ["form", "text", "go", "log"].map(make) as [FakeElement, FakeElement];
  const submitted: string[] = [];
  form.requestSubmit = () => {
    submitted.push(text.value);
    text.value = "";
  };
  const stored = new Map(Object.entries(options.storage ?? {}));
  const requests: string[] = [];
  const sent: { path: string; body: { text?: string } }[] = [];
  const constraints: { audio: Record<string, unknown> }[] = [];
  const tracks: FakeTrack[] = [];
  const captures: Capture[] = [];
  const events: { onmessage?: (event: { data: string }) => void }[] = [];
  const net = { offline: false };
  const counts = { recognitions: 0 };

  const blobs = new Map<string, string>();
  const processors = new Map<string, new () => Capture>();
  class Sound {
    playing = false;
    onended: (() => void) | null = null;
    connect() {}
    disconnect() {}
    start() {
      this.playing = true;
    }
    stop() {
      this.playing = false;
    }
  }
  const sounds: Sound[] = [];
  const node = () => ({ connect: (next: unknown) => next, disconnect() {}, start() {}, stop() {} });
  class FakeAudioContext {
    state = "suspended";
    sampleRate = rate;
    currentTime = 0;
    destination = {};
    audioWorklet = {
      addModule: async (url: string) => {
        runInNewContext(blobs.get(url)!, {
          AudioWorkletProcessor: Processor,
          registerProcessor: (name: string, type: new () => Capture) => processors.set(name, type),
        });
      },
    };
    async resume() {
      this.state = "running";
    }
    createMediaStreamSource = node;
    createOscillator = () => ({ ...node(), frequency: { value: 0 } });
    createGain = () => ({ ...node(), gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} } });
    async decodeAudioData(data: ArrayBuffer) {
      assert.deepEqual(new Uint8Array(data), wav());
      return { duration: 0.1 };
    }
    createBufferSource() {
      const sound = new Sound();
      sounds.push(sound);
      return sound;
    }
  }

  const channels: { onmessage?: () => void }[] = [];
  const window = new Listeners();
  const document = Object.assign(new Listeners(), {
    hidden: false,
    head: new FakeElement(),
    body: new FakeElement(),
    createElement: () => new FakeElement(),
    getElementById: (id: string) => FakeElement.all.find((element) => element.id === id) ?? null,
  });
  const context: Record<string, unknown> = {
    document,
    navigator: {
      language: "en-US",
      userAgent: "test",
      mediaDevices: {
        getUserMedia: (wanted: { audio: Record<string, unknown> }) => {
          constraints.push(wanted);
          if (options.getUserMedia) return options.getUserMedia();
          const track = new FakeTrack();
          tracks.push(track);
          return Promise.resolve(streamOf(track));
        },
        enumerateDevices: async () => [
          { kind: "audioinput", deviceId: "desk-mic", label: "Desk microphone" },
        ],
      },
    },
    localStorage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
    },
    isSecureContext: true,
    addEventListener: (name: string, handler: Handler) => window.addEventListener(name, handler),
    dispatchEvent: (event: Event) => window.fire(event.type, event),
    fetch: async (path: string, init: RequestInit = {}) => {
      requests.push(`${init.method ?? "GET"} ${path}`);
      if (net.offline) throw new TypeError("offline");
      const { body } = init;
      if (!path.startsWith("/speech/")) {
        sent.push({ path, body: JSON.parse(String(body)) });
        return Response.json({ ok: true });
      }
      return app.fetch(
        new Request(`http://localhost${path}`, {
          method: init.method,
          headers: { ...(init.headers as Record<string, string>) },
          body: ArrayBuffer.isView(body)
            ? Uint8Array.from(new Uint8Array(body.buffer, body.byteOffset, body.byteLength))
            : body,
          signal: init.signal,
        }),
      );
    },
    EventSource: class {
      onmessage?: (event: { data: string }) => void;
      constructor() {
        events.push(this);
      }
      close() {}
    },
    BroadcastChannel: class {
      onmessage?: () => void;
      constructor() {
        channels.push(this);
      }
      postMessage() {
        for (const other of channels) if (other !== this) other.onmessage?.();
      }
      close() {
        channels.splice(channels.indexOf(this), 1);
      }
    },
    webkitSpeechRecognition: class {
      onend?: () => void;
      start() {
        counts.recognitions++;
      }
      stop() {
        this.onend?.();
      }
      abort() {
        this.onend?.();
      }
    },
    Notification: { permission: "default" },
    Option: class {
      text: string;
      value: string;
      constructor(text: string, value: string) {
        this.text = text;
        this.value = value;
      }
    },
    Blob: class {
      source: string;
      constructor(parts: string[]) {
        this.source = parts.join("");
      }
    },
    URL: {
      createObjectURL({ source }: { source: string }) {
        const url = `blob:${blobs.size}`;
        blobs.set(url, source);
        return url;
      },
      revokeObjectURL() {},
    },
    AudioContext: FakeAudioContext,
    AudioWorkletNode: class {
      port: Port;
      constructor(_audio: unknown, name: string) {
        const capture = new (processors.get(name)!)();
        captures.push(capture);
        this.port = capture.outside;
      }
      connect() {}
      disconnect() {}
    },
    matchMedia: () => ({ matches: false }),
    crypto,
    AbortController,
    AbortSignal,
    Event,
    setTimeout: (action: () => void, wait: number) => setTimeout(action, wait).unref(),
    clearTimeout: (timer?: NodeJS.Timeout) => clearTimeout(timer),
  };
  context.window = context;
  for (const script of scripts) runInNewContext(script, context);
  document.fire("DOMContentLoaded");

  const find = (id: string) => {
    const element = document.getElementById(id);
    assert.ok(element, `no #${id}`);
    return element;
  };
  const page = {
    asked,
    captures,
    constraints,
    counts,
    document,
    find,
    net,
    requests,
    sent,
    stored,
    submitted,
    text,
    tracks,
    window,
    client: context.zorroSpeech as { choose: (kind: string) => void },
    status: () => find("voice-status").textContent,
    phase: () => find("zorro-call").dataset.phase,
    note: () => find("call-note").textContent,
    /** What Friday was asked to do, without the checks. */
    work: (path: string) => asked.filter((request) => request.path.startsWith(path)),
    uploads: () => requests.filter((request) => request.startsWith("POST /speech/")),
    playing: () => sounds.filter((sound) => sound.playing),
    recording: () => tracks.some((track) => track.live),
    press: async (id: string) => {
      assert.equal(find(id).disabled, false, `#${id} is disabled`);
      await find(id).onclick?.({ isTrusted: true });
    },
    /** The microphone picks this up, through the page's own audio worklet. */
    hear(milliseconds: number, level: number) {
      const block = new Float32Array(128).fill(level);
      const capture = captures.at(-1)!;
      for (let left = Math.ceil((milliseconds * rate) / 128_000); left > 0; left--)
        if (!capture.process([[block]])) return;
    },
    async dictate() {
      await page.press("voice-mic");
      await until(() => page.status().startsWith("Dictating"), "dictation starts");
    },
    event: (event: object) => events.at(-1)!.onmessage!({ data: JSON.stringify(event) }),
    async opened(count: number) {
      await until(() => captures.length === count && page.recording(), `microphone ${count} opens`);
    },
    /** A call that is on and listening. */
    async call() {
      (context.zorroCall as () => void)();
      await until(
        () => /own speech service/.test(find("call-about").textContent),
        "the call knows its speech",
      );
      await page.press("call-start");
      page.event({ type: "history", messages: [{ id: "5", role: "zorro", text: "Old news" }] });
      page.event({ type: "live", busy: false });
      await page.opened(1);
      assert.equal(page.phase(), "listening");
    },
  };
  return page;
}

/** The samples in the WAV that Friday got. */
function samplesIn({ body }: Asked) {
  const samples: number[] = [];
  for (let at = 44; at < body.length; at += 2) samples.push(body.readInt16LE(at));
  return samples;
}

/** An answer that never comes, and a promise that the asker gave up. */
function hanging() {
  const dropped = Promise.withResolvers<void>();
  const answer: Answer = async ({ signal }) => {
    if (!signal.aborted)
      await new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true }));
    dropped.resolve();
    return new Response();
  };
  return { answer, dropped: dropped.promise };
}

// ---- Dictation ----

test("dictation asks first, records the chosen microphone and uploads only the speech", async (t) => {
  const page = await open(t, { storage: { "zorro.call.microphone": "desk-mic" } });
  await page.press("voice-mic");
  await until(() => !page.find("voice-ask").hidden, "the question");
  assert.match(page.find("voice-ask-text").textContent, /your own speech service/);
  assert.deepEqual([page.constraints.length, page.uploads().length], [0, 0]);

  page.text.value = "Note:";
  await page.press("voice-yes");
  await until(() => page.status().startsWith("Dictating"), "dictation starts");
  assert.deepEqual({ ...(page.constraints[0]!.audio.deviceId as object) }, { exact: "desk-mic" });

  page.hear(1000, 0);
  page.hear(600, 0.5);
  assert.equal(page.uploads().length, 0);
  page.hear(3200, 0);
  assert.equal(page.recording(), false, "the microphone is let go before the words come back");
  await until(() => page.text.value !== "Note:", "the words arrive");
  assert.equal(page.text.value, `Note: ${WORDS}`);
  assert.deepEqual(page.uploads(), ["POST /speech/stt?language=en"]);

  const [heard, ...others] = page.work("/v1/stt");
  assert.equal(others.length, 0);
  assert.equal(heard!.body.readUInt32LE(24), 16_000);
  const samples = samplesIn(heard!);
  assert.equal(samples.filter((sample) => sample === 16_384).length, 9_600, "every spoken sample, once");
  assert.ok(samples.length < 4.3 * 16_000, "most of the silence before it was dropped");
  assert.equal(page.counts.recognitions, 0);
  assert.equal(page.stored.get("zorro.voice.localConsent"), "yes");
});

test("other sample rates come out as 16 kHz", async (t) => {
  for (const rate of [44_100, 16_000])
    await t.test(String(rate), async (t) => {
      const page = await open(t, { rate, storage: AGREED });
      await page.dictate();
      page.hear(1000, 0.5);
      page.hear(3200, 0);
      await until(() => page.text.value === WORDS, "the words arrive");
      const spoken = samplesIn(page.work("/v1/stt")[0]!).filter((sample) => sample > 16_000).length;
      assert.ok(Math.abs(spoken - 16_000) < 200, `${spoken} samples for one second`);
    });
});

test("without speech nothing is uploaded", async (t) => {
  const page = await open(t, { storage: AGREED });
  await page.dictate();
  page.hear(16_000, 0.001);
  assert.match(page.status(), /Didn’t hear anything/);
  assert.equal(page.recording(), false);

  await page.dictate();
  page.hear(500, 0.001);
  await page.press("voice-mic");
  assert.match(page.status(), /Didn’t hear anything/);
  assert.equal(page.uploads().length, 0);
});

test("a recording ends by itself before the server's limit", async (t) => {
  const page = await open(t, { rate: 16_000, storage: AGREED });
  await page.dictate();
  page.hear(130_000, 0.5);
  assert.equal(page.recording(), false);
  await until(() => page.text.value === WORDS, "the words arrive");
  const size = page.work("/v1/stt")[0]!.body.length - 44;
  assert.ok(size > 100 * 32_000 && size <= MAX_PCM, `${size} bytes`);
});

test("a failure is told and never becomes the browser's speech", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const errors = t.mock.method(console, "error", () => {});
  const page = await open(t, {
    storage: AGREED,
    answers: { "POST /v1/stt": () => new Response(WORDS, { status: 500 }) },
  });
  page.text.value = "Draft";
  await page.dictate();
  page.hear(600, 0.5);
  await page.press("voice-mic");
  await until(() => /HTTP 500/.test(page.status()), "the failure shows");
  assert.match(page.status(), /dropped/);
  assert.equal(page.text.value, "Draft");
  assert.equal(page.counts.recognitions, 0);
  for (const call of [...log.mock.calls, ...errors.mock.calls])
    assert.ok(!call.arguments.map(String).join(" ").includes(WORDS));
});

test("a service that cannot be used starts nothing until the browser is chosen", async (t) => {
  const page = await open(t, {
    storage: AGREED,
    answers: { "GET /health": () => Response.json({ ok: true, engines: "mock" }) },
  });
  await page.press("voice-mic");
  await until(() => /test engines/.test(page.status()), "the service's own reason shows");
  page.net.offline = true;
  await page.press("voice-mic");
  await until(() => /nothing was started/.test(page.status()), "the failed check shows");
  assert.deepEqual([page.constraints.length, page.counts.recognitions, page.uploads().length], [0, 0, 0]);

  page.client.choose("browser");
  assert.equal(page.stored.get("zorro.voice.engine"), "browser");
  await page.press("voice-mic");
  await until(() => !page.find("voice-ask").hidden, "the question about the browser");
  assert.match(page.find("voice-ask-text").textContent, /browser’s maker/);
  await page.press("voice-yes");
  await until(() => page.counts.recognitions === 1, "the browser listens");
  assert.deepEqual([page.constraints.length, page.uploads().length], [0, 0]);
});

test("without the service, dictation is the browser's as before", async (t) => {
  const page = await open(t, { configured: false, storage: { "zorro.voice.consent": "online" } });
  await page.press("voice-mic");
  await until(() => page.counts.recognitions === 1, "the browser listens");
  assert.equal(page.find("voice-engine-line").hidden, true);
  assert.deepEqual([page.asked.length, page.uploads().length], [0, 0]);
});

test("stopping while the words are awaited drops the request", { timeout: 10_000 }, async (t) => {
  const slow = hanging();
  const page = await open(t, { storage: AGREED, answers: { "POST /v1/stt": slow.answer } });
  await page.dictate();
  page.hear(600, 0.5);
  await page.press("voice-mic");
  await until(() => page.work("/v1/stt").length === 1, "the upload arrives");
  assert.match(page.status(), /Turning speech into text/);
  await page.press("voice-mic");
  assert.match(page.status(), /cancelled/);
  await slow.dropped;
  assert.equal(page.text.value, "");
});

test("every way out of dictation lets go of the microphone and uploads nothing", async (t) => {
  type Page = Awaited<ReturnType<typeof open>>;
  const exits: Record<string, (page: Page) => unknown> = {
    escape: (page) => page.document.fire("keydown", { key: "Escape" }),
    typing: (page) => page.text.fire("input", { isTrusted: true }),
    "a hidden tab": (page) => {
      page.document.hidden = true;
      page.document.fire("visibilitychange");
    },
    leaving: (page) => page.window.fire("pagehide"),
    "a lost microphone": (page) => page.tracks[0]!.onended!(),
    "another kind of speech": (page) => page.client.choose("browser"),
  };
  for (const [name, exit] of Object.entries(exits))
    await t.test(name, async (t) => {
      const page = await open(t, { storage: AGREED });
      await page.dictate();
      page.hear(600, 0.5);
      await exit(page);
      page.hear(5000, 0);
      assert.equal(page.recording(), false);
      assert.equal(page.uploads().length, 0);
      assert.equal(page.text.value, "");
    });
});

test("a microphone granted after dictation ended is let go at once", async (t) => {
  const granted = Promise.withResolvers<unknown>();
  const page = await open(t, { storage: AGREED, getUserMedia: () => granted.promise });
  await page.press("voice-mic");
  await until(() => page.constraints.length === 1, "the browser asks");
  page.document.fire("keydown", { key: "Escape" });
  const track = new FakeTrack();
  granted.resolve(streamOf(track));
  await until(() => !track.live, "the microphone is let go");
  assert.equal(page.captures.length, 0);
});

test("a microphone that is refused or gone says so", async (t) => {
  for (const [name, message] of [
    ["NotAllowedError", /blocked/],
    ["OverconstrainedError", /isn’t available/],
  ] as const) {
    const page = await open(t, {
      storage: AGREED,
      getUserMedia: () => Promise.reject(new DOMException("no", name)),
    });
    await page.press("voice-mic");
    await until(() => message.test(page.status()), name);
    assert.equal(page.counts.recognitions, 0);
  }
});

test("voices come from the service, and the preview uses the chosen one and the speed", async (t) => {
  const page = await open(t, { storage: { "zorro.voice.rate": "1.3" } });
  await page.press("voice-more");
  const pick = page.find("voice-pick");
  await until(() => pick.children.length === 2, "the voices are listed");
  await until(() => page.find("voice-input").children.length === 2, "the microphones are listed");
  assert.equal(page.find("voice-engine-line").hidden, false);
  assert.equal(page.uploads().length, 0);

  // The settings page only knows the browser's voices.
  pick.value = "";
  page.stored.set("zorro.voice.localVoice", "af_heart");
  pick.onchange!({ isTrusted: false });
  assert.equal(page.stored.get("zorro.voice.localVoice"), "af_heart");
  await until(() => pick.value === "af_heart", "the list shows the service's voice again");

  await page.press("voice-test");
  await until(() => page.playing().length === 1, "the preview plays");
  const { text, voice, speed } = JSON.parse(page.work("/v1/tts")[0]!.body.toString());
  assert.deepEqual([voice, speed], ["af_heart", 1.3]);
  assert.match(text, /this is how I sound/);
  page.document.fire("keydown", { key: "Escape" });
  assert.equal(page.playing().length, 0);
});

// ---- Live mode ----

test("live mode sends what was said, speaks the reply and listens again when it is skipped", async (t) => {
  const page = await open(t, { storage: AGREED });
  page.window.fire("zorro-event", { detail: { type: "history", messages: [{ id: "5" }] } });
  await page.press("voice-live");
  await page.opened(1);
  page.hear(600, 0.5);
  page.hear(1700, 0);
  await until(() => page.submitted.length === 1, "the words are sent");
  assert.deepEqual(page.submitted, [WORDS]);
  assert.equal(page.recording(), false);

  const message = { id: "6", role: "zorro", text: "**Soon.**" };
  page.window.fire("zorro-event", { detail: { type: "message", message } });
  await until(() => page.playing().length === 1, "the reply plays");
  assert.equal(JSON.parse(page.work("/v1/tts")[0]!.body.toString()).text, "Soon.");
  assert.equal(page.recording(), false);
  await page.press("voice-skip");
  assert.equal(page.playing().length, 0);
  await page.opened(2);
  await page.press("voice-live");
  assert.equal(page.recording(), false);
});

// ---- Calls ----

test("a call takes turns with the service: listen, send, speak, skip, listen", async (t) => {
  const page = await open(t);
  await page.call();
  page.hear(300, 0);
  page.hear(600, 0.5);
  assert.equal(page.find("call-cancel").disabled, false);
  page.hear(1400, 0);
  assert.equal(page.phase(), "transcribing");
  assert.equal(page.recording(), false);
  await until(() => page.phase() === "thinking", "the words are sent");
  assert.deepEqual(
    page.sent.map(({ path, body }) => [path, body.text]),
    [["/send", WORDS]],
  );

  page.event({ type: "message", message: { id: "6", role: "owner", text: WORDS } });
  page.event({ type: "message", message: { id: "7", role: "zorro", text: "**Lunch** at noon." } });
  page.event({ type: "live", busy: false });
  await until(() => page.playing().length === 1, "the reply plays");
  assert.equal(page.phase(), "speaking");
  assert.equal(JSON.parse(page.work("/v1/tts")[0]!.body.toString()).text, "Lunch at noon.");
  await page.press("call-cancel");
  assert.equal(page.playing().length, 0);
  await page.opened(2);
  assert.equal(page.phase(), "listening");
  assert.equal(page.counts.recognitions, 0);
  await page.press("call-end");
  assert.equal(page.recording(), false);
});

test("news from the chat does not interrupt what you are saying", async (t) => {
  const page = await open(t);
  await page.call();
  page.hear(600, 0.5);
  page.event({ type: "live", busy: true });
  page.event({ type: "live", busy: false });
  assert.equal(page.phase(), "listening");
  assert.equal(page.recording(), true);
  page.hear(1400, 0);
  await until(() => page.sent.length === 1, "the words are sent");
  await page.press("call-end");
});

test("mute, cancel and leaving a call drop what was being said", async (t) => {
  for (const [name, button, phase] of [
    ["mute", "call-mute", "muted"],
    ["cancel", "call-cancel", "listening"],
    ["end", "call-end", "ready"],
  ] as const)
    await t.test(name, async (t) => {
      const page = await open(t);
      await page.call();
      page.hear(600, 0.5);
      const track = page.tracks[0]!;
      await page.press(button);
      assert.equal(track.live, false);
      assert.equal(page.phase(), phase);
      page.captures[0]!.process([[new Float32Array(128)]]);
      assert.deepEqual([page.uploads().length, page.sent.length], [0, 0]);
      if (phase !== "ready") await page.press("call-end");
    });
});

test("ending a call drops the upload that is under way", { timeout: 10_000 }, async (t) => {
  const slow = hanging();
  const page = await open(t, { answers: { "POST /v1/stt": slow.answer } });
  await page.call();
  page.hear(600, 0.5);
  page.hear(1400, 0);
  await until(() => page.work("/v1/stt").length === 1, "the upload arrives");
  await page.press("call-end");
  await slow.dropped;
  assert.equal(page.sent.length, 0);
});

test("silence that was taken for speech sends nothing and the call goes on", async (t) => {
  const page = await open(t, { answers: { "POST /v1/stt": () => Response.json({ text: " " }) } });
  await page.call();
  page.hear(600, 0.5);
  page.hear(1400, 0);
  await page.opened(2);
  assert.equal(page.phase(), "listening");
  assert.equal(page.sent.length, 0);
  await page.press("call-end");
});

test("a call ends when the service fails, and says why", async (t) => {
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "error", () => {});
  const page = await open(t, { answers: { "POST /v1/stt": () => new Response("", { status: 500 }) } });
  await page.call();
  page.hear(600, 0.5);
  page.hear(1400, 0);
  await until(() => page.phase() === "ready", "the call ends");
  assert.match(page.note(), /HTTP 500.*dropped/);
  assert.deepEqual([page.counts.recognitions, page.sent.length], [0, 0]);
});

test("choosing another kind of speech ends a call, and a call ends dictation", async (t) => {
  const page = await open(t, { storage: AGREED });
  await page.dictate();
  const track = page.tracks[0]!;
  page.text.value = "Kept";
  page.captures.length = 0;
  await page.call();
  assert.equal(track.live, false);
  assert.equal(page.text.value, "Kept");
  page.client.choose("browser");
  assert.equal(page.phase(), "ready");
  assert.match(page.note(), /another kind of speech/);
  assert.equal(page.recording(), false);
});
