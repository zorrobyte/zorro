/**
 * The speech plugin with the engine of the Mac. `say` and Python are small stand-ins, so this runs on any system and
 * makes no sound. The last test uses the real ones and runs only when ZORRO_TEST_MAC_SPEECH is 1.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import library from "../plugins/library/index.ts";
import speech, { createSpeech } from "../plugins/speech/index.ts";
import { parseVoices, type System } from "../plugins/speech/local.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import type { Zorro } from "../src/plugin.ts";

const SCRIPT = fileURLToPath(new URL("../plugins/speech/transcribe.py", import.meta.url));
const WORDS = "The heron waits by the pond.";
const SECRET = "ZORRO_TEST_MAC_SECRET";
const VOICES = `Amélie              fr_CA    # Bonjour! Je m’appelle Amélie.
Eddy (English (US)) en_US    # Hello! My name is Eddy.
Samantha            en_US    # Hello! My name is Samantha.
`;

/** Built by hand, so the plugin's own WAV code is not what checks it. */
function wav(samples: number, rate = 24_000): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "latin1");
  header.writeUInt32LE(36 + samples * 2, 4);
  header.write("WAVEfmt ", 8, "latin1");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "latin1");
  header.writeUInt32LE(samples * 2, 40);
  return Buffer.concat([header, Buffer.alloc(samples * 2, 7)]);
}

/** One start of a stand-in, except for a list of voices or a check. */
type Start = {
  who: "say" | "python";
  pid: number;
  cwd: string;
  args: string[];
  env: Record<string, string>;
  /** In base64. */
  input: string;
  /** Who may open the folder of the sound file. */
  mode?: number;
};

const HANG = "setInterval(() => {}, 1000);";
/** In the stand-in for `say`, `out` is the sound file. */
const spoken = (bytes: Buffer) =>
  `fs.writeFileSync(out, Buffer.from("${bytes.toString("base64")}", "base64"));`;
const printed = (answer: unknown) =>
  `process.stdout.write(${JSON.stringify(typeof answer === "string" ? answer : JSON.stringify(answer))});`;

type Behaviour = { say?: string; python?: string; voices?: string; check?: unknown };

/** A home with a model and the two stand-ins. The behaviours are JavaScript that runs once the input was read. */
function workspace(t: TestContext, behaviour: Behaviour = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "zorro-mac-speech-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const log = join(root, "starts.jsonl");
  const program = (who: Start["who"], quick: string, body: string) => {
    const path = join(root, who);
    writeFileSync(
      path,
      `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const out = args[args.indexOf("-o") + 1];
${quick}
else {
  const input = fs.readFileSync(0).toString("base64");
  const mode = args.includes("-o") ? fs.statSync(require("node:path").dirname(out)).mode & 0o777 : undefined;
  const start = { who: "${who}", pid: process.pid, cwd: process.cwd(), args, env: process.env, input, mode };
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(start) + "\\n");
  ${body}
}
`,
      { mode: 0o755 },
    );
    return path;
  };
  const say = program(
    "say",
    `if (args.join(" ") === "-v ?") ${printed(behaviour.voices ?? VOICES)}`,
    behaviour.say ?? spoken(wav(240)),
  );
  const python = program(
    "python",
    `if (args.at(-1) === "--check") ${printed(behaviour.check ?? { ready: true })}`,
    behaviour.python ?? printed({ text: WORDS, language: "en" }),
  );
  const model = writeModel(join(root, "model"));
  const starts = (): Start[] =>
    existsSync(log)
      ? readFileSync(log, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
  const system: System = { platform: "darwin", say };
  return { root, starts, system, python, model, options: { engine: "mac", enabled: true, python, model } };
}

function writeModel(folder: string, config: Record<string, unknown> = {}, weights = "weights.safetensors") {
  mkdirSync(folder, { recursive: true });
  const turbo = { n_mels: 128, n_vocab: 51_866, n_audio_layer: 32, n_text_layer: 4 };
  writeFileSync(join(folder, "config.json"), JSON.stringify({ ...turbo, ...config }));
  writeFileSync(join(folder, weights), "weights");
  return folder;
}

const zorroWith = (plugins: Config["plugins"] = {}) => {
  const logged: string[] = [];
  const log = (_plugin: string, message: string) => void logged.push(message);
  return { zorro: { config: { owner: "Owner", plugins }, log } as unknown as Zorro, logged };
};

/** The routes of the plugin, without the rest of Zorro. */
function routesOf(t: TestContext, options: Record<string, unknown>, system?: System) {
  const { zorro, logged } = zorroWith();
  const parts = createSpeech(zorro, options, system);
  t.after(() => parts.stop?.());
  const call = async (route: string, init: RequestInit = {}) => {
    const [method, path] = route.split(" ") as [string, string];
    const handler = parts.routes![`${method} ${path.split("?")[0]}`]!;
    return handler(new Request(`http://localhost${path}`, { ...init, method }));
  };
  const speak = (body: unknown, signal?: AbortSignal) =>
    call("POST /speech/tts", {
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
  const hear = (body: Buffer, query = "", signal?: AbortSignal) =>
    call(`POST /speech/stt${query}`, {
      headers: { "content-type": "audio/pcm" },
      body: new Uint8Array(body),
      signal,
    });
  const status = async () => (await call("GET /speech/status")).json();
  return { parts, logged, call, speak, hear, status };
}

function mac(t: TestContext, behaviour?: Behaviour) {
  const space = workspace(t, behaviour);
  return { ...space, ...routesOf(t, space.options, space.system) };
}

const alive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

async function until(done: () => boolean, what: string) {
  for (let i = 0; i < 400; i++) {
    if (done()) return;
    await sleep(25);
  }
  assert.fail(`Timed out: ${what}`);
}

const folderOf = ({ args }: Start) => dirname(args[args.indexOf("-o") + 1]!);
/** Neither the program nor its sound is left. */
function assertGone(start: Start) {
  assert.equal(alive(start.pid), false, "The program still runs");
  if (start.who === "say") assert.equal(existsSync(folderOf(start)), false, "The sound file is still there");
}

test("the Mac speaks only when it is chosen and switched on", async (t) => {
  const { options, system, starts } = workspace(t);
  const cases: [Record<string, unknown>, System, RegExp][] = [
    [{ ...options, enabled: undefined }, system, /speech\.enabled/],
    [{ ...options, enabled: false }, system, /switched off/],
    [{ ...options, python: undefined }, system, /both/],
    [{ ...options, model: undefined }, system, /both/],
    [options, { ...system, platform: "linux" }, /macOS/],
    // The same settings without the choice of an engine mean Friday, which is not set up here.
    [{ ...options, engine: undefined }, system, /not set up/],
    [{ ...options, engine: "friday" }, system, /not set up/],
  ];
  for (const [given, on, detail] of cases) {
    const { status, speak, hear, call, parts } = routesOf(t, given, on);
    const found = await status();
    assert.deepEqual([found.enabled, found.ready], [false, false]);
    assert.match(found.detail, detail);
    assert.deepEqual(await (await call("GET /speech/voices")).json(), { enabled: false, voices: [] });
    assert.equal((await speak({ text: WORDS })).status, 503);
    assert.equal((await hear(Buffer.alloc(2))).status, 503);
    assert.equal(parts.extension, undefined);
  }
  assert.deepEqual(starts(), []);
});

test("settings that can never work stop the start", (t) => {
  const { options, system } = workspace(t);
  const { zorro } = zorroWith();
  const refused: [Record<string, unknown>, RegExp][] = [
    [{ engine: "windows" }, /friday or mac/],
    [{ engine: true }, /friday or mac/],
    [{ enabled: "yes" }, /true or false/],
    [{ python: "python3" }, /speech\.python must be an absolute path/],
    [{ python: 3 }, /speech\.python must be an absolute path/],
    [{ model: "mlx-community/whisper-large-v3-turbo" }, /speech\.model must be an absolute path/],
  ];
  for (const [wrong, reason] of refused)
    assert.throws(() => createSpeech(zorro, { ...options, ...wrong }, system), reason);
});

test("the engine can be switched while the settings of both stay", async (t) => {
  const { options, system, starts } = workspace(t);
  const token = "ZORRO_TEST_SWITCH_TOKEN";
  process.env[token] = "test-token";
  t.after(() => delete process.env[token]);
  const asked: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    asked.push(url);
    return new Response(new Uint8Array(wav(480)));
  });
  const both = { ...options, url: "http://127.0.0.1:7740", tokenEnv: token };

  const local = await routesOf(t, both, system).speak({ text: WORDS });
  assert.deepEqual(Buffer.from(await local.arrayBuffer()), wav(240));
  assert.deepEqual([asked.length, starts().length], [0, 1]);

  for (const engine of ["friday", undefined]) {
    const remote = await routesOf(t, { ...both, engine }, system).speak({ text: WORDS });
    assert.deepEqual(Buffer.from(await remote.arrayBuffer()), wav(480));
  }
  assert.deepEqual(asked, Array(2).fill("http://127.0.0.1:7740/v1/tts"));
  assert.equal(starts().length, 1);
  const off = await routesOf(t, { ...both, engine: "friday", enabled: false }, system).status();
  assert.match(off.detail, /switched off/);
});

test("status tells what is missing and that everything stays here", async (t) => {
  const { status, model, python } = mac(t);
  const ready = await status();
  assert.deepEqual([ready.enabled, ready.ready, ready.local], [true, true, true]);
  assert.match(ready.detail, /this Mac only/);

  const unready = async (detail: RegExp) => {
    const found = await status();
    assert.deepEqual([found.enabled, found.ready, found.local], [true, false, true]);
    assert.match(found.detail, detail);
  };
  for (const other of [{ n_text_layer: 32 }, { n_mels: 80 }, { n_vocab: 51_865 }]) {
    writeModel(model, other);
    await unready(/speech\.model/);
  }
  writeModel(model);
  writeFileSync(join(model, "weights.safetensors"), "");
  await unready(/speech\.model/);
  writeModel(model, {}, "weights.npz");
  assert.equal((await status()).ready, true);
  writeFileSync(join(model, "config.json"), "{");
  await unready(/speech\.model/);
  writeModel(model);
  chmodSync(python, 0o644);
  await unready(/speech\.python/);
  rmSync(python);
  await unready(/speech\.python/);

  assert.match((await mac(t, { check: { error: "packages" } }).status()).detail, /mlx_whisper/);
  assert.match((await mac(t, { voices: "" }).status()).detail, /no voices/);
  assert.equal((await mac(t, { check: "[]" }).status()).ready, false);
});

test("voices get ids that a request can carry", async (t) => {
  const { call } = mac(t);
  assert.deepEqual(await (await call("GET /speech/voices")).json(), {
    enabled: true,
    voices: [
      { id: "amelie_fr_ca", name: "Amélie", lang: "fr-CA" },
      { id: "eddy_english_us_en_us", name: "Eddy (English (US))", lang: "en-US" },
      { id: "samantha_en_us", name: "Samantha", lang: "en-US" },
    ],
  });

  const odd = `Majed               ar_001    # مرحبًا
Fiona               en_GB_U_SD@sd=gbsct    # Hello
Fiona               en-GB    # The same id
Bad News            en_US    # The light you see # at the end
瀚                  zh_CN    # 你好
no language here
`;
  assert.deepEqual(
    parseVoices(odd).map(({ id, name, lang }) => [id, name, lang]),
    [
      ["majed_ar_001", "Majed", "ar-001"],
      ["fiona_en_gb", "Fiona", "en-GB"],
      ["bad_news_en_us", "Bad News", "en-US"],
    ],
  );
});

test("a text is spoken into a private file that is gone afterwards", async (t) => {
  process.env[SECRET] = "stays here";
  t.after(() => delete process.env[SECRET]);
  const { speak, starts } = mac(t);
  // Shell syntax, an option and a path are only words.
  const text = '--output-file=/tmp/x $(touch /tmp/x) `id` "; é 鷺';
  const response = await speak({ text, voice: "eddy_english_us_en_us", speed: 1.5 });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "audio/wav");
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), wav(240));

  const [start, ...others] = starts();
  assert.ok(start);
  assert.equal(others.length, 0);
  assert.deepEqual(start.args, [
    "-v",
    "Eddy (English (US))",
    "-r",
    "263",
    "-o",
    join(folderOf(start), "speech.wav"),
    "--file-format=WAVE",
    "--data-format=LEI16@24000",
    "-f",
    "-",
  ]);
  assert.equal(Buffer.from(start.input, "base64").toString(), text);
  assert.equal(start.mode, 0o700);
  assert.equal(start.cwd, "/");
  assert.equal(start.env[SECRET], undefined);
  assertGone(start);

  await speak({ text: WORDS });
  assert.equal(starts()[1]!.args[0], "-o", "The usual voice and speed need no options");
});

test("commands to the voice inside a text are read as text", async (t) => {
  const { speak, starts } = mac(t);
  assert.equal((await speak({ text: "a [[rate 500]] b [[[slnc 9999]]] c [1] d" })).status, 200);
  const input = Buffer.from(starts()[0]!.input, "base64").toString();
  assert.equal(input, "a [ [rate 500] ] b [ [ [slnc 9999] ] ] c [1] d");
});

test("wrong requests start nothing", async (t) => {
  const { speak, hear, starts } = mac(t);
  for (const body of [
    { text: "" },
    { text: "a\u0000b" },
    { text: "Hi", voice: "../voice" },
    { text: "Hi", voice: "-o" },
    { text: "Hi", voice: "af_heart" },
    { text: "Hi", speed: 3 },
  ])
    assert.equal((await speak(body)).status, 400, JSON.stringify(body));
  assert.equal((await speak({ text: "x".repeat(8001) })).status, 413);
  assert.equal((await hear(Buffer.alloc(3))).status, 400);
  assert.equal((await hear(wav(10))).status, 415);
  assert.equal((await hear(Buffer.alloc(2), "?language=--check")).status, 400);
  assert.deepEqual(starts(), []);
});

test("samples reach the model unchanged, with the language and the folder", async (t) => {
  const { hear, starts, model } = mac(t);
  const pcm = Buffer.alloc(32_000, 5);
  const response = await hear(pcm, "?language=en-US");
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { text: WORDS, language: "en", durationMs: 1000 });
  assert.equal((await hear(pcm)).status, 200);
  const [first, second] = starts();
  assert.deepEqual(first!.args, ["-I", "-B", SCRIPT, model, "en"]);
  assert.deepEqual(second!.args, ["-I", "-B", SCRIPT, model, "auto"]);
  assert.deepEqual(Buffer.from(first!.input, "base64"), pcm);
  assert.equal(first!.env.HF_HUB_OFFLINE, "1");

  rmSync(model, { recursive: true });
  assert.equal((await hear(pcm)).status, 503);
  assert.equal(starts().length, 2, "Without the model nothing is started");
});

test("failures are fixed sentences without the text", async (t) => {
  const loud = `process.stderr.write("${WORDS}"); process.stdout.write("${WORDS}");`;
  const python: [string, number][] = [
    [`${loud} process.exitCode = 1;`, 502],
    [loud, 502],
    [printed({ language: "en" }), 502],
    [`process.stdout.write("1".repeat(3 * 1024 * 1024)); ${HANG}`, 502],
    [printed({ error: "packages" }), 503],
    [printed({ error: "model" }), 503],
    [printed({ error: "language" }), 400],
  ];
  const say: [string, number][] = [
    [`${loud} process.exitCode = 1;`, 502],
    ["", 502],
    [spoken(wav(0)), 502],
    [spoken(wav(240, 22_050)), 502],
    [spoken(wav(240).subarray(0, 100)), 502],
  ];
  const check = async (response: Response, status: number, logged: string[], body: string) => {
    assert.equal(response.status, status, body);
    const { error } = await response.json();
    assert.ok(error && !error.includes(WORDS), error);
    assert.deepEqual(logged, status >= 500 ? [error] : []);
  };
  for (const [body, status] of python) {
    const { hear, logged, starts } = mac(t, { python: body });
    await check(await hear(Buffer.alloc(2)), status, logged, body);
    assertGone(starts()[0]!);
  }
  for (const [body, status] of say) {
    const { speak, logged, starts } = mac(t, { say: body });
    await check(await speak({ text: WORDS }), status, logged, body);
    assertGone(starts()[0]!);
  }
});

test("a sound that grows too large is stopped", { timeout: 20_000 }, async (t) => {
  // A sparse file, so nothing is really written.
  const grow = 'fs.writeFileSync(out, ""); fs.truncateSync(out, 50 * 1024 * 1024 + 2);';
  for (const body of [grow, `${grow} ${HANG}`]) {
    const { speak, starts } = mac(t, { say: body });
    const response = await speak({ text: WORDS });
    assert.equal(response.status, 502);
    assert.match((await response.json()).error, /too long/);
    assertGone(starts()[0]!);
  }
});

test("leaving and stopping end the program and remove the sound", { timeout: 20_000 }, async (t) => {
  // Asking nicely is not enough for this one.
  const stubborn = `process.on("SIGTERM", () => {}); ${HANG}`;
  for (const name of ["speak", "hear"] as const)
    for (const how of ["leave", "stop"]) {
      const { speak, hear, starts, parts } = mac(t, { say: stubborn, python: stubborn });
      const caller = new AbortController();
      const pending =
        name === "speak" ? speak({ text: WORDS }, caller.signal) : hear(Buffer.alloc(2), "", caller.signal);
      await until(() => starts().length === 1, "the start");
      if (how === "leave") caller.abort();
      else await parts.stop?.();
      assert.equal((await pending).status, 499, `${name}, ${how}`);
      assertGone(starts()[0]!);
    }
});

test("a program that does not finish is given up", { timeout: 20_000 }, async (t) => {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const limits: number[] = [];
  t.mock.method(AbortSignal, "timeout", (milliseconds: number) => {
    limits.push(milliseconds);
    return timeout(1_500);
  });
  const { speak, hear, starts } = mac(t, { say: HANG, python: HANG });
  for (const response of [await speak({ text: WORDS }), await hear(Buffer.alloc(2))]) {
    assert.equal(response.status, 504);
    assert.match((await response.json()).error, /too long/);
  }
  assert.deepEqual(limits, [240_000, 180_000]);
  for (const start of starts()) assertGone(start);
});

test("only two things run at once, and a place is free again afterwards", { timeout: 20_000 }, async (t) => {
  const { speak, hear, status, starts } = mac(t, { say: HANG });
  const caller = new AbortController();
  const pending = [1, 2].map(() => speak({ text: WORDS }, caller.signal));
  await until(() => starts().length === 2, "both starts");
  for (const refused of [await speak({ text: WORDS }), await hear(Buffer.alloc(2))]) {
    assert.equal(refused.status, 429);
    assert.match((await refused.json()).error, /busy/);
  }
  assert.equal((await status()).ready, true, "Status needs no place");
  assert.equal(starts().length, 2);
  caller.abort();
  for (const response of await Promise.all(pending)) assert.equal(response.status, 499);
  assert.equal((await hear(Buffer.alloc(2))).status, 200);
});

test("a narrated text is kept in the library", { timeout: 30_000 }, async (t) => {
  const { options, system, starts } = workspace(t);
  const home = mkdtempSync(join(tmpdir(), "zorro-mac-home-"));
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const chosen = faux.getModel();
  const config: Config = {
    owner: "Owner",
    timezone: "UTC",
    port: 7800,
    model: `${chosen.provider}/${chosen.id}`,
    thinking: "off",
    providers: {},
    plugins: { speech: options },
  };
  const app = await openZorro({
    config,
    home,
    models,
    persona: "test",
    plugins: { library, speech: (zorro, given) => createSpeech(zorro, given, system) },
  });
  t.after(async () => {
    await app.close();
    rmSync(home, { recursive: true, force: true });
  });
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("speech_narrate", { title: "Heron", text: WORDS }), {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("Done."),
  ]);
  const { main, message, ctx } = app.zorro;
  const submission = await main.submit(message("Please narrate this.", "owner"), ctx);
  assert.equal((await submission.wait(ctx)).status, "done");

  const get = async (path: string) => app.fetch(new Request(`http://localhost${path}`));
  const { items } = await (await get("/library")).json();
  assert.deepEqual(
    items.map(({ title, ext }: { title: string; ext: string }) => [title, ext]),
    [["Heron", "wav"]],
  );
  const file = await get(`/library/file?id=${items[0].id}`);
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), wav(240));
  assert.equal(Buffer.from(starts()[0]!.input, "base64").toString(), WORDS);
});

/** Small stand-ins for the parts of numpy and mlx_whisper that transcribe.py uses. */
const NUMPY = `import struct

class Samples(list):
    def astype(self, kind):
        assert kind == "float32"
        return Samples(float(value) for value in self)
    def __truediv__(self, divisor):
        return Samples(value / divisor for value in self)

def frombuffer(data, dtype):
    assert dtype == "<i2"
    return Samples(struct.unpack("<%dh" % (len(data) // 2), data))
`;
const MLX_WHISPER = `import json, os, socket

print("a library that prints")

def transcribe(audio, *, path_or_hf_repo, language, condition_on_previous_text):
    assert os.environ["HF_HUB_OFFLINE"] == "1" and condition_on_previous_text is False
    if language == "fr":
        try:
            socket.create_connection(("127.0.0.1", 9), 1)
        except OSError as error:
            if str(error) == "The network is off":
                raise
    return {"text": " " + json.dumps([list(audio), path_or_hf_repo]) + " ", "language": language or "de"}
`;

test("transcribe.py keeps to its protocol and has no network", (t) => {
  if (spawnSync("python3", ["-c", "import sys; sys.exit(sys.version_info < (3, 8))"]).status !== 0)
    return t.skip("needs python3");
  const { root, model } = workspace(t);
  const stubs = join(root, "stubs");
  const broken = join(root, "broken");
  for (const [folder, code] of [
    [stubs, MLX_WHISPER],
    [broken, "raise ImportError('not here')\n"],
  ] as const) {
    mkdirSync(join(folder, "mlx_whisper"), { recursive: true });
    writeFileSync(join(folder, "numpy.py"), NUMPY);
    writeFileSync(join(folder, "mlx_whisper", "__init__.py"), code);
    writeFileSync(join(folder, "mlx_whisper", "tokenizer.py"), 'LANGUAGES = {"en": "", "fr": ""}\n');
  }
  const harness =
    "import runpy, sys; sys.path.insert(0, sys.argv[1]); sys.argv = sys.argv[2:]; runpy.run_path(sys.argv[0], run_name='__main__')";
  const run = (packages: string, args: string[], input = Buffer.alloc(0)) => {
    const command = ["-I", "-B", "-c", harness, packages, SCRIPT, ...args];
    const { status, stdout } = spawnSync("python3", command, { input, timeout: 30_000 });
    return { status, answer: stdout.length ? JSON.parse(stdout.toString()) : undefined };
  };

  // The samples 0, 16384 and -32768.
  const pcm = Buffer.from([0x00, 0x00, 0x00, 0x40, 0x00, 0x80]);
  const text = JSON.stringify([[0, 0.5, -1], model]);
  for (const [language, heard] of [
    ["en", "en"],
    ["auto", "de"],
  ] as const) {
    const { status, answer } = run(stubs, [model, language], pcm);
    assert.equal(status, 0);
    assert.equal(answer.language, heard);
    assert.equal(JSON.stringify(JSON.parse(answer.text)), text);
  }
  assert.deepEqual(run(stubs, [model, "fr"], pcm), { status: 0, answer: { error: "model" } });
  assert.deepEqual(run(stubs, [model, "xx"], pcm), { status: 0, answer: { error: "language" } });
  assert.deepEqual(run(stubs, ["mlx-community/whisper", "en"], pcm).answer, { error: "model" });
  assert.deepEqual(run(broken, [model, "en"], pcm), { status: 0, answer: { error: "packages" } });
  for (const wrong of [Buffer.alloc(0), Buffer.alloc(3), Buffer.alloc(3_840_002)])
    assert.deepEqual(run(stubs, [model, "en"], wrong), { status: 1, answer: undefined });
  assert.deepEqual(run(stubs, ["--check"]), { status: 0, answer: { ready: true } });
});

const { ZORRO_TEST_MAC_SPEECH, ZORRO_TEST_MAC_PYTHON, ZORRO_TEST_MAC_MODEL } = process.env;
const real = {
  skip: ZORRO_TEST_MAC_SPEECH === "1" ? false : "set ZORRO_TEST_MAC_SPEECH=1 to use the real programs",
  timeout: 5 * 60_000,
};
test("this Mac speaks a sentence and hears it again", real, async (t) => {
  assert.ok(ZORRO_TEST_MAC_PYTHON, "Set ZORRO_TEST_MAC_PYTHON");
  assert.ok(ZORRO_TEST_MAC_MODEL, "Set ZORRO_TEST_MAC_MODEL");
  const options = {
    engine: "mac",
    enabled: true,
    python: ZORRO_TEST_MAC_PYTHON,
    model: ZORRO_TEST_MAC_MODEL,
  };
  const { zorro } = zorroWith();
  assert.ok(await speech(zorro, options));
  const { status, call, speak, hear } = routesOf(t, options);
  const found = await status();
  assert.equal(found.ready, true, found.detail);
  const { voices } = await (await call("GET /speech/voices")).json();
  // The list also has novelty voices, which even a person can hardly understand. An enhanced voice is as good.
  const voice = ["Samantha", "Alex", "Ava", "Allison", "Susan", "Tom", "Daniel", "Karen"]
    .map((clear) =>
      voices.find(
        ({ name, lang }: { name: string; lang: string }) =>
          lang.startsWith("en-") && (name === clear || name.startsWith(`${clear} (`)),
      ),
    )
    .find(Boolean);
  assert.ok(voice, "This Mac has none of the clear English voices");

  const text =
    "On Saturday morning, the children walked through the garden to the library and borrowed a book about dolphins.";
  const response = await speak({ text, voice: voice.id, speed: 0.9 });
  assert.equal(response.status, 200);
  const sound = Buffer.from(await response.arrayBuffer());
  const folder = mkdtempSync(join(tmpdir(), "zorro-mac-real-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const [spokenFile, heardFile] = [join(folder, "spoken.wav"), join(folder, "heard.wav")];
  writeFileSync(spokenFile, sound);
  const convert = ["-f", "WAVE", "-d", "LEI16@16000", spokenFile, heardFile];
  assert.equal(spawnSync("/usr/bin/afconvert", convert).status, 0);
  const converted = readFileSync(heardFile);
  const data = converted.indexOf("data", 12, "latin1");
  const pcm = converted.subarray(data + 8, data + 8 + converted.readUInt32LE(data + 4));
  const heard = await hear(pcm, "?language=en");
  assert.equal(heard.status, 200);
  assert.match(
    (await heard.json()).text,
    /\bsaturday\b.*\bchildren\b.*\bgarden\b.*\blibrary\b.*\bdolphins\b/is,
  );
});
