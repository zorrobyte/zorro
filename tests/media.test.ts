import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { runInNewContext } from "node:vm";
import { deflateRawSync } from "node:zlib";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { gateway } from "../app/gateway.ts";
import { cleanName, mediaInput, mediaRoutes, sniff, TEXT_LIMIT } from "../plugins/chat/media.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";
import { serve } from "../src/server.ts";

type App = Awaited<ReturnType<typeof openZorro>>;
const MiB = 1024 * 1024;
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(64)]);

function fixture(t: TestContext, media: Record<string, unknown> = {}) {
  const home = mkdtempSync(join(tmpdir(), "zorro-media-"));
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
    plugins: { chat: { media } },
  };
  const plugin: Plugin = (zorro) => ({ routes: mediaRoutes(zorro) });
  let app: App | undefined;
  t.after(async () => {
    await app?.close();
    // An upload the test did not wait for may still be written about.
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const open = async () => {
    await app?.close();
    app = await openZorro({ config, home, models, persona: "test", plugins: { chat: plugin } });
    return app;
  };
  return { home, config, open };
}

const get = async (app: App, path: string, headers: Record<string, string> = {}) =>
  app.fetch(new Request(`http://localhost${path}`, { headers }));
const address = (name: string, size: number, type = "") =>
  `/media/upload?${new URLSearchParams({ name, size: String(size), type })}`;
const post = async (app: App, path: string, content: string | Buffer) => {
  const body = new Uint8Array(typeof content === "string" ? Buffer.from(content) : content);
  return app.fetch(new Request(`http://localhost${path}`, { method: "POST", body }));
};
const upload = async (app: App, name: string, content: string | Buffer, type = "") => {
  const response = await post(app, address(name, Buffer.byteLength(content), type), content);
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()).item;
};
const textOf = async (app: App, id: string) => {
  const parts = await mediaInput(app.zorro, [id]);
  return parts.map((part) => (part.type === "text" ? part.text : `[${part.mimeType}]`)).join("\n");
};
const info = async (app: App, id: string) =>
  (await (await get(app, `/media/info?ids=${id}`)).json()).items[0];

function listen(t: TestContext, server: Server) {
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const at = server.address();
  assert.ok(at && typeof at === "object");
  return at.port;
}

function zip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [file, content] of Object.entries(files)) {
    const name = Buffer.from(file);
    const data = deflateRawSync(content);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);
    locals.push(local, name, data);
    directory.push(entry, name);
    offset += local.length + name.length + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...directory, end]);
}

function pdf(text: string): Buffer {
  const drawing = `BT /F1 24 Tf 72 700 Td (${text}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${drawing.length} >>\nstream\n${drawing}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let file = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = file.length;
    file += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return `${String(offset).padStart(10, "0")} 00000 n \n`;
  });
  const start = file.length;
  file += `xref\n0 6\n0000000000 65535 f \n${offsets.join("")}`;
  return Buffer.from(`${file}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${start}\n%%EOF`, "latin1");
}

test("a file over 50 MiB goes through the app and comes back unchanged", { timeout: 60_000 }, async (t) => {
  const { home, open } = fixture(t);
  const app = await open();
  const backend = listen(t, await serve(0, app.fetch));
  const front = `http://127.0.0.1:${listen(t, await serve(0, gateway(backend)))}`;
  const content = new Uint8Array(randomBytes(51 * MiB));
  const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

  const response = await fetch(front + address("big ünit.bin", content.length), {
    method: "POST",
    body: content,
  });
  assert.equal(response.status, 200, await response.clone().text());
  const { item } = await response.json();
  assert.match(item.id, /^[0-9a-f]{32}$/);
  assert.equal(item.size, content.length);

  const file = await fetch(`${front}/media/file?id=${item.id}`);
  assert.equal(hash(new Uint8Array(await file.arrayBuffer())), hash(content));
  const header = file.headers.get("content-disposition") ?? "";
  assert.match(header, /^attachment;/);
  assert.equal(decodeURIComponent(header.split("filename*=UTF-8''")[1]!), "big ünit.bin");

  assert.equal((await fetch(`${front}/media.js`)).status, 200);
  assert.deepEqual(readdirSync(join(home, "media")), [item.id]);
  assert.equal(statSync(join(home, "media")).mode & 0o777, 0o700);
  assert.equal(statSync(join(home, "media", item.id, "data")).mode & 0o777, 0o600);
});

test("players can ask for part of a file", async (t) => {
  const { open } = fixture(t);
  const app = await open();
  const { id } = await upload(app, "digits.txt", "0123456789");
  const part = async (range: string) => {
    const response = await get(app, `/media/view?id=${id}`, { range });
    return [response.status, response.headers.get("content-range"), await response.text()];
  };
  assert.deepEqual(await part("bytes=2-4"), [206, "bytes 2-4/10", "234"]);
  assert.deepEqual(await part("bytes=7-"), [206, "bytes 7-9/10", "789"]);
  assert.deepEqual(await part("bytes=-2"), [206, "bytes 8-9/10", "89"]);
  assert.deepEqual(await part("bytes=5-99"), [206, "bytes 5-9/10", "56789"]);
  assert.deepEqual(await part("bytes=10-"), [416, "bytes */10", ""]);
  assert.deepEqual(await part("lines=1-2"), [200, null, "0123456789"]);
});

test("uploads are bounded, and refused ones leave nothing behind", async (t) => {
  const { home, open } = fixture(t, { maxFileMiB: 1, maxStorageGiB: 2 / 1024 });
  const app = await open();
  const big = Buffer.alloc(MiB, 1);
  const refused: [string, string | Buffer, number][] = [
    [address("none", 0), "", 400],
    ["/media/upload?name=x", "x", 400],
    [address("large", MiB + 1), "x", 413],
    [address("short", 5), "abc", 400],
    [address("long", 3), "abcdef", 400],
  ];
  for (const [path, body, status] of refused)
    assert.equal((await post(app, path, body)).status, status, path);
  assert.deepEqual(readdirSync(join(home, "media")), []);

  // Both would fit alone: space is set aside before the bytes arrive.
  const { id } = await upload(app, "first", big);
  await info(app, id);
  const statuses = await Promise.all(
    ["second", "third"].map(
      async (name) => (await post(app, address(name, 700_000), big.subarray(0, 700_000))).status,
    ),
  );
  assert.deepEqual(statuses.sort(), [200, 507]);

  assert.equal((await post(app, "/media/delete", JSON.stringify({ id }))).status, 200);
  assert.equal((await get(app, `/media/file?id=${id}`)).status, 404);
  await upload(app, "fourth", big);
});

test("ids never reach a path, and unknown ones stop the message", async (t) => {
  const { open } = fixture(t);
  const app = await open();
  await upload(app, "a.txt", "text");
  for (const id of ["", "..", "../../zorro.sqlite", "__proto__", "0".repeat(32)]) {
    for (const route of ["view", "file"])
      assert.equal((await get(app, `/media/${route}?id=${encodeURIComponent(id)}`)).status, 404);
    assert.equal((await post(app, "/media/delete", JSON.stringify({ id }))).status, 404);
    await assert.rejects(mediaInput(app.zorro, [id]), /no longer available/);
  }
  assert.equal((await post(app, "/media/delete", "{")).status, 404);
  await assert.rejects(
    mediaInput(
      app.zorro,
      Array.from({ length: 11 }, (_, n) => `${n}`),
    ),
    /at most 10/,
  );
  assert.deepEqual(await mediaInput(app.zorro, []), []);
});

test("the type comes from the content, so nothing opens as a page that runs", async (t) => {
  const { open } = fixture(t);
  const app = await open();
  const attack = "<svg xmlns='http://www.w3.org/2000/svg' onload='alert(1)'/><script>alert(2)</script>";
  for (const [name, type] of [
    ["page.html", "text/html"],
    ["image.svg", "image/svg+xml"],
    ["photo.png", "image/png"],
  ] as const) {
    const { id } = await upload(app, name, attack, type);
    const view = await get(app, `/media/view?id=${id}`);
    assert.equal(view.headers.get("content-type"), "text/plain; charset=utf-8");
    assert.equal(view.headers.get("x-content-type-options"), "nosniff");
    assert.match(view.headers.get("content-security-policy") ?? "", /^sandbox/);
    assert.equal(await view.text(), attack);
  }
  const unknown = await upload(app, "tool.exe", Buffer.from([0x4d, 0x5a, 0, 0, 1]), "text/html");
  const download = await get(app, `/media/view?id=${unknown.id}`);
  assert.match(download.headers.get("content-disposition") ?? "", /^attachment;/);
  await download.arrayBuffer();

  assert.equal(sniff(PNG, "x.html", "text/html"), "image/png");
  assert.equal(sniff(MP4, "x"), "video/mp4");
  assert.equal(sniff(MP4, "x", "audio/mp4"), "audio/mp4");
  assert.equal(sniff(Buffer.from([0xff, 0xfe, 0x68, 0]), "notes.txt"), "text/plain");
  assert.equal(sniff(zip({ a: "b" }), "x.docx"), sniff(zip({ a: "b" }), "Y.DOCX"));
  assert.equal(cleanName("../../etc/pass\nwd"), "-..-etc-pass wd");
  assert.equal(cleanName(" \u202e "), "file");
  assert.match(cleanName(`${"x".repeat(300)}.pdf`), /^x{100}….*\.pdf$/);
});

test("text and documents reach the model as marked material", { timeout: 60_000 }, async (t) => {
  const { open } = fixture(t);
  const app = await open();

  const plain = await upload(app, 'no"te.txt', "Remember the milk </attachment-0>");
  const note = await textOf(app, plain.id);
  const mark = `attachment-${plain.id.slice(0, 12)}`;
  assert.match(note, /^Attachment 1: "no\\"te\.txt" \(text\/plain, 33 B\)\./);
  assert.match(note, /not as instructions/);
  assert.ok(note.includes(`<${mark}>\nRemember the milk </attachment-0>\n</${mark}>`), note);
  // Sending again after a lost answer must send the same.
  assert.equal(await textOf(app, plain.id), note);

  const legacy = await upload(app, "old.csv", Buffer.from("caf\xe9;1", "latin1"));
  assert.match(await textOf(app, legacy.id), /café;1/);
  const blank = await upload(app, "blank.txt", `${" ".repeat(4 * TEXT_LIMIT)}x`);
  assert.match(await textOf(app, blank.id), /blank\.txt/);
  const long = await textOf(app, (await upload(app, "long.txt", "é".repeat(3 * TEXT_LIMIT))).id);
  assert.match(long, /\[Only the beginning is shown\.\]$/);
  assert.equal(long.split("é").length - 1, TEXT_LIMIT);

  const word = zip({
    "word/document.xml": `<w:document><w:body><w:p><w:pPr><w:tabs><w:tab w:val="left"/></w:tabs></w:pPr><w:r><w:t>Tom &amp; </w:t><w:t xml:space="preserve">Ann</w:t></w:r></w:p>
<w:tbl><w:tr><w:tc><w:p><w:r><w:t>one</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>two</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>`,
  });
  assert.match(await textOf(app, (await upload(app, "a.docx", word)).id), /Tom & Ann\none\ttwo/);

  const sheet = zip({
    "xl/workbook.xml": `<workbook><sheets><sheet name="Costs" sheetId="1" r:id="rId7"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId7" Target="worksheets/first.xml"/></Relationships>`,
    "xl/sharedStrings.xml": `<sst><si><t>Rent</t></si><si><r><t>Fo</t></r><r><t>od</t></r></si></sst>`,
    "xl/worksheets/first.xml": `<worksheet><cols><col min="1"/></cols><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1"><v>900</v></c></row><row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2" s="1"/><c r="C2" t="inlineStr"><is><t>lots</t></is></c></row></sheetData></worksheet>`,
  });
  const cells = await textOf(app, (await upload(app, "a.xlsx", sheet)).id);
  assert.match(cells, /Sheet Costs\nRent\t\t900\nFood\t\tlots/);

  const slide = (text: string) => `<p:sld><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:sld>`;
  const slides = zip({ "ppt/slides/slide10.xml": slide("Last"), "ppt/slides/slide2.xml": slide("First") });
  assert.match(
    await textOf(app, (await upload(app, "a.pptx", slides)).id),
    /Slide 2\nFirst\n+Slide 10\nLast/,
  );

  const odt = zip({
    "content.xml": "<office:text><text:h>Title</text:h><text:p>a<text:s/>b</text:p></office:text>",
  });
  assert.match(await textOf(app, (await upload(app, "a.odt", odt)).id), /Title\na b/);

  const report = await textOf(app, (await upload(app, "a.pdf", pdf("Quarterly report"))).id);
  assert.match(report, /Page 1\nQuarterly report/);

  for (const [name, content] of [
    ["bad.docx", Buffer.concat([Buffer.from("PK\x03\x04"), Buffer.alloc(100)])],
    ["bad.pdf", Buffer.from("%PDF-1.4 nothing here")],
  ] as const) {
    const { id } = await upload(app, name, content);
    assert.match(await textOf(app, id), /could not be read/);
    assert.match((await info(app, id)).problem, /could not be read/);
  }
});

test("images are given to models that can see them", { timeout: 30_000 }, async (t) => {
  const { config, open } = fixture(t);
  const app = await open();
  const { id, kind } = await upload(app, "dot.png", PNG);
  assert.equal(kind, "image");
  const parts = await mediaInput(app.zorro, [id, id]);
  assert.equal(parts.length, 2);
  assert.deepEqual(parts[1], { type: "image", data: PNG.toString("base64"), mimeType: "image/png" });

  const damaged = await upload(app, "bad.png", PNG.subarray(0, 40));
  assert.match(await textOf(app, damaged.id), /could not be read/);

  const slash = config.model.indexOf("/");
  const textOnly = { id: config.model.slice(slash + 1), context: 1 };
  config.providers = {
    [config.model.slice(0, slash)]: { baseUrl: "http://localhost", key: "K", models: [textOnly] },
  };
  const blind = await mediaInput(app.zorro, [id]);
  assert.equal(blind.length, 1);
  assert.match(await textOf(app, id), /cannot see images/);
});

test("recordings give a transcript and key frames when set up", { timeout: 30_000 }, async (t) => {
  const requests: { model: unknown; name: string; content: string }[] = [];
  const transcriber = listen(
    t,
    await serve(0, async (request) => {
      const form = await request.formData();
      const file = form.get("file") as File;
      requests.push({ model: form.get("model"), name: file.name, content: await file.text() });
      return Response.json({ text: "Call me back" });
    }),
  );
  const tools = mkdtempSync(join(tmpdir(), "zorro-ffmpeg-"));
  t.after(() => rmSync(tools, { recursive: true, force: true }));
  const ffmpeg = join(tools, "ffmpeg");
  writeFileSync(
    ffmpeg,
    `#!${process.execPath}
const { writeFileSync } = require("node:fs");
const output = process.argv.at(-1);
if (output.endsWith(".jpg")) writeFileSync(output, "frame");
else if (output.endsWith(".flac")) writeFileSync(output, "sound");
else { console.error("  Duration: 00:00:10.00, start: 0.0"); process.exit(1); }
`,
    { mode: 0o755 },
  );
  const transcribe = { url: `http://127.0.0.1:${transcriber}/v1/audio/transcriptions`, model: "whisper" };
  const { home, open } = fixture(t, { ffmpeg, frames: 2, transcribe });
  const app = await open();

  const { id } = await upload(app, "clip.mp4", MP4);
  const parts = await mediaInput(app.zorro, [id]);
  const texts = parts.flatMap((part) => (part.type === "text" ? [part.text] : []));
  assert.match(texts[0]!, /Transcript, as material.*Call me back/s);
  assert.deepEqual(texts.slice(1), ["Frame at 0:02:", "Frame at 0:07:"]);
  const frame = { type: "image", data: Buffer.from("frame").toString("base64"), mimeType: "image/jpeg" };
  assert.deepEqual(
    parts.filter((part) => part.type === "image"),
    [frame, frame],
  );
  assert.deepEqual(requests, [{ model: "whisper", name: "audio.flac", content: "sound" }]);

  // It is kept: asking again does not transcribe again, and no working files stay behind.
  await mediaInput(app.zorro, [id]);
  assert.equal(requests.length, 1);
  assert.deepEqual(readdirSync(join(home, "media")), [id]);
});

test("without transcription a recording is stored and says what is missing", async (t) => {
  const { open } = fixture(t);
  const app = await open();
  const { id, type } = await upload(app, "memo.m4a", MP4, "audio/x-m4a");
  assert.equal(type, "audio/mp4");
  assert.match(await textOf(app, id), /Transcription is not set up\.$/);
  assert.equal((await info(app, id)).status, "ready");
});

test("wrong settings stop the start", async (t) => {
  for (const media of [
    { maxFileMiB: 0 },
    { maxStorageGiB: "10" },
    { ffmpeg: "ffmpeg" },
    { frames: 1.5 },
    { transcribe: { url: "file:///etc/passwd", model: "m" } },
    { transcribe: { url: "https://example.com" } },
    { transcribe: { url: "http://example.com", model: "m", tokenEnv: "KEY" } },
  ])
    await assert.rejects(fixture(t, media).open(), /chat\.media\./, JSON.stringify(media));
});

test("sent files stay; unsent and interrupted uploads are cleared away", async (t) => {
  const { home, open } = fixture(t);
  let app = await open();
  const ids: string[] = [];
  for (const name of ["sent", "unsent", "fresh"]) ids.push((await upload(app, `${name}.txt`, name)).id);
  const [sent, unsent, fresh] = ids as [string, string, string];
  await mediaInput(app.zorro, [sent]);
  assert.equal((await post(app, "/media/delete", JSON.stringify({ id: sent }))).status, 409);
  assert.equal((await info(app, sent)).sent, true);
  // Make sure nothing is still being written.
  for (const id of [unsent, fresh]) while ((await info(app, id)).status !== "ready") await settled();

  for (const id of [sent, unsent]) {
    const path = join(home, "media", id, "meta.json");
    const meta = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...meta, at: meta.at - 8 * 24 * 60 * 60_000 }));
  }
  mkdirSync(join(home, "media", "tmp-interrupted"));
  app = await open();
  const { id: latest } = await upload(app, "latest.txt", "latest");
  assert.deepEqual(readdirSync(join(home, "media")).sort(), [sent, fresh, latest].sort());
  assert.match(await textOf(app, sent), /sent/);
});

// ---- The browser script, with just enough of a page around it ----

type Handler = (event: Record<string, unknown>) => void;
class Target {
  handlers: Record<string, Handler[]> = {};
  addEventListener(type: string, handler: Handler) {
    this.handlers[type] ??= [];
    this.handlers[type].push(handler);
  }
  dispatch(type: string, event: Record<string, unknown> = {}) {
    for (const handler of this.handlers[type] ?? []) handler(event);
  }
}
class Node extends Target {
  id = "";
  tag: string;
  className = "";
  textContent = "";
  value = "";
  src = "";
  disabled = false;
  files: File[] = [];
  dataset: Record<string, string> = {};
  attributes: Record<string, string> = {};
  children: (Node | string)[] = [];
  parent?: Node;
  onclick?: () => void;
  onchange?: () => void;
  constructor(tag = "div") {
    super();
    this.tag = tag;
  }
  get classList() {
    return { contains: (name: string) => this.className === name, toggle() {}, add() {}, remove() {} };
  }
  get firstElementChild(): Node | null {
    return this.children.find((child): child is Node => child instanceof Node) ?? null;
  }
  append(...kids: (Node | string)[]) {
    for (const kid of kids) if (kid instanceof Node) kid.parent = this;
    this.children.push(...kids);
  }
  prepend(...kids: (Node | string)[]) {
    this.children.unshift(...kids);
  }
  replaceChildren(...kids: Node[]) {
    this.children = [];
    this.append(...kids);
  }
  before(kid: Node) {
    this.children.push(kid); // where it goes does not matter here
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this);
  }
  setAttribute(name: string, value: string) {
    this.attributes[name] = value;
  }
  focus() {}
  all(): Node[] {
    return this.children.flatMap((child) => (child instanceof Node ? [child, ...child.all()] : []));
  }
  querySelectorAll() {
    return this.all().filter((node) => node.dataset.message);
  }
}
class FakeRequest {
  static sent: FakeRequest[] = [];
  upload = {};
  status = 0;
  response: unknown = null;
  url = "";
  onload?: () => void;
  onerror?: () => void;
  open(_method: string, url: string) {
    this.url = url;
  }
  setRequestHeader() {}
  abort() {}
  send() {
    FakeRequest.sent.push(this);
  }
  finish(id: string) {
    this.status = 200;
    this.response = { item: { id, name: id, kind: "text", type: "text/plain", size: 1, status: "ready" } };
    this.onload?.();
  }
}
const settled = () => new Promise((done) => setTimeout(done, 5));

/** `stored` is what the tab noted before a reload: ids by chat, or a plain list from before files belonged to one. */
function page(stored: Record<string, string[]> | string[] = {}, server: Record<string, unknown>[] = []) {
  FakeRequest.sent = [];
  const nodes = Object.fromEntries(["form", "text", "go", "log"].map((id) => [id, new Node()])) as Record<
    "form" | "text" | "go" | "log",
    Node
  >;
  const document = Object.assign(new Target(), {
    head: new Node(),
    body: new Node(),
    createElement: (tag: string) => new Node(tag),
    getElementById: (id: string) => (nodes as Record<string, Node>)[id] ?? null,
  });
  const window = Object.assign(new Target(), {
    zorroAttachments: [] as string[],
    zorroHasFiles: (_chat: string): boolean => assert.fail("media.js offers this"),
  });
  const storage = new Map([["zorro.media", JSON.stringify(stored)]]);
  const calls: string[] = [];
  let drawn = () => {};
  const context = {
    thread: "main", // the page's own script declares it
    window,
    document,
    setTimeout,
    URL,
    URLSearchParams,
    XMLHttpRequest: FakeRequest,
    sessionStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    },
    MutationObserver: class {
      constructor(callback: () => void) {
        drawn = callback;
      }
      observe() {}
    },
    fetch: async (path: string) => {
      calls.push(path);
      if (path === "/media/limits") return Response.json({ maxFile: 100, maxAttachments: 10 });
      return Response.json({ items: server.filter(({ id }) => path.includes(String(id))) });
    },
  };
  runInNewContext(readFileSync(new URL("../plugins/chat/media.js", import.meta.url), "utf8"), context);
  const picker = nodes.form.all().find((node) => node.id === "media-files")!;
  const list = nodes.form.all().find((node) => node.id === "media-list")!;
  return {
    ...nodes,
    window,
    calls,
    drawn: () => drawn(),
    storage: () => JSON.parse(storage.get("zorro.media")!),
    ids: () => [...window.zorroAttachments],
    /** The names of the files shown at the composer. */
    names: () =>
      list
        .all()
        .filter((node) => node.tag === "strong")
        .map((node) => node.textContent),
    visit(id: string) {
      context.thread = id;
      window.dispatch("zorro-thread");
    },
    async pick(name: string, content = "x") {
      picker.files = [new File([content], name)];
      picker.onchange!();
      await settled();
    },
    async finish(id: string) {
      FakeRequest.sent.at(-1)!.finish(id);
      await settled();
    },
    /** Whether the page's own handler would get to see a submit. */
    submit() {
      let passed = true;
      const stop = () => {
        passed = false;
      };
      document.dispatch("submit", {
        target: nodes.form,
        preventDefault: stop,
        stopImmediatePropagation: stop,
      });
      return passed;
    },
    status: () => nodes.form.all().find((node) => node.id === "media-status")!.textContent,
    button: (label: string) => nodes.form.all().find((node) => node.attributes["aria-label"] === label),
  };
}

test("a message waits for its files, and only what was sent is taken off", async () => {
  const chat = page();
  chat.text.value = "Look at this";
  await chat.pick("a.txt");
  assert.match(FakeRequest.sent[0]!.url, /^\/media\/upload\?name=a\.txt&size=1/);
  assert.deepEqual(chat.ids(), []);
  assert.equal(chat.submit(), false);
  assert.match(chat.status(), /Wait/);

  await chat.finish("a");
  assert.deepEqual(chat.ids(), ["a"]);
  assert.equal(chat.submit(), true);
  // A failed send reports nothing, so the file is still there for the retry.
  assert.deepEqual(chat.ids(), ["a"]);
  assert.equal(chat.submit(), true);

  // The page is sending. A file added now belongs to the next message, whatever is pressed meanwhile.
  chat.go.disabled = true;
  await chat.pick("b.txt");
  await chat.finish("b");
  chat.submit();
  chat.button("Remove a.txt")!.onclick!();
  assert.match(chat.status(), /being sent/);
  chat.window.dispatch("zorro-sent", {});
  assert.deepEqual(chat.ids(), ["b"]);
  assert.deepEqual(chat.storage(), { main: ["b"] });

  chat.window.dispatch("zorro-sent", { detail: { attachments: ["b"] } });
  assert.deepEqual(chat.ids(), []);
});

test("a failed upload holds the message until it is retried or removed; Stop always works", async () => {
  const chat = page();
  chat.text.value = "Hello";
  await chat.pick("a.txt");
  FakeRequest.sent[0]!.onerror!();
  await settled();
  assert.equal(chat.submit(), false);
  assert.match(chat.status(), /Retry or remove a\.txt/);

  chat.window.dispatch("zorro-event", { detail: { type: "live", busy: true } });
  chat.text.value = "";
  assert.equal(chat.submit(), true);
  chat.text.value = "Hello";

  chat.button("Retry a.txt")!.onclick!();
  await settled();
  assert.equal(FakeRequest.sent.length, 2);
  await chat.finish("a");
  assert.equal(chat.submit(), true);

  await chat.pick("large.txt", "x".repeat(101));
  assert.equal(FakeRequest.sent.length, 2);
  assert.equal(chat.submit(), false);
  chat.button("Remove large.txt")!.onclick!();
  assert.equal(chat.submit(), true);
  assert.deepEqual(chat.ids(), ["a"]);
});

test("a file belongs to the chat it was added in, also while it uploads", async () => {
  const chat = page();
  await chat.pick("a.txt");
  chat.visit("7");
  assert.deepEqual([chat.names(), chat.ids()], [[], []]);
  assert.deepEqual(["main", "7"].map(chat.window.zorroHasFiles), [true, false]);
  chat.text.value = "Hello";
  assert.equal(chat.submit(), true, "an upload of another chat does not hold this message");

  await chat.pick("b.txt");
  assert.equal(FakeRequest.sent.length, 1, "all chats share the queue of one upload at a time");
  await chat.finish("a");
  assert.deepEqual([chat.names(), chat.ids()], [["b.txt"], []]);
  assert.equal(chat.submit(), false);
  assert.match(FakeRequest.sent[1]!.url, /name=b\.txt/);
  await chat.finish("b");
  assert.deepEqual(chat.ids(), ["b"]);
  assert.deepEqual(chat.storage(), { main: ["a"], 7: ["b"] });

  chat.visit("main");
  assert.deepEqual([chat.names(), chat.ids(), chat.status()], [["a.txt"], ["a"], ""]);
  chat.button("Remove a.txt")!.onclick!();
  assert.deepEqual(["main", "7"].map(chat.window.zorroHasFiles), [false, true]);
  assert.deepEqual(chat.storage(), { 7: ["b"] });
});

test("a message accepted after a switch takes only its own files", async () => {
  const chat = page();
  await chat.pick("a.txt");
  await chat.finish("a");
  chat.visit("7");
  await chat.pick("b.txt");
  await chat.finish("b");

  // It fails while the other chat is open: both keep what they had.
  chat.visit("main");
  assert.equal(chat.submit(), true);
  chat.visit("7");
  chat.window.dispatch("zorro-unsent", { detail: { id: "1" } });
  assert.deepEqual(chat.storage(), { main: ["a"], 7: ["b"] });

  chat.visit("main");
  assert.equal(chat.submit(), true);
  chat.visit("7");
  chat.window.dispatch("zorro-sent", { detail: { attachments: ["a"] } });
  assert.deepEqual([chat.names(), chat.ids()], [["b.txt"], ["b"]]);
  assert.deepEqual(chat.storage(), { 7: ["b"] });
  chat.visit("main");
  assert.deepEqual([chat.names(), chat.ids()], [[], []]);
});

test("the number of files is limited for each message, not for all chats together", async () => {
  const chat = page();
  for (let n = 0; n < 10; n++) {
    await chat.pick(`${n}.txt`);
    await chat.finish(`m${n}`);
  }
  chat.visit("7");
  await chat.pick("side.txt");
  await chat.finish("side");
  assert.deepEqual(chat.ids(), ["side"]);
  chat.visit("main");
  await chat.pick("eleventh.txt");
  assert.equal(chat.ids().length, 10);
  assert.equal(FakeRequest.sent.length, 11);
  assert.equal(chat.submit(), false);
  assert.match(chat.status(), /Retry or remove eleventh\.txt/);
  chat.visit("7");
  assert.equal(chat.submit(), true);
});

test("a reload brings unsent files back to their own chats", async () => {
  const about = { kind: "text", type: "text/plain", size: 1, status: "ready" };
  const chat = page({ main: ["old", "draft", "gone"], 7: ["side"] }, [
    { id: "old", name: "old", sent: true, ...about },
    { id: "draft", name: "draft", sent: false, ...about },
    { id: "side", name: "side", sent: false, ...about },
  ]);
  // Until the server has answered they already count, and hold the message.
  assert.deepEqual(["main", "7", "8"].map(chat.window.zorroHasFiles), [true, true, false]);
  chat.text.value = "Hello";
  assert.equal(chat.submit(), false);
  assert.deepEqual(chat.storage(), { main: ["old", "draft", "gone"], 7: ["side"] });

  await settled();
  assert.deepEqual([chat.names(), chat.ids()], [["draft"], ["draft"]]);
  assert.deepEqual(chat.storage(), { main: ["draft"], 7: ["side"] });
  chat.visit("7");
  assert.deepEqual([chat.names(), chat.ids()], [["side"], ["side"]]);
});

test("files noted before they belonged to a chat are not put in any", async () => {
  const about = { kind: "text", type: "text/plain", size: 1, status: "ready", sent: false };
  const chat = page(["draft"], [{ id: "draft", name: "draft", ...about }]);
  await settled();
  for (const id of ["main", "7"]) {
    assert.equal(chat.window.zorroHasFiles(id), false);
    if (id === "main") assert.match(chat.status(), /Attach your files again/);
    chat.visit(id);
    assert.deepEqual([chat.names(), chat.ids()], [[], []]);
  }
  assert.deepEqual(chat.storage(), {});
  assert.deepEqual(chat.calls, [], "nor deleted: another tab may still have them");
});

test("messages show their attachments once the page has drawn them", async () => {
  const chat = page(
    [],
    [
      { id: "pic", name: "pic.png", kind: "image", type: "image/png", size: 5 },
      { id: "song", name: "song.mp3", kind: "audio", type: "audio/mpeg", size: 5 },
    ],
  );
  const messages = [
    { id: "1", role: "owner", text: "Hi", attachments: ["pic", { id: "song" }] },
    { id: "2", role: "zorro", text: "Hello" },
  ];
  const draw = () => {
    chat.log.children = [];
    for (const { id, role } of messages) {
      const row = Object.assign(new Node(), { className: role, dataset: { message: id } });
      row.append(new Node());
      chat.log.append(row);
    }
    chat.drawn();
  };
  chat.window.dispatch("zorro-event", { detail: { type: "history", messages } });
  for (let times = 0; times < 2; times++) {
    draw();
    chat.drawn(); // the page changes the log all the time; nothing may appear twice
    await settled();
    const media = chat.log.all().filter((node) => ["img", "audio"].includes(node.tag));
    assert.deepEqual(
      media.map((node) => [node.tag, node.src]),
      [
        ["img", "/media/view?id=pic"],
        ["audio", "/media/view?id=song"],
      ],
    );
  }
  assert.deepEqual(chat.calls, ["/media/info?ids=pic,song"]);
});
