/**
 * `zorro.services.artifacts` of the real library: first as a fake plugin uses it, then with the real render plugin and
 * a stand-in for friday-media on this computer.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import gallery from "../plugins/gallery/index.ts";
import library, { MAX_FILE } from "../plugins/library/index.ts";
import { Contents, Index } from "../plugins/library/records.ts";
import type { Artifacts, SavedImage } from "../plugins/render/artifacts.ts";
import render from "../plugins/render/index.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin, Zorro } from "../src/plugin.ts";

type App = Awaited<ReturnType<typeof openZorro>>;
type Entry = { id: string; title: string; type: string; version: number; by: string; size: number };

const model = await import(new URL("../plugins/gallery/model.js", import.meta.url).href);

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const sum = Buffer.alloc(4);
  sum.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, sum]);
}

/** A grey picture. `claimed` puts another size in its header than it has. */
function png(width: number, height: number, shade = 128, claimed = { width, height }): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(claimed.width, 0);
  header.writeUInt32BE(claimed.height, 4);
  header[8] = 8;
  // Every row starts with the number of its filter, here none.
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width, shade)]);
  const rows = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from("\x89PNG\r\n\x1a\n", "latin1"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function fixture(
  t: TestContext,
  plugins: Record<string, Plugin> = { library },
  settings: Config["plugins"] = {},
) {
  const home = mkdtempSync(join(tmpdir(), "zorro-service-"));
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
    plugins: settings,
  };
  let app: App | undefined;
  t.after(async () => {
    await app?.close();
    rmSync(home, { recursive: true, force: true });
  });
  /** Starts, or restarts, and hands over the service as another plugin sees it. */
  const open = async () => {
    await app?.close();
    const seen: Zorro[] = [];
    const user: Plugin = (zorro) => {
      seen.push(zorro);
      return {};
    };
    app = await openZorro({ config, home, models, persona: "test", plugins: { ...plugins, user } });
    return { app, artifacts: seen[0]!.services.artifacts };
  };
  const ready = async () => {
    const { app, artifacts } = await open();
    assert.ok(artifacts);
    return { app, artifacts };
  };
  const disk = join(home, "library");
  const stored = () => (existsSync(disk) ? readdirSync(disk) : []);
  return { faux, open, ready, disk, stored };
}

const get = async (app: App, path: string) => app.fetch(new Request(`http://localhost${path}`));
const post = async (app: App, path: string, body: unknown) =>
  app.fetch(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
const entries = async (app: App, path = "/library"): Promise<Entry[]> =>
  (await (await get(app, path)).json()).items;
const save = async (artifacts: Artifacts, bytes: Buffer, requestId: string, title = "Red fox") =>
  artifacts.saveImage({ title, bytes, ext: "png", requestId });
const kept = async (...args: Parameters<typeof save>): Promise<SavedImage> => {
  const saved = await save(...args);
  assert.ok(!("error" in saved), JSON.stringify(saved));
  return saved;
};

test("a kept image is an ordinary artifact: listed, found, shown and still there after a restart", async (t) => {
  const { ready, stored } = fixture(t, { library, gallery });
  let { app, artifacts } = await ready();
  const bytes = png(40, 20);
  const saved = await kept(artifacts, bytes, "one", "  Red\nfox ");
  assert.deepEqual(saved, { id: saved.id, version: 1, title: "Red fox" });

  for (const restart of [false, true]) {
    if (restart) ({ app, artifacts } = await ready());
    const [item, ...others] = await entries(app);
    assert.deepEqual(others, []);
    assert.equal(item!.id, saved.id);
    assert.deepEqual([item!.type, item!.by, item!.size], ["image", "zorro", bytes.length]);
    assert.equal("requestId" in item!, false);

    assert.deepEqual(
      (await entries(app, "/library/search?q=fox&type=image")).map(({ id }) => id),
      [saved.id],
    );
    const shown = model.libraryItem(item);
    assert.equal(shown.kind, "images");
    const view = await get(app, shown.preview);
    assert.equal(view.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await view.arrayBuffer()), bytes);
    assert.equal((await get(app, "/gallery")).status, 200);

    assert.deepEqual(await artifacts.readImage(saved.id), { bytes, ext: "png", version: 1 });
    // The restart did not make a retry forget what it had made.
    assert.deepEqual(await kept(artifacts, bytes, "one"), saved);
    assert.equal(stored().length, 1);
  }
});

test("the size of the picture is recorded", async (t) => {
  const { ready } = fixture(t);
  const { app, artifacts } = await ready();
  const { id } = await kept(artifacts, png(40, 20), "one");
  const shards = await Promise.all(Contents.map((doc) => app.zorro.harness.snapshot(doc, app.zorro.ctx)));
  const file = shards.map((shard) => shard?.artifacts[id]).find(Boolean)?.["1"]?.file;
  assert.deepEqual([file?.width, file?.height], [40, 20]);
});

test("readImage gives the version asked for, and nothing for what is no image", async (t) => {
  const { ready } = fixture(t);
  const { app, artifacts } = await ready();
  const [first, second] = [png(8, 8, 1), png(8, 8, 2)];
  const { id } = await kept(artifacts, first, "one");
  const upload = await app.fetch(
    new Request(`http://localhost/library/upload?name=new.png&id=${id}`, {
      method: "POST",
      body: new Uint8Array(second),
    }),
  );
  assert.equal(upload.status, 200);
  assert.deepEqual(await artifacts.readImage(id), { bytes: second, ext: "png", version: 2 });
  assert.deepEqual(await artifacts.readImage(id, 1), { bytes: first, ext: "png", version: 1 });
  for (const version of [0, 3, -1, 1.5, Number.NaN])
    assert.equal(await artifacts.readImage(id, version), undefined, String(version));

  const text = await post(app, "/library/save", { title: "Notes", type: "text", content: "fox" });
  for (const other of [(await text.json()).item.id, "000000000000", "", "../../zorro.sqlite", "__proto__"])
    assert.equal(await artifacts.readImage(other), undefined, other);
});

test("a late retry does not undo what the owner did since", async (t) => {
  const { ready, stored } = fixture(t);
  const { app, artifacts } = await ready();
  const bytes = png(8, 8, 1);
  const { id } = await kept(artifacts, bytes, "one");
  assert.equal((await post(app, "/library/rename", { id, title: "Our fox" })).status, 200);
  await app.fetch(
    new Request(`http://localhost/library/upload?name=new.png&id=${id}`, {
      method: "POST",
      body: new Uint8Array(png(8, 8, 2)),
    }),
  );

  // Other bytes and another title change nothing either: the request was already carried out.
  for (const again of [bytes, png(9, 9)])
    assert.deepEqual(await kept(artifacts, again, "one", "Other"), { id, version: 1, title: "Our fox" });
  assert.deepEqual(
    (await entries(app)).map(({ title, version }) => [title, version]),
    [["Our fox", 2]],
  );
  assert.equal(stored().length, 2);

  // In the trash it stays in the trash, and a retry makes no second one.
  assert.equal((await post(app, "/library/delete", { id })).status, 200);
  assert.equal((await kept(artifacts, bytes, "one")).id, id);
  assert.deepEqual(await entries(app), []);
  assert.equal(await artifacts.readImage(id), undefined);
  assert.equal(stored().length, 2);

  assert.equal((await post(app, "/library/restore", { id })).status, 200);
  assert.equal((await artifacts.readImage(id))?.version, 2);
  await post(app, "/library/delete", { id });
  assert.equal((await post(app, "/library/purge", { id })).status, 200);
  assert.deepEqual(stored(), []);
});

test("saves at the same moment with one request id make one image", async (t) => {
  const { ready, stored } = fixture(t);
  const { app, artifacts } = await ready();
  const saved = await Promise.all(Array.from({ length: 8 }, (_, n) => kept(artifacts, png(8, 8, n), "one")));
  assert.equal(new Set(saved.map(({ id }) => id)).size, 1);
  assert.equal((await entries(app)).length, 1);
  assert.equal(stored().length, 1);

  // The same picture for another request is another image, with a file of its own.
  const other = await kept(artifacts, png(8, 8, 0), "two");
  assert.notEqual(other.id, saved[0]!.id);
  assert.equal(stored().length, 2);
});

test("request ids of the owner and of plugins never mean the same artifact", async (t) => {
  const { ready } = fixture(t);
  const { app, artifacts } = await ready();
  const note = { title: "Notes", type: "text", content: "text", requestId: "render:1" };
  const { item } = await (await post(app, "/library/save", note)).json();
  const { id } = await kept(artifacts, png(8, 8), "render:1");
  assert.notEqual(id, item.id);
  assert.equal((await (await post(app, "/library/save", note)).json()).item.id, item.id);

  const forged = await post(app, "/library/save", { ...note, requestId: "service:render:1" });
  assert.equal(forged.status, 400);
  assert.equal((await artifacts.readImage(id))?.version, 1);
  assert.equal((await entries(app)).length, 2);
});

test("anything but a whole PNG with a usable title and request is refused and leaves nothing", async (t) => {
  const { ready, stored } = fixture(t);
  const { app, artifacts } = await ready();
  const good = png(16, 16);
  const flipped = Buffer.from(good);
  // In the compressed rows, which end 16 bytes before the end of the file.
  flipped.writeUInt8(good.readUInt8(good.length - 20) ^ 0xff, good.length - 20);
  const bad: Record<string, Buffer> = {
    empty: Buffer.alloc(0),
    text: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"),
    jpeg: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]),
    signature: good.subarray(0, 8),
    "cut short": good.subarray(0, -6),
    "without its end": good.subarray(0, -12),
    damaged: flipped,
    "with more behind it": Buffer.concat([good, Buffer.from("<script>")]),
    "no width": png(16, 16, 0, { width: 0, height: 16 }),
    "a billion pixels": png(16, 16, 0, { width: 50_000, height: 50_000 }),
    "too large a file": Buffer.alloc(MAX_FILE + 1),
  };
  for (const [name, bytes] of Object.entries(bad))
    assert.ok("error" in (await save(artifacts, bytes, name)), name);

  for (const title of ["", " \n ", "x".repeat(201)])
    assert.ok("error" in (await save(artifacts, good, "title", title)), title);
  for (const requestId of ["", "x".repeat(101)])
    assert.ok("error" in (await save(artifacts, good, requestId)));
  const jpg = await artifacts.saveImage({ title: "Fox", bytes: good, ext: "jpg" as "png", requestId: "jpg" });
  assert.ok("error" in jpg);

  assert.deepEqual(await entries(app), []);
  assert.deepEqual(stored(), []);
  // A refusal is not remembered: the same request may still bring a good image.
  await kept(artifacts, good, "damaged");
});

test("a full library refuses new images but still knows the ones it has", async (t) => {
  const { ready, stored } = fixture(t);
  const { app, artifacts } = await ready();
  const bytes = png(8, 8);
  const first = await kept(artifacts, bytes, "one");
  await app.zorro.harness.commit(async (tx) => {
    const { items } = await tx.doc(Index);
    for (let n = 1; n < 500; n++) {
      const id = n.toString(16).padStart(12, "0");
      items[id] = { id, title: id, type: "text", at: n, createdAt: n, version: 1, size: 1, by: "owner" };
    }
  }, app.zorro.ctx);
  const refused = await save(artifacts, bytes, "two");
  assert.match("error" in refused ? refused.error : "", /library is full/);
  assert.equal(stored().length, 1);
  assert.deepEqual(await kept(artifacts, bytes, "one"), first);
});

test("a failed commit can be tried again, and the next start clears away only its own leftovers", async (t) => {
  let fault: "before" | "after" | undefined;
  /** The real library on a database that fails just before or just after it has committed. */
  const failing: Plugin = (zorro, options) => {
    const harness = () =>
      new Proxy(zorro.harness, {
        get(target, key) {
          const value: unknown = Reflect.get(target, key, target);
          if (typeof value !== "function") return value;
          if (key !== "commit" || !fault) return value.bind(target);
          return async (...args: unknown[]) => {
            if (fault === "after") await value.apply(target, args);
            throw new Error("The disk is gone");
          };
        },
      });
    return library(Object.create(zorro, { harness: { get: harness } }), options);
  };
  const { ready, stored, disk } = fixture(t, { library: failing });
  let { app, artifacts } = await ready();
  const bytes = png(8, 8);

  fault = "before";
  await assert.rejects(save(artifacts, bytes, "one"), /disk is gone/);
  assert.deepEqual(await entries(app), []);
  // Whether it was committed is not known then, so the file has to stay.
  assert.equal(stored().length, 1);
  fault = undefined;
  const one = await kept(artifacts, bytes, "one");

  fault = "after";
  await assert.rejects(save(artifacts, bytes, "two"), /disk is gone/);
  fault = undefined;
  const two = await kept(artifacts, bytes, "two");
  assert.equal((await entries(app)).length, 2);
  assert.equal(stored().length, 3);

  const stale = randomUUID();
  writeFileSync(join(disk, stale), "left by a crash");
  writeFileSync(join(disk, "notes.txt"), "not the library's");
  ({ app, artifacts } = await ready());
  assert.equal(stored().length, 3);
  assert.ok(stored().includes("notes.txt"));
  assert.ok(!stored().includes(stale));
  for (const { id } of [one, two]) assert.deepEqual((await artifacts.readImage(id))?.bytes, bytes);
  assert.equal((await entries(app)).length, 2);
});

// ---- With the real render plugin ----

type Job = { id: string; kind: string; status: string; created_at: number; params: Record<string, unknown> };

/** Friday's job API, as far as rendering uses it. Jobs finish once `finish` holds the picture to write. */
async function fakeFriday(t: TestContext) {
  const jobs: Job[] = [];
  const friday = {
    jobs,
    finish: undefined as Buffer | undefined,
    inputs: [] as Buffer[],
    settings: {} as Record<string, unknown>,
  };
  const server = createServer(async (request, response) => {
    const answer = (value: unknown, status = 200) =>
      response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (request.headers.authorization !== "Bearer test-token") return answer({ error: "token" }, 401);
    if (request.url === "/health")
      return answer({ comfy: { ok: true }, queue: { paused: false, queued: 0 } });
    if (request.method === "POST") {
      let body = "";
      for await (const part of request) body += part;
      const { kind, params } = JSON.parse(body);
      const job = { id: `job-${jobs.length}`, kind, status: "queued", created_at: Date.now(), params };
      jobs.push(job);
      if (params.image) friday.inputs.push(readFileSync(params.image));
      return answer({ job });
    }
    if (request.url === "/v1/jobs") return answer({ jobs });
    const job = jobs.find(({ id }) => request.url === `/v1/jobs/${id}`);
    if (!job) return answer({ error: "unknown" }, 404);
    job.status = friday.finish ? "done" : "running";
    if (!friday.finish) return answer({ job });
    writeFileSync(String(job.params.out), friday.finish);
    return answer({ job: { ...job, outputs: { file: job.params.out } } });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  process.env.ZORRO_TEST_FRIDAY = "test-token";
  t.after(() => {
    delete process.env.ZORRO_TEST_FRIDAY;
  });
  friday.settings = {
    enabled: true,
    url: `http://127.0.0.1:${address.port}`,
    tokenEnv: "ZORRO_TEST_FRIDAY",
    pollSeconds: 0.02,
  };
  return friday;
}

async function rendered(app: App, id: string, status: string) {
  for (let tries = 0; tries < 1_000; tries++) {
    const { renders } = await (await get(app, "/renders")).json();
    const found = renders.find((entry: { id: string }) => entry.id === id);
    if (found?.status === status) return found;
    assert.ok(!["failed", "cancelled"].includes(found?.status), JSON.stringify(found));
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`The render did not become ${status}`);
}

test("a picture is made, survives a restart, and can be edited", { timeout: 60_000 }, async (t) => {
  const friday = await fakeFriday(t);
  const f = fixture(t, { library, gallery, render }, { render: friday.settings });
  // What the chat says to the reports.
  f.faux.setResponses(Array.from({ length: 8 }, () => fauxAssistantMessage("Here it is.")));
  let { app } = await f.ready();
  assert.equal((await (await get(app, "/renders")).json()).enabled, true);

  const asked = await post(app, "/renders", { prompt: "A red fox", title: "Fox", width: 512, height: 256 });
  assert.equal(asked.status, 200, await asked.clone().text());
  const { id } = (await asked.json()).render;
  await rendered(app, id, "running");
  ({ app } = await f.ready());
  const picture = png(512, 256);
  friday.finish = picture;
  const { result } = await rendered(app, id, "done");
  assert.equal(friday.jobs.length, 1);
  assert.deepEqual([result.version, result.title], [1, "Fox"]);
  assert.deepEqual(
    (await entries(app, "/library/search?q=fox&type=image")).map((item) => item.id),
    [result.id],
  );

  friday.finish = png(512, 256, 200);
  const edit = await post(app, "/renders", { prompt: "Make it snow", title: "Snow", image: result.id });
  assert.equal(edit.status, 200, await edit.clone().text());
  const edited = await rendered(app, (await edit.json()).render.id, "done");
  assert.deepEqual(friday.inputs, [picture]);
  assert.equal(friday.jobs[1]!.kind, "image.edit");
  assert.notEqual(edited.result.id, result.id);
  const original = await get(app, `/library/file?id=${result.id}`);
  assert.deepEqual(Buffer.from(await original.arrayBuffer()), picture);
  assert.equal((await entries(app)).length, 2);
});

test("without the library nothing can be started, and Zorro says why", async (t) => {
  const friday = await fakeFriday(t);
  const { open } = fixture(t, { render }, { library: false, render: friday.settings });
  const { app, artifacts } = await open();
  assert.equal(artifacts, undefined);
  const state = await (await get(app, "/renders")).json();
  assert.equal(state.enabled, false);
  assert.match(state.problem, /library plugin/);
  assert.equal((await post(app, "/renders", { prompt: "A fox" })).status, 409);
  assert.deepEqual(friday.jobs, []);
});
