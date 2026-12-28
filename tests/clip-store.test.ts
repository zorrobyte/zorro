/** `zorro.services.clips` of the real library, as the clips plugin uses it. The videos are only built, never played. */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { readMp4 } from "../plugins/clips/mp4.ts";
import type { ClipLibrary, SavedVideo } from "../plugins/clips/service.ts";
import library, { MAX_FILE } from "../plugins/library/index.ts";
import { Index } from "../plugins/library/records.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";

type App = Awaited<ReturnType<typeof openZorro>>;
type Entry = {
  id: string;
  title: string;
  type: string;
  ext: string;
  version: number;
  by: string;
  size: number;
};
type Video = Parameters<ClipLibrary["saveVideo"]>[0];

const model = await import(new URL("../plugins/gallery/model.js", import.meta.url).href);

function box(type: string, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + body.length, 0);
  header.write(type, 4, "latin1");
  return Buffer.concat([header, body]);
}

/** The same box with its size in 64 bits, as writers do for large ones. */
function wideBox(type: string, body: Buffer): Buffer {
  const header = Buffer.alloc(16);
  header.writeUInt32BE(1, 0);
  header.write(type, 4, "latin1");
  header.writeBigUInt64BE(BigInt(16 + body.length), 8);
  return Buffer.concat([header, body]);
}

const FTYP = box("ftyp", Buffer.from("isom\0\0\0\0isom", "latin1"));
/** Three seconds, in thousandths. */
const LENGTH = Buffer.alloc(100);
LENGTH.writeUInt32BE(1000, 12);
LENGTH.writeUInt32BE(3000, 16);
const HEADER = box("mvhd", LENGTH);
function track(kind: string, entry: Buffer): Buffer {
  const handler = box("hdlr", Buffer.alloc(8), Buffer.from(kind, "latin1"), Buffer.alloc(13));
  const samples = box("stsd", Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]), entry);
  return box("trak", box("mdia", handler, box("minf", box("stbl", samples))));
}
const SIZE = Buffer.alloc(78);
SIZE.writeUInt16BE(1280, 24);
SIZE.writeUInt16BE(720, 26);
const SETTINGS = box("avcC", Buffer.from([1, 100, 0, 31]));
const PICTURE = track("vide", box("avc1", SIZE, SETTINGS));
const SOUND = track("soun", box("mp4a", Buffer.alloc(28)));
const SOUND_AND_PICTURE = box("moov", HEADER, SOUND, PICTURE);
/** A video whose content differs with `shade`. */
const mp4 = (shade = 1) => Buffer.concat([FTYP, SOUND_AND_PICTURE, box("mdat", Buffer.alloc(32, shade))]);

function fixture(t: TestContext, plugin: Plugin = library) {
  const home = mkdtempSync(join(tmpdir(), "zorro-clip-store-"));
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
    plugins: {},
  };
  let app: App | undefined;
  t.after(async () => {
    await app?.close();
    rmSync(home, { recursive: true, force: true });
  });
  /** Starts, or restarts. */
  const open = async () => {
    await app?.close();
    app = await openZorro({ config, home, models, persona: "test", plugins: { library: plugin } });
    const { clips } = app.zorro.services;
    assert.ok(clips);
    return { app, clips };
  };
  const disk = join(home, "library");
  const stored = () => (existsSync(disk) ? readdirSync(disk) : []);
  return { open, stored };
}

/** The real library on a database whose commits first go through `around`. */
const withCommits =
  (around: (commit: () => Promise<unknown>) => Promise<unknown>): Plugin =>
  (zorro, options) => {
    const harness = () =>
      new Proxy(zorro.harness, {
        get(target, key) {
          const value: unknown = Reflect.get(target, key, target);
          if (typeof value !== "function") return value;
          if (key !== "commit") return value.bind(target);
          return (...args: unknown[]) => around(() => value.apply(target, args));
        },
      });
    return library(Object.create(zorro, { harness: { get: harness } }), options);
  };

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
const upload = async (app: App, query: Record<string, string>, bytes: Buffer): Promise<Response> =>
  app.fetch(
    new Request(`http://localhost/library/upload?${new URLSearchParams(query)}`, {
      method: "POST",
      body: new Uint8Array(bytes),
    }),
  );
const uploaded = async (...args: Parameters<typeof upload>): Promise<Entry> => {
  const response = await upload(...args);
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()).item;
};
const entries = async (app: App, path = "/library"): Promise<Entry[]> =>
  (await (await get(app, path)).json()).items;

const save = (clips: ClipLibrary, video: Partial<Video> = {}) =>
  clips.saveVideo({ title: "Red fox", bytes: mp4(), ext: "mp4", requestId: "clips:1", ...video });
const kept = async (...args: Parameters<typeof save>): Promise<SavedVideo> => {
  const saved = await save(...args);
  assert.ok(!("error" in saved), JSON.stringify(saved));
  return saved;
};
const refused = async (...args: Parameters<typeof save>): Promise<string> => {
  const saved = await save(...args);
  assert.ok("error" in saved, JSON.stringify(saved));
  return saved.error;
};

test("a kept clip is an ordinary file that the gallery plays, also after a restart", async (t) => {
  const { open, stored } = fixture(t);
  let { app, clips } = await open();
  const bytes = mp4();
  const saved = await kept(clips, { title: "  Red\nfox ", bytes });
  assert.deepEqual(saved, { id: saved.id, version: 1, title: "Red fox" });

  for (const restart of [false, true]) {
    if (restart) ({ app, clips } = await open());
    const [item, ...others] = await entries(app);
    assert.deepEqual(others, []);
    assert.ok(item);
    assert.equal(item.id, saved.id);
    assert.deepEqual([item.type, item.ext, item.by, item.size], ["file", "mp4", "zorro", bytes.length]);
    assert.equal("requestId" in item, false);

    const shown = model.libraryItem(item);
    assert.equal(shown.kind, "videos");
    assert.equal(model.mediaType(shown.ext), "video/mp4");
    // The route only offers a download. The gallery gives the bytes their type itself.
    const file = await get(app, shown.download);
    assert.equal(file.headers.get("content-type"), "application/octet-stream");
    assert.match(file.headers.get("content-disposition") ?? "", /^attachment; .*Red fox\.mp4/);
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), bytes);

    assert.deepEqual(await kept(clips, { bytes }), saved);
    assert.equal(stored().length, 1);
  }
});

test("readAudio gives the exact bytes of narration in the version asked for", async (t) => {
  const { open } = fixture(t);
  const { app, clips } = await open();
  for (const ext of ["wav", "mp3", "m4a"] as const) {
    // It does not check them: these are no sound at all.
    const [first, second] = [Buffer.from([0, 1, 2]), Buffer.from([0, 3])];
    const { id } = await uploaded(app, { name: `Fox.${ext.toUpperCase()}` }, first);
    await uploaded(app, { name: `new.${ext}`, id }, second);
    assert.deepEqual(await clips.readAudio(id), { bytes: second, ext, version: 2 });
    assert.deepEqual(await clips.readAudio(id, 1), { bytes: first, ext, version: 1 });
    for (const version of [0, 3, -1, 1.5, Number.NaN])
      assert.equal(await clips.readAudio(id, version), undefined, String(version));

    await post(app, "/library/delete", { id });
    assert.equal(await clips.readAudio(id), undefined);
    assert.equal(await clips.readAudio(id, 1), undefined);
    await post(app, "/library/restore", { id });
    assert.equal((await clips.readAudio(id))?.version, 2);
  }
});

test("readAudio gives nothing for what is no narration", async (t) => {
  const { open } = fixture(t);
  const { app, clips } = await open();
  const video = await kept(clips);
  const words = await uploaded(app, { name: "words.mp3" }, Buffer.from("only text"));
  assert.equal(words.type, "text");
  const other = await uploaded(app, { name: "fox.ogg" }, Buffer.from([0, 1]));
  for (const id of [video.id, words.id, other.id, "000000000000", "", "../../zorro.sqlite", "__proto__"])
    assert.equal(await clips.readAudio(id), undefined, id);

  // Each version is judged by itself.
  const { id } = await uploaded(app, { name: "fox.wav" }, Buffer.from([0, 1]));
  await uploaded(app, { name: "fox.mp4", id }, mp4());
  assert.equal(await clips.readAudio(id), undefined);
  assert.equal((await clips.readAudio(id, 1))?.ext, "wav");
});

test("a repeated request changes nothing, whatever it brings and whatever the owner did since", async (t) => {
  const { open, stored } = fixture(t);
  let { app, clips } = await open();
  const { id } = await kept(clips);
  const again = async (title: string) => {
    for (const video of [{}, { title: "Other", bytes: mp4(2) }, { title: "", bytes: Buffer.alloc(0) }])
      assert.deepEqual(await kept(clips, video), { id, version: 1, title });
  };
  await again("Red fox");

  await post(app, "/library/rename", { id, title: "Our fox" });
  await uploaded(app, { name: "new.mp4", id }, mp4(3));
  await again("Our fox");
  assert.deepEqual(
    (await entries(app)).map(({ title, version }) => [title, version]),
    [["Our fox", 2]],
  );
  assert.equal(stored().length, 2);

  await post(app, "/library/delete", { id });
  await again("Our fox");
  ({ app, clips } = await open());
  await again("Our fox");
  assert.deepEqual(await entries(app), []);
  assert.deepEqual(
    (await entries(app, "/library/trash")).map((item) => item.id),
    [id],
  );
  assert.equal(stored().length, 2);

  // Deleted for good, it is forgotten together with its request.
  await post(app, "/library/purge", { id });
  assert.deepEqual(stored(), []);
  assert.notEqual((await kept(clips)).id, id);
});

test("requests at the same moment make one clip each", async (t) => {
  const { open, stored } = fixture(t);
  const { app, clips } = await open();
  const saved = await Promise.all(
    Array.from({ length: 12 }, (_, n) =>
      kept(clips, { requestId: `clips:${n % 2}`, title: `Fox ${n % 2}`, bytes: mp4(n) }),
    ),
  );
  for (const [n, each] of saved.entries()) assert.deepEqual(each, saved[n % 2]);
  assert.notEqual(saved[0]!.id, saved[1]!.id);
  assert.equal((await entries(app)).length, 2);
  assert.equal(stored().length, 2);
});

test("request ids of the owner and of plugins never mean the same file", async (t) => {
  const { open } = fixture(t);
  const { app, clips } = await open();
  const request = { name: "fox.mp4", requestId: "clips:1" };
  const own = await uploaded(app, request, mp4());
  const { id } = await kept(clips);
  assert.notEqual(id, own.id);
  assert.equal((await uploaded(app, request, mp4())).id, own.id);
  const forged = await upload(app, { ...request, requestId: "service:clips:1" }, mp4(2));
  assert.equal(forged.status, 400);
  assert.equal((await entries(app)).length, 2);
});

test("only whole videos with a usable title and request are kept", async (t) => {
  const { open, stored } = fixture(t);
  const { app, clips } = await open();
  const good = mp4();
  const data = box("mdat", Buffer.alloc(32, 1));
  const endless = Buffer.from(good);
  endless.writeUInt32BE(0, good.length - data.length);
  const bad: Record<string, Buffer> = {
    empty: Buffer.alloc(0),
    text: Buffer.from("../../zorro.sqlite"),
    "only its start": FTYP,
    "cut short": good.subarray(0, -1),
    "with more behind it": Buffer.concat([good, Buffer.from("<script>")]),
    "without a start": good.subarray(FTYP.length),
    "without an index": Buffer.concat([FTYP, data]),
    "without content": Buffer.concat([FTYP, SOUND_AND_PICTURE, box("mdat")]),
    "of open length": endless,
    "with a size in 64 bits": Buffer.concat([FTYP, SOUND_AND_PICTURE, wideBox("mdat", Buffer.alloc(32, 1))]),
    "with its index last": Buffer.concat([FTYP, data, SOUND_AND_PICTURE]),
    "sound alone": Buffer.concat([FTYP, box("moov", HEADER, SOUND), data]),
    "not in H.264": Buffer.concat([
      FTYP,
      box("moov", HEADER, track("vide", box("hvc1", SIZE, SETTINGS))),
      data,
    ]),
    "with a damaged index": Buffer.concat([FTYP, box("moov", HEADER, PICTURE.subarray(0, -1)), data]),
  };
  for (const [name, bytes] of Object.entries(bad)) {
    assert.equal(readMp4(bytes), undefined, name);
    assert.match(await refused(clips, { bytes }), /complete MP4/, name);
  }
  // A real video in every other way.
  const large = Buffer.concat([FTYP, SOUND_AND_PICTURE, box("mdat", Buffer.alloc(MAX_FILE))]);
  assert.match(await refused(clips, { bytes: large }), /50 MB/);
  assert.match(await refused(clips, { ext: "mov" as "mp4" }), /MP4/);
  for (const title of ["", " \n ", "x".repeat(201)]) assert.match(await refused(clips, { title }), /title/);
  for (const requestId of ["", "x".repeat(101)])
    assert.match(await refused(clips, { requestId }), /request id/);
  assert.deepEqual(await entries(app), []);
  assert.deepEqual(stored(), []);

  // None of that is remembered. A clip may also be silent.
  await kept(clips);
  const silent = Buffer.concat([FTYP, box("moov", HEADER, PICTURE), data]);
  await kept(clips, { bytes: silent, requestId: "x".repeat(100) });
  assert.equal(stored().length, 2);
});

test("a full library refuses new clips but still knows the ones it has", async (t) => {
  const { open, stored } = fixture(t);
  const { app, clips } = await open();
  const first = await kept(clips);
  await app.zorro.harness.commit(async (tx) => {
    const { items } = await tx.doc(Index);
    for (let n = 1; n < 500; n++) {
      const id = n.toString(16).padStart(12, "0");
      items[id] = { id, title: id, type: "text", at: n, createdAt: n, version: 1, size: 1, by: "owner" };
    }
  }, app.zorro.ctx);
  assert.match(await refused(clips, { requestId: "clips:2" }), /library is full/);
  assert.equal(stored().length, 1);
  assert.deepEqual(await kept(clips), first);
});

test("stopping before the record is committed leaves nothing behind", async (t) => {
  let during: AbortController | undefined;
  const plugin = withCommits((commit) => {
    // The file is written by now, and the record is not.
    during?.abort();
    return commit();
  });
  const { open, stored } = fixture(t, plugin);
  const { app, clips } = await open();
  assert.equal(await refused(clips, { signal: AbortSignal.abort() }), "Stopped.");
  during = new AbortController();
  assert.equal(await refused(clips, { signal: during.signal }), "Stopped.");
  assert.equal(during.signal.aborted, true);
  during = undefined;
  assert.deepEqual(await entries(app), []);
  assert.deepEqual(stored(), []);

  // The request can still be made, and once it is, stopping comes too late.
  const saved = await kept(clips, { signal: new AbortController().signal });
  assert.deepEqual(await kept(clips, { signal: AbortSignal.abort() }), saved);
  assert.equal(stored().length, 1);
});

test("a fault is thrown and can be tried again, and the next start clears up after it", async (t) => {
  let fault: "before" | "after" | undefined;
  const plugin = withCommits(async (commit) => {
    if (!fault) return commit();
    if (fault === "after") await commit();
    throw new Error("The disk is gone");
  });
  const { open, stored } = fixture(t, plugin);
  let { app, clips } = await open();

  fault = "before";
  await assert.rejects(save(clips), /disk is gone/);
  assert.deepEqual(await entries(app), []);
  // Whether it was committed is not known then, so the file has to stay.
  assert.equal(stored().length, 1);
  fault = undefined;
  const one = await kept(clips);

  fault = "after";
  await assert.rejects(save(clips, { requestId: "clips:2", bytes: mp4(2) }), /disk is gone/);
  fault = undefined;
  const two = await kept(clips, { requestId: "clips:2", bytes: mp4(3) });
  assert.equal(stored().length, 3);

  ({ app, clips } = await open());
  assert.equal(stored().length, 2);
  assert.deepEqual(new Set((await entries(app)).map(({ id }) => id)), new Set([one.id, two.id]));
  // The clip is the one that was committed, not the one the retry brought.
  const file = await get(app, `/library/file?id=${two.id}`);
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), mp4(2));
});
