/**
 * The clips plugin with the real library for the images, a stand-in for the part of the library that keeps clips, and a
 * stand-in for the ffmpeg program. The contract of `zorro.services.clips` is checked at the end, also against the real
 * library once it offers the service. tests/clip-live.test.ts uses a real ffmpeg.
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
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Script } from "node:vm";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { encodeArgs } from "../plugins/clips/ffmpeg.ts";
import clips from "../plugins/clips/index.ts";
import { drawCard, soundOf, withoutExif } from "../plugins/clips/inputs.ts";
import { readMp4 } from "../plugins/clips/mp4.ts";
import type { AudioExt, ClipLibrary, SavedVideo, StoredAudio } from "../plugins/clips/service.ts";
import { Clips } from "../plugins/clips/state.ts";
import { MAX_RUNS } from "../plugins/clips/work.ts";
import library, { MAX_FILE } from "../plugins/library/index.ts";
import { toWav } from "../plugins/speech/wav.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";

type App = Awaited<ReturnType<typeof openZorro>>;
type View = {
  id: string;
  title: string;
  images: string[];
  seconds: number[];
  length: number;
  status: string;
  error?: string;
  result?: SavedVideo & { href: string };
};
type Overview = { enabled: boolean; problem?: string; clips: View[] };
type Call = { args: string[]; cwd: string; env: string[]; folder: number; files: Record<string, number> };

/** In what the stand-in prints, in Zorro's environment and in faults. It must not come out anywhere. */
const SECRET = "tell-nobody";

function picture(width: number, height: number, color = "#c33", type: "png" | "jpeg" = "png"): Buffer {
  const canvas = createCanvas(width, height);
  const context = canvas.getContext("2d");
  context.fillStyle = color;
  context.fillRect(0, 0, width, height);
  return type === "png" ? canvas.toBuffer("image/png") : canvas.toBuffer("image/jpeg");
}
const sound = (seconds = 1) => Buffer.from(toWav(new Uint8Array(seconds * 32_000)));

function box(type: string, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + body.length);
  head.write(type, 4, "latin1");
  return Buffer.concat([head, body]);
}
/** The structure of an MP4 around a few bytes that are no video. Enough for all that this side checks itself. */
function mp4({ width = 1280, height = 720, seconds = 3, audio = false, profile = 100, mark = "video" } = {}) {
  const header = Buffer.alloc(100);
  header.writeUInt32BE(1000, 12);
  header.writeUInt32BE(seconds * 1000, 16);
  const track = (kind: string, entry: Buffer) => {
    const handler = Buffer.alloc(24);
    handler.write(kind, 8, "latin1");
    const count = Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]);
    return box(
      "trak",
      box("mdia", box("hdlr", handler), box("minf", box("stbl", box("stsd", count, entry)))),
    );
  };
  const visual = Buffer.alloc(78);
  visual.writeUInt16BE(width, 24);
  visual.writeUInt16BE(height, 26);
  const video = track("vide", box("avc1", visual, box("avcC", Buffer.from([1, profile, 0, 31]))));
  const tracks = audio ? [video, track("soun", box("mp4a", Buffer.alloc(28)))] : [video];
  return Buffer.concat([
    box("ftyp", Buffer.from("isom\0\0\x02\0isom", "latin1")),
    box("moov", box("mvhd", header), ...tracks),
    box("mdat", Buffer.from(mark)),
  ]);
}

/** The JSON lines another process has appended to a file so far. One without its newline is still being written. */
function records<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  const complete = readFileSync(path, "utf8").split("\n").slice(0, -1);
  return complete.map((line, index) => {
    try {
      return JSON.parse(line) as T;
    } catch (cause) {
      throw new Error(`Record ${index + 1} in ${path} is malformed: ${line}`, { cause });
    }
  });
}

/** A program that is called like ffmpeg and leaves the prepared clip, or misbehaves as its `mode` says. */
function fakeFfmpeg(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), "zorro-clips-ffmpeg-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const program = join(folder, "ffmpeg");
  writeFileSync(
    program,
    `#!${process.execPath}
const fs = require("node:fs");
const { dirname, join } = require("node:path");
const own = (name) => join(dirname(process.argv[1]), name);
const args = process.argv.slice(2);
const mode = fs.readFileSync(own("mode"), "utf8");
if (args.includes("-encoders")) {
  console.log(" V....D " + (mode === "poor" ? "mpeg4" : "libx264") + "   some words\\n A....D aac   more words");
  process.exit(0);
}
const output = args.at(-1);
const files = Object.fromEntries(fs.readdirSync(".").map((name) => [name, fs.statSync(name).mode & 0o777]));
const call = { args, cwd: process.cwd(), env: Object.keys(process.env), folder: fs.statSync(".").mode & 0o777, files };
fs.appendFileSync(own("calls"), JSON.stringify(call) + "\\n");
if (mode === "fail" || (mode === "unplayable" && output === "-")) {
  console.error(${JSON.stringify(SECRET)});
  process.exit(1);
}
if (mode === "hang") setInterval(() => {}, 1000);
else if (output !== "-" && mode === "link") fs.symlinkSync(own("clip.mp4"), output);
else if (output !== "-" && mode !== "nothing") fs.copyFileSync(own("clip.mp4"), output);
`,
    { mode: 0o755 },
  );
  const fake = {
    program,
    mode: (mode: string) => writeFileSync(join(folder, "mode"), mode),
    /** What it makes from now on. */
    result: (bytes: Buffer) => writeFileSync(join(folder, "clip.mp4"), bytes),
    calls: () => records<Call>(join(folder, "calls")),
    /** Only the calls that make a clip. */
    encodes: () => fake.calls().filter(({ args }) => args.at(-1) !== "-"),
  };
  fake.mode("work");
  fake.result(mp4());
  return fake;
}

/** Stands in for what the library has to offer. It outlives a restart of the app, as the library's files do. */
function fakeShelf() {
  const sounds = new Map<string, StoredAudio[]>();
  const videos = new Map<string, SavedVideo & { bytes: Buffer }>();
  const shelf = {
    videos,
    /** How many of the next calls break. */
    faults: 0,
    refuse: "",
    /** Runs while a clip is being saved. */
    saving: undefined as (() => Promise<unknown>) | undefined,
    putAudio(
      bytes: Buffer,
      ext: AudioExt = "wav",
      id = crypto.randomUUID().replaceAll("-", "").slice(0, 12),
    ) {
      const versions = sounds.get(id) ?? [];
      versions.push({ bytes, ext, version: versions.length + 1 });
      sounds.set(id, versions);
      return id;
    },
  };
  const falter = () => {
    if (shelf.faults <= 0) return;
    shelf.faults--;
    throw Object.assign(new Error(SECRET), { code: "EIO" });
  };
  const service: ClipLibrary = {
    async readAudio(id, version) {
      falter();
      const versions = sounds.get(id) ?? [];
      return versions.find((stored) => stored.version === (version ?? versions.length));
    },
    async saveVideo({ title, bytes, ext, requestId, signal }) {
      falter();
      await shelf.saving?.();
      if (signal?.aborted) return { error: "Stopped." };
      if (shelf.refuse) return { error: shelf.refuse };
      const made = videos.get(requestId);
      if (made) return { id: made.id, version: 1, title: made.title };
      if (ext !== "mp4" || bytes.length > MAX_FILE || !readMp4(bytes)) return { error: "That is no clip." };
      const id = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
      videos.set(requestId, { id, version: 1, title, bytes });
      return { id, version: 1, title };
    },
  };
  const plugin: Plugin = (zorro) => {
    zorro.services.clips = service;
    return {};
  };
  return Object.assign(shelf, { service, plugin });
}

function host(t: TestContext, plugins: Record<string, Plugin>, settings: Config["plugins"]) {
  const home = mkdtempSync(join(tmpdir(), "zorro-clips-"));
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
    plugins: settings,
  };
  let app: App | undefined;
  t.after(async () => {
    await app?.close();
    rmSync(home, { recursive: true, force: true });
  });
  const request = async (path: string, init?: RequestInit) =>
    app!.fetch(new Request(`http://localhost${path}`, init));
  return {
    home,
    request,
    app: () => app!,
    async open() {
      app = await openZorro({ config, home, models, persona: "test", plugins });
    },
    async close() {
      await app?.close();
      app = undefined;
    },
    async upload(name: string, bytes: Buffer, id?: string): Promise<string> {
      const query = `name=${encodeURIComponent(name)}${id === undefined ? "" : `&id=${id}`}`;
      const init = { method: "POST", body: new Uint8Array(bytes) };
      const response = await request(`/library/upload?${query}`, init);
      assert.equal(response.status, 200);
      return (await response.json()).item.id;
    },
  };
}

function fixture(t: TestContext, options: Record<string, unknown> = {}, more: Record<string, Plugin> = {}) {
  const ffmpeg = fakeFfmpeg(t);
  const shelf = fakeShelf();
  const logs: string[] = [];
  t.mock.method(console, "log", (...parts: unknown[]) => {
    logs.push(parts.map(String).join(" "));
  });
  const settings = { clips: { enabled: true, ffmpeg: ffmpeg.program, ...options } };
  const base = host(t, { library, shelf: shelf.plugin, clips, ...more }, settings);
  const post = async (path: string, body: unknown) => {
    const response = await base.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as { clip: View; error?: string } };
  };
  const overview = async () => (await (await base.request("/clips/jobs")).json()) as Overview;
  const f = {
    ...base,
    ffmpeg,
    shelf,
    logs,
    post,
    overview,
    async create(body: Record<string, unknown>) {
      const answer = await post("/clips", body);
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
      return answer.body.clip;
    },
    async until(what: string, check: () => unknown) {
      for (let i = 0; i < 1000; i++) {
        if (await check()) return;
        await delay(10);
      }
      assert.fail(`Not in time: ${what}. ${JSON.stringify(await overview(), null, 1)}`);
    },
    async reached(id: string, status: string): Promise<View> {
      const find = async () => (await overview()).clips.find((clip) => clip.id === id)!;
      await f.until(status, async () => (await find()).status === status);
      return find();
    },
    leftovers: () => (existsSync(join(base.home, "clips")) ? readdirSync(join(base.home, "clips")) : []),
  };
  return f;
}

test("the stand-in tells of a call once its record is complete, and of a malformed record", (t) => {
  const ffmpeg = fakeFfmpeg(t);
  const written = (text: string) => writeFileSync(join(dirname(ffmpeg.program), "calls"), text);
  const call = (output: string): Call => ({ args: [output], cwd: "/", env: [], folder: 0o700, files: {} });
  const [first, second] = [call("one.mp4"), call("two.mp4")];
  const [one, two] = [first, second].map((made) => JSON.stringify(made));
  assert.deepEqual(ffmpeg.calls(), [], "no file yet");
  for (const [text, expected] of [
    ["", []],
    [one!.slice(0, 9), []],
    [one!, []],
    [`${one}\n`, [first]],
    [`${one}\n${two!.slice(0, 9)}`, [first]],
    [`${one}\n${two}\n`, [first, second]],
  ] as const) {
    written(text);
    assert.deepEqual(ffmpeg.calls(), expected, JSON.stringify(text));
  }
  for (const text of [`${one!.slice(0, 9)}\n`, "\n", `${one}\n{\n${two}\n`, `{\n${two!.slice(0, 9)}`]) {
    written(text);
    assert.throws(() => ffmpeg.calls(), /Record [12] in .* is malformed/, JSON.stringify(text));
  }
});

test("switched off or set up wrongly, it says why and starts nothing", async (t) => {
  for (const [options, problem] of [
    [{ enabled: false }, /switched off/],
    [{ enabled: "yes" }, /switched off/],
    [{ ffmpeg: undefined }, /absolute path/],
    [{ ffmpeg: "ffmpeg" }, /absolute path/],
    [{ ffmpeg: "/nonexistent/zorro/ffmpeg" }, /could not be started/],
    [{ timeoutSeconds: 0 }, /timeoutSeconds/],
    [{ timeoutSeconds: 1.5 }, /timeoutSeconds/],
  ] as const) {
    const f = fixture(t, options);
    await f.open();
    const image = await f.upload("red.png", picture(20, 20));
    const state = await f.overview();
    assert.equal(state.enabled, false);
    assert.match(state.problem!, problem);
    assert.equal((await f.request("/clips")).status, 200);
    const answer = await f.post("/clips", { images: [image] });
    assert.equal(answer.status, 409);
    assert.match(answer.body.error!, problem);
    assert.deepEqual(f.ffmpeg.calls(), []);
    await f.close();
    t.mock.restoreAll();
  }
});

test("an ffmpeg without the needed encoders is not used", async (t) => {
  const f = fixture(t);
  f.ffmpeg.mode("poor");
  await f.open();
  assert.match((await f.overview()).problem!, /libx264/);
});

test("without a place to keep clips nothing is started", async (t) => {
  const without: Plugin = (zorro) => {
    delete zorro.services.clips;
    return {};
  };
  const f = fixture(t, {}, { without });
  await f.open();
  assert.match((await f.overview()).problem!, /library/);
  assert.equal((await f.post("/clips", { images: ["0123456789ab"] })).status, 409);
});

test("a clip is made from the chosen images and narration, and kept once", { timeout: 30_000 }, async (t) => {
  process.env.ZORRO_CLIPS_TEST_SECRET = SECRET;
  t.after(() => {
    delete process.env.ZORRO_CLIPS_TEST_SECRET;
  });
  const f = fixture(t);
  await f.open();
  const red = await f.upload("red.png", picture(40, 20));
  const blue = await f.upload("blue.jpg", picture(20, 40, "#33c", "jpeg"));
  const narration = f.shelf.putAudio(sound());
  const made = mp4({ seconds: 5, audio: true });
  f.ffmpeg.result(made);
  const wanted = {
    images: [blue, red, blue],
    seconds: [1, 2.5, 1.5],
    title: "  Our\nholiday ",
    narration,
    requestId: "one",
  };
  const created = await f.create(wanted);
  assert.deepEqual([created.title, created.images, created.length], ["Our holiday", [blue, red, blue], 5]);
  assert.deepEqual(created.seconds, [1, 2.5, 1.5]);
  const { result } = await f.reached(created.id, "done");
  assert.equal(result!.href, `/gallery?view=videos&id=${result!.id}`);
  const [video, ...others] = f.shelf.videos.values();
  assert.deepEqual(others, []);
  assert.deepEqual([video!.id, video!.title, video!.bytes], [result!.id, "Our holiday", made]);

  const [encode, check, ...rest] = f.ffmpeg.calls();
  assert.deepEqual(rest, []);
  assert.deepEqual(Object.keys(encode!.files).sort(), [
    "card-00.png",
    "card-01.png",
    "card-02.png",
    "narration.wav",
  ]);
  assert.deepEqual(new Set(Object.values(encode!.files)), new Set([0o600]));
  assert.equal(encode!.folder, 0o700);
  assert.equal(encode!.env.includes("ZORRO_CLIPS_TEST_SECRET"), false);
  assert.equal(check!.cwd, encode!.cwd);
  assert.ok(check!.args.includes("-xerror"));
  await f.until("the working files are gone", () => f.leftovers().length === 0);

  // The same request again finds the same clip, also after a restart. With other choices it is a mistake.
  await f.close();
  await f.open();
  assert.equal((await f.create(wanted)).id, created.id);
  assert.equal((await f.post("/clips", { ...wanted, seconds: 1 })).status, 409);
  assert.equal(f.ffmpeg.encodes().length, 1);
  assert.equal(f.shelf.videos.size, 1);
});

test("two presses at the same moment make one clip", { timeout: 20_000 }, async (t) => {
  const f = fixture(t);
  await f.open();
  const image = await f.upload("red.png", picture(20, 20));
  const wanted = { images: [image], requestId: "twice" };
  const [first, second] = await Promise.all([f.create(wanted), f.create(wanted)]);
  assert.equal(first!.id, second!.id);
  await f.reached(first!.id, "done");
  assert.equal((await f.overview()).clips.length, 1);
});

test("callers cannot name paths, addresses, options or unusable values", async (t) => {
  const f = fixture(t);
  await f.open();
  const image = await f.upload("red.png", picture(20, 20));
  const images = [image];
  for (const body of [
    {},
    { images: [] },
    { images: image },
    { images: Array.from({ length: 25 }, () => image) },
    { images: ["../../secrets.env"] },
    { images: ["https://example.com/a.png"] },
    { images: [1] },
    { images, seconds: 0.1 },
    { images, seconds: 31 },
    { images, seconds: "3" },
    { images, seconds: [1, 2] },
    { images: Array.from({ length: 11 }, () => image), seconds: 30 },
    { images, narration: "/etc/passwd" },
    { images, style: "diffusion" },
    { images, shape: "1x1" },
    { images, fit: "scale=1:1" },
    { images, title: " " },
    { images, title: 7 },
    { images, requestId: "" },
    { images, output: "/tmp/x.mp4" },
    { images, args: ["-y"] },
  ])
    assert.equal((await f.post("/clips", body)).status, 400, JSON.stringify(body).slice(0, 80));
  const text = await f.request("/clips", { method: "POST", body: "images" });
  assert.equal(text.status, 400);
  assert.deepEqual((await f.overview()).clips, []);
  assert.deepEqual(f.ffmpeg.calls(), []);
});

test("only pictures and sound that can be used are taken", async (t) => {
  const f = fixture(t);
  await f.open();
  const image = await f.upload("red.png", picture(20, 20));
  const svg = await f.upload("shape.svg", Buffer.from('<svg viewBox="0 0 9 9"><path d="M0 0h9"/></svg>'));
  const notes = await f.upload("notes.txt", Buffer.from("hello"));
  assert.equal((await f.post("/clips", { images: [image, svg] })).status, 400);
  assert.equal((await f.post("/clips", { images: [notes] })).status, 404);
  assert.equal((await f.post("/clips", { images: ["000000000000"] })).status, 404);
  assert.equal((await f.post("/clips", { images: [image], narration: "000000000000" })).status, 404);
  const fake = f.shelf.putAudio(Buffer.from("#EXTM3U\nhttp://example.com/a.mp3"), "mp3");
  const answer = await f.post("/clips", { images: [image], narration: fake });
  assert.equal(answer.status, 400);
  assert.match(answer.body.error!, /not a WAV, MP3 or M4A/);
  assert.deepEqual((await f.overview()).clips, []);
});

test("a clip uses the versions it was asked for with", { timeout: 20_000 }, async (t) => {
  const f = fixture(t);
  await f.open();
  const image = await f.upload("red.png", picture(1280, 720, "#f00"));
  f.ffmpeg.mode("hang");
  const blocker = await f.create({ images: [image] });
  // It has read its image by then.
  await f.until("ffmpeg runs", () => f.ffmpeg.encodes().length === 1);
  const narration = f.shelf.putAudio(sound(1));
  const reads: (number | undefined)[] = [];
  t.mock.method(f.shelf.service, "readAudio", async (_id: string, version?: number) => {
    reads.push(version);
    return { bytes: sound(1), ext: "wav" as const, version: version ?? 1 };
  });
  const { id } = await f.create({ images: [image], narration });
  await f.upload("blue.png", picture(1280, 720, "#00f"), image);

  const images: (number | undefined)[] = [];
  const { artifacts } = f.app().zorro.services;
  const { readImage } = artifacts!;
  artifacts!.readImage = (wanted, version) => {
    images.push(version);
    return readImage(wanted, version);
  };
  f.ffmpeg.mode("work");
  f.ffmpeg.result(mp4({ audio: true }));
  await f.post("/clips/cancel", { id: blocker.id });
  await f.reached(id, "done");
  assert.deepEqual(images, [1]);
  assert.deepEqual(reads, [undefined, 1]);
});

test("whatever goes wrong with ffmpeg ends the clip, with a reason and without its words", {
  timeout: 60_000,
}, async (t) => {
  const cases: [mode: string, result: Buffer, expected: RegExp][] = [
    ["fail", mp4(), /could not make this clip/],
    ["nothing", mp4(), /left no clip/],
    ["link", mp4(), /left no clip/],
    ["unplayable", mp4(), /cannot be played/],
    ["work", Buffer.from("not a video"), /not the clip/],
    ["work", mp4().subarray(0, -1), /not the clip/],
    ["work", mp4({ seconds: 2 }), /not the clip/],
    ["work", mp4({ width: 640 }), /not the clip/],
    ["work", mp4({ audio: true }), /not the clip/],
  ];
  const f = fixture(t);
  await f.open();
  const image = await f.upload("red.png", picture(20, 20));
  for (const [mode, result, expected] of cases) {
    f.ffmpeg.mode(mode);
    f.ffmpeg.result(result);
    const { id } = await f.create({ images: [image] });
    assert.match((await f.reached(id, "failed")).error!, expected);
  }
  assert.equal(f.shelf.videos.size, 0);
  assert.equal(JSON.stringify([await f.overview(), f.logs]).includes(SECRET), false);
  await f.until("the working files are gone", () => f.leftovers().length === 0);
});

test("a run that takes too long is stopped", { timeout: 20_000 }, async (t) => {
  const f = fixture(t, { timeoutSeconds: 1 });
  await f.open();
  const image = await f.upload("red.png", picture(20, 20));
  f.ffmpeg.mode("hang");
  const { id } = await f.create({ images: [image] });
  assert.match((await f.reached(id, "failed")).error!, /longer than 1 seconds/);
});

test("a cancel stops the clip being made and those waiting, and a restart makes them after all", {
  timeout: 30_000,
}, async (t) => {
  const f = fixture(t);
  await f.open();
  const image = await f.upload("red.png", picture(20, 20));
  f.ffmpeg.mode("hang");
  const first = await f.create({ images: [image], title: "First" });
  const second = await f.create({ images: [image], title: "Second" });
  await f.reached(first.id, "making");
  await f.until("ffmpeg runs", () => f.ffmpeg.encodes().length === 1);
  await f.reached(second.id, "waiting");

  assert.equal((await f.post("/clips/cancel", { id: second.id })).body.clip.status, "cancelled");
  assert.equal((await f.post("/clips/cancel", { id: first.id })).status, 200);
  await f.reached(first.id, "cancelled");
  assert.equal((await f.post("/clips/cancel", { id: first.id })).body.clip.status, "cancelled");
  assert.equal(f.ffmpeg.encodes().length, 1);
  assert.equal(f.shelf.videos.size, 0);

  f.ffmpeg.mode("work");
  assert.equal((await f.post("/clips/restart", { id: second.id })).body.clip.id, second.id);
  await f.reached(second.id, "done");
  await f.reached(first.id, "cancelled");
  assert.deepEqual(
    [...f.shelf.videos.values()].map(({ title }) => title),
    ["Second"],
  );
  assert.equal((await f.post("/clips/restart", { id: second.id })).status, 409);
  for (const id of ["../jobs", "__proto__", 7, undefined])
    for (const path of ["/clips/cancel", "/clips/restart"])
      assert.equal((await f.post(path, { id })).status, 404, `${path} ${id}`);
});

test("a cancel during the save leaves nothing in the library", { timeout: 20_000 }, async (t) => {
  const f = fixture(t);
  await f.open();
  const image = await f.upload("red.png", picture(20, 20));
  const reached = Promise.withResolvers<void>();
  const go = Promise.withResolvers<void>();
  f.shelf.saving = () => {
    reached.resolve();
    return go.promise;
  };
  const { id } = await f.create({ images: [image] });
  await reached.promise;
  assert.equal((await f.post("/clips/cancel", { id })).body.clip.status, "cancelling");
  go.resolve();
  await f.reached(id, "cancelled");
  assert.equal(f.shelf.videos.size, 0);
});

test("only so many clips can be open", { timeout: 20_000 }, async (t) => {
  const f = fixture(t);
  await f.open();
  const image = await f.upload("red.png", picture(20, 20));
  f.ffmpeg.mode("hang");
  for (let i = 0; i < 5; i++) await f.create({ images: [image] });
  const answer = await f.post("/clips", { images: [image] });
  assert.equal(answer.status, 409);
  assert.match(answer.body.error!, /already being made/);
});

test("a stop interrupts a clip, and the next start makes it", { timeout: 30_000 }, async (t) => {
  const f = fixture(t);
  await f.open();
  const image = await f.upload("red.png", picture(20, 20));
  f.ffmpeg.mode("hang");
  const { id } = await f.create({ images: [image] });
  await f.until("ffmpeg runs", () => f.ffmpeg.encodes().length === 1);
  await f.close();
  // What a crash would leave, and something that is not ours.
  mkdirSync(join(f.home, "clips", `${id}-abcdef`), { recursive: true });
  mkdirSync(join(f.home, "clips", "keep"));

  f.ffmpeg.mode("work");
  await f.open();
  await f.reached(id, "done");
  assert.equal(f.ffmpeg.encodes().length, 2);
  assert.equal(f.shelf.videos.size, 1);
  await f.until("the working files are gone", () => f.leftovers().length === 1);
  assert.deepEqual(f.leftovers(), ["keep"]);
});

test("a clip that is interrupted every time is given up, until the owner restarts it", {
  timeout: 30_000,
}, async (t) => {
  const f = fixture(t);
  await f.open();
  const image = await f.upload("red.png", picture(20, 20));
  f.ffmpeg.mode("hang");
  const { id } = await f.create({ images: [image] });
  await f.until("ffmpeg runs", () => f.ffmpeg.encodes().length === 1);
  const { harness, ctx } = f.app().zorro;
  await harness.commit(async (tx) => {
    (await tx.doc(Clips)).clips[id]!.runs = MAX_RUNS;
  }, ctx);
  await f.close();
  await f.open();
  assert.match((await f.reached(id, "failed")).error!, /interrupted 5 times/);
  assert.equal(f.ffmpeg.encodes().length, 1);

  f.ffmpeg.mode("work");
  await f.post("/clips/restart", { id });
  await f.reached(id, "done");
});

test("a fault of the library is tried again, and its refusal is final", { timeout: 30_000 }, async (t) => {
  const f = fixture(t);
  await f.open();
  const image = await f.upload("red.png", picture(20, 20));
  f.shelf.faults = 2;
  const { id } = await f.create({ images: [image] });
  await f.reached(id, "done");
  assert.equal(f.ffmpeg.encodes().length, 1);

  f.shelf.faults = 100;
  const broken = await f.create({ images: [image] });
  assert.match((await f.reached(broken.id, "failed")).error!, /went wrong on this side/);
  assert.ok(f.logs.some((line) => line.includes("Error EIO")));
  assert.equal(JSON.stringify([await f.overview(), f.logs]).includes(SECRET), false);

  f.shelf.faults = 0;
  f.shelf.refuse = "The library is full.";
  const refused = await f.create({ images: [image] });
  assert.match((await f.reached(refused.id, "failed")).error!, /refused it: The library is full\./);
});

test("the page runs only its own script", async (t) => {
  const f = fixture(t);
  await f.open();
  const page = await f.request("/clips");
  const html = await page.text();
  assert.match(page.headers.get("content-type")!, /text\/html/);
  assert.match(page.headers.get("content-security-policy")!, /script-src 'self'/);
  assert.doesNotMatch(html, /<script>|\son\w+=/);
  const script = await f.request("/clips/app.js");
  assert.match(script.headers.get("content-type")!, /text\/javascript/);
  const code = await script.text();
  new Script(code);
  const used = [...code.matchAll(/\$\("(\w+)"\)/g)].map(([, id]) => id!);
  for (const id of new Set(used)) assert.ok(html.includes(`id="${id}"`), id);
});

test("the ffmpeg command holds only our own names, and fits the library", () => {
  const cards = [
    { file: "card-00.png", frames: 90 },
    { file: "card-01.png", frames: 60 },
  ];
  const size = { width: 1280, height: 720 };
  const after = (args: string[], name: string) => args[args.indexOf(name) + 1]!;
  const still = encodeArgs({ ...size, motion: false, cards });
  assert.match(after(still, "-filter_complex"), /loop=loop=89:.*loop=loop=59:.*concat=n=2/s);
  assert.equal(after(still, "-t"), "5.000");
  assert.equal(after(still, "-pix_fmt"), "yuv420p");
  assert.equal(still.includes("-c:a"), false);
  assert.equal(still.filter((arg) => arg === "-i").length, 2);
  assert.equal(still.filter((arg) => arg === "-protocol_whitelist").length, 2);

  const narration = { file: "narration.wav", format: "wav" };
  const moving = encodeArgs({ ...size, motion: true, cards: [cards[0]!], narration });
  assert.match(
    after(moving, "-filter_complex"),
    /zoompan=.*d=90:s=1280x720.*\[1:a:0\].*atrim=duration=3\.000/s,
  );
  assert.doesNotMatch(after(moving, "-filter_complex"), /concat/);
  assert.equal(after(moving, "-c:a"), "aac");

  const seconds = 300;
  const long = encodeArgs({
    ...size,
    motion: false,
    cards: [{ file: "a.png", frames: seconds * 30 }],
    narration,
  });
  const bits =
    Number(after(long, "-maxrate")) * seconds + Number(after(long, "-bufsize")) + 128_000 * seconds;
  assert.ok(bits / 8 < MAX_FILE, String(bits / 8));
});

/** The color in the middle of a square of a PNG that is divided into three by three. */
async function colors(png: Buffer) {
  const image = await loadImage(png);
  const canvas = createCanvas(image.width, image.height);
  const context = canvas.getContext("2d");
  context.drawImage(image, 0, 0);
  return (column: number, row: number) => {
    const x = Math.floor(((column + 0.5) * image.width) / 3);
    const y = Math.floor(((row + 0.5) * image.height) / 3);
    const [red = 0, green = 0, blue = 0] = context.getImageData(x, y, 1, 1).data;
    return [red, green, blue].map((value) => (value > 127 ? 1 : 0)).join("");
  };
}

test("an image is shown whole between bars, or cut to fill", async () => {
  const frame = { width: 90, height: 30 };
  const red = picture(30, 30, "#f00");
  const padded = await colors(await drawCard(red, "png", frame, "pad"));
  assert.deepEqual([padded(0, 1), padded(1, 1), padded(2, 1)], ["000", "100", "000"]);
  const cropped = await colors(await drawCard(red, "png", frame, "crop"));
  assert.deepEqual([cropped(0, 1), cropped(1, 1), cropped(2, 1)], ["100", "100", "100"]);
  // The size is still there, but nothing after it.
  const broken = Buffer.concat([red.subarray(0, 24), Buffer.from("garbage")]);
  await assert.rejects(drawCard(broken, "png", frame, "pad"), /could not be read/);
  await assert.rejects(drawCard(red, "gif", frame, "pad"), /PNG, JPEG and WebP/);
});

test("a photo is turned the way its camera says, once", async () => {
  // Red on the left, green in the middle and blue on the right.
  const canvas = createCanvas(96, 96);
  const context = canvas.getContext("2d");
  for (const [index, color] of ["#f00", "#0f0", "#00f"].entries()) {
    context.fillStyle = color;
    context.fillRect(index * 32, 0, 32, 96);
  }
  const plain = canvas.toBuffer("image/jpeg");
  const turned = (orientation: number) => {
    const tiff = Buffer.from("MM\0\x2a\0\0\0\x08\0\x01\x01\x12\0\x03\0\0\0\x01\0\0\0\0\0\0\0\0", "latin1");
    tiff.writeUInt16BE(orientation, 18);
    const body = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff]);
    const head = Buffer.from([0xff, 0xe1, 0, 0]);
    head.writeUInt16BE(body.length + 2, 2);
    return Buffer.concat([plain.subarray(0, 2), head, body, plain.subarray(2)]);
  };
  assert.equal(withoutExif(turned(6)).orientation, 6);
  assert.deepEqual(withoutExif(turned(6)).data, plain);
  assert.equal(withoutExif(turned(99)).orientation, 1);
  assert.deepEqual(withoutExif(plain), { data: plain, orientation: 1 });

  const [red, green, blue] = ["100", "010", "001"];
  // Where the first, second and third stripe end up: from left to right, or from top to bottom.
  for (const [orientation, upright, stripes] of [
    [1, true, [red, green, blue]],
    [2, true, [blue, green, red]],
    [3, true, [blue, green, red]],
    [4, true, [red, green, blue]],
    [5, false, [red, green, blue]],
    [6, false, [red, green, blue]],
    [7, false, [blue, green, red]],
    [8, false, [blue, green, red]],
  ] as const) {
    const at = await colors(await drawCard(turned(orientation), "jpg", { width: 96, height: 96 }, "pad"));
    const seen = [0, 1, 2].map((index) => (upright ? at(index, 1) : at(1, index)));
    assert.deepEqual(seen, stripes, String(orientation));
  }
});

test("sound is known by its bytes", () => {
  assert.equal(soundOf(sound()).format, "wav");
  assert.equal(soundOf(Buffer.from("ID3\x04\0\0", "latin1")).format, "mp3");
  assert.equal(soundOf(Buffer.from([0xff, 0xfb, 0x90, 0])).format, "mp3");
  assert.equal(soundOf(Buffer.from("\0\0\0\x20ftypM4A ", "latin1")).format, "mov");
  for (const other of ["", "#EXTM3U", "ffconcat version 1.0"])
    assert.throws(() => soundOf(Buffer.from(other)), /not a WAV/);
});

test("only a whole MP4 with H.264 in 4:2:0 and its index in front is a clip", () => {
  assert.deepEqual(readMp4(mp4()), { width: 1280, height: 720, durationMs: 3000, audio: false });
  assert.equal(readMp4(mp4({ audio: true }))?.audio, true);
  const good = mp4();
  const index = good.indexOf("moov", 0, "latin1") - 4;
  const media = good.indexOf("mdat", 0, "latin1") - 4;
  const [type, moov, mdat] = [good.subarray(0, index), good.subarray(index, media), good.subarray(media)];
  for (const [name, bytes] of Object.entries({
    empty: Buffer.alloc(0),
    "cut off": good.subarray(0, -1),
    "something after it": Buffer.concat([good, Buffer.from("x")]),
    "index at the end": Buffer.concat([type, mdat, moov]),
    "no media": Buffer.concat([type, moov]),
    "no index": Buffer.concat([type, mdat]),
    "4:4:4": mp4({ profile: 244 }),
    "no length": mp4({ seconds: 0 }),
    "no size": mp4({ width: 0 }),
  }))
    assert.equal(readMp4(bytes), undefined, name);
});

// ---- The contract of zorro.services.clips ----

type Shelf = { service: ClipLibrary; put(name: string, bytes: Buffer, id?: string): Promise<string> };

/** What service.ts asks of the library. */
async function contract({ service, put }: Shelf) {
  const [first, second] = [sound(1), sound(2)];
  const id = await put("Story.wav", first);
  assert.deepEqual(await service.readAudio(id), { bytes: first, ext: "wav", version: 1 });
  await put("Story.wav", second, id);
  assert.deepEqual(await service.readAudio(id), { bytes: second, ext: "wav", version: 2 });
  assert.deepEqual(await service.readAudio(id, 1), { bytes: first, ext: "wav", version: 1 });
  for (const version of [0, 3, -1, 1.5]) assert.equal(await service.readAudio(id, version), undefined);
  for (const other of ["000000000000", "", "../../zorro.sqlite", "__proto__"])
    assert.equal(await service.readAudio(other), undefined, other);

  const video = { title: "Holiday", bytes: mp4(), ext: "mp4", requestId: "clip:one" } as const;
  const saved = await service.saveVideo(video);
  assert.ok(!("error" in saved), JSON.stringify(saved));
  assert.deepEqual(saved, { id: saved.id, version: 1, title: "Holiday" });
  assert.match(saved.id, /^[0-9a-f]{12}$/);
  // A clip is no narration.
  assert.equal(await service.readAudio(saved.id), undefined);
  assert.deepEqual(await service.saveVideo(video), saved);
  assert.deepEqual(await service.saveVideo({ ...video, title: "Other", bytes: mp4({ mark: "x" }) }), saved);
  const next = await service.saveVideo({ ...video, requestId: "clip:two" });
  assert.ok(!("error" in next) && next.id !== saved.id);

  for (const [name, bytes] of Object.entries({
    text: Buffer.from("not a video"),
    "a clip that is cut off": mp4().subarray(0, -1),
    "too much": Buffer.concat([mp4(), box("free", Buffer.alloc(MAX_FILE))]),
  }))
    assert.ok("error" in (await service.saveVideo({ ...video, bytes, requestId: `clip:${name}` })), name);

  const stopped = { ...video, requestId: "clip:stopped" };
  assert.ok("error" in (await service.saveVideo({ ...stopped, signal: AbortSignal.abort() })));
  const again = await service.saveVideo({ ...stopped, title: "Again" });
  // Had the first one been kept, this would have its title.
  assert.ok(!("error" in again) && again.title === "Again");
}

test("the stand-in keeps to the contract", async () => {
  const { service, putAudio } = fakeShelf();
  await contract({ service, put: async (_name, bytes, id) => putAudio(bytes, "wav", id) });
});

test("the library keeps to the contract", async (t) => {
  const app = host(t, { library }, {});
  await app.open();
  const service = app.app().zorro.services.clips;
  if (!service) return t.skip("The library does not offer zorro.services.clips yet.");
  await contract({ service, put: app.upload });
  const image = await app.upload("red.png", picture(20, 20));
  const notes = await app.upload("notes.txt", Buffer.from("hello"));
  for (const id of [image, notes]) assert.equal(await service.readAudio(id), undefined);
  const { items } = await (await app.request("/library")).json();
  const holiday = items.find((item: { title: string }) => item.title === "Holiday");
  assert.deepEqual([holiday.type, holiday.ext, holiday.by], ["file", "mp4", "zorro"]);
});
