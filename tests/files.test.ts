import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { Script } from "node:vm";
import { deflateRawSync } from "node:zlib";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { cellValue } from "../plugins/library/create.ts";
import { recognise } from "../plugins/library/formats.ts";
import { dimensions } from "../plugins/library/images.ts";
import library, { MAX_FILE, TRASH_DAYS } from "../plugins/library/index.ts";
import { inspectFile } from "../plugins/library/inspect.ts";
import { parseMarkdown, renderMarkdown, spans } from "../plugins/library/markdown.ts";
import { unzip, zipNames } from "../plugins/library/zip.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";

type App = Awaited<ReturnType<typeof openZorro>>;
type Entry = { id: string; title: string; type: string; version: number; ext?: string; snippet?: string };

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const SVG =
  '<svg viewBox="0 0 40 20"><rect width="40" height="20" fill="#b3361f"/><circle cx="20" cy="10" r="5" fill="#fff"/></svg>';
const REPORT = `# Quarterly plan

An **important** opening with a [link](https://example.com/) and *care*.

## Costs

| Item | Amount |
|---|---|
| Paper | 1,200 |
| Ink | 80.50 |
| Total | =SUM(B2:B3) |

## Steps

1. Gather
2. Decide
   - Slowly

> Measure twice.

\`\`\`
const answer = 42;
\`\`\`
`;

function fixture(t: TestContext, plugin: Plugin = library) {
  const home = mkdtempSync(join(tmpdir(), "zorro-files-"));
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
    plugins: {},
  };
  let app: App | undefined;
  t.after(async () => {
    await app?.close();
    rmSync(home, { recursive: true, force: true });
  });
  const open = async () => {
    await app?.close();
    app = await openZorro({ config, home, models, persona: "test", plugins: { library: plugin } });
    return app;
  };
  const disk = join(home, "library");
  const stored = () => (existsSync(disk) ? readdirSync(disk) : []);
  return { faux, open, disk, stored };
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
const upload = async (app: App, name: string, bytes: Uint8Array | string, extra = "") =>
  app.fetch(
    new Request(`http://localhost/library/upload?name=${encodeURIComponent(name)}${extra}`, {
      method: "POST",
      body: typeof bytes === "string" ? bytes : new Uint8Array(bytes),
    }),
  );
const done = async (response: Response): Promise<Entry> => {
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()).item;
};
const entries = async (app: App, path = "/library"): Promise<Entry[]> =>
  (await (await get(app, path)).json()).items;
const download = async (app: App, id: string, version = "") =>
  Buffer.from(
    await (await get(app, `/library/file?id=${id}${version && `&version=${version}`}`)).arrayBuffer(),
  );
const words = (text = "") => text.replace(/\s+/g, " ");

/** An archive holding one compressed file, which claims whatever size it is told to. */
function zipOf(name: string, data: Buffer, claimed = data.length) {
  const packed = deflateRawSync(data);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(packed.length, 18);
  local.writeUInt32LE(claimed, 22);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(packed.length, 20);
  central.writeUInt32LE(claimed, 24);
  central.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(46 + name.length, 12);
  end.writeUInt32LE(30 + name.length + packed.length, 16);
  return Buffer.concat([local, Buffer.from(name), packed, central, Buffer.from(name), end]);
}

test("one Markdown source becomes a real PDF, Word document, spreadsheet and deck", {
  timeout: 60_000,
}, async (t) => {
  const { open } = fixture(t);
  const app = await open();
  const make = async (type: string) => {
    const item = await done(
      await post(app, "/library/save", { title: "Quarterly plan", type, content: REPORT }),
    );
    assert.equal(item.type, type);
    const response = await get(app, `/library/file?id=${item.id}`);
    assert.match(
      response.headers.get("content-disposition") ?? "",
      new RegExp(`filename="Quarterly plan\\.${type}"`),
    );
    return { item, bytes: Buffer.from(await response.arrayBuffer()) };
  };

  const pdf = await make("pdf");
  assert.equal(pdf.bytes.toString("latin1", 0, 5), "%PDF-");
  const read = await inspectFile("pdf", "pdf", pdf.bytes);
  assert.equal(read.pages, 1);
  for (const expected of ["Quarterly plan", "important", "Paper", "Measure twice.", "const answer = 42;"])
    assert.ok(words(read.text).includes(expected), `The PDF lacks ${expected}`);

  const docx = await make("docx");
  assert.ok(zipNames(docx.bytes).has("word/document.xml"));
  const document = unzip(docx.bytes).get("word/document.xml")!.toString("utf8");
  assert.match(document, /<w:tbl>/);
  assert.match(document, /w:val="Heading1"/);
  assert.match(
    words((await inspectFile("docx", "docx", docx.bytes)).text),
    /Quarterly plan .*Decide.*Slowly/,
  );
  const preview = await (await get(app, `/library/view?id=${docx.item.id}`)).text();
  assert.match(preview, /<h1[^>]*>.*Quarterly plan<\/h1>/);
  assert.match(preview, /<strong>important<\/strong>/);

  const xlsx = await make("xlsx");
  const parts = unzip(xlsx.bytes);
  assert.match(parts.get("xl/workbook.xml")!.toString("utf8"), /name="Costs"/);
  const sheet = parts.get("xl/worksheets/sheet1.xml")!.toString("utf8");
  assert.match(sheet, /<f>SUM\(B2:B3\)<\/f>/);
  assert.match(sheet, /<v>1200<\/v>/);
  assert.match(
    await (await get(app, `/library/view?id=${xlsx.item.id}`)).text(),
    /<h2>Costs<\/h2>.*<td>1,200</s,
  );

  const pptx = await make("pptx");
  const slides = [...zipNames(pptx.bytes)].filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name));
  // The title with its opening text, the table and the steps.
  assert.equal(slides.length, 3);
  const deck = await inspectFile("pptx", "pptx", pptx.bytes);
  assert.equal(deck.pages, slides.length);
  assert.match(words(deck.text), /Slide 1 Quarterly plan.*Costs.*Paper.*Steps.*Gather/);
  assert.match(
    await (await get(app, `/library/view?id=${pptx.item.id}`)).text(),
    /<h2>Costs<\/h2>|<p>Costs<\/p>/,
  );
});

test("an image is drawn from SVG and can be placed in documents", { timeout: 60_000 }, async (t) => {
  const { open } = fixture(t);
  const app = await open();
  const image = await done(await post(app, "/library/save", { title: "Logo", type: "image", content: SVG }));
  const view = await get(app, `/library/view?id=${image.id}`);
  assert.equal(view.headers.get("content-type"), "image/png");
  const drawn = Buffer.from(await view.arrayBuffer());
  assert.deepEqual(dimensions(drawn, "png"), { width: 1600, height: 800 });

  const content = `# With a picture\n\n![The logo](library:${image.id})\n`;
  for (const [type, media] of [
    ["docx", /^word\/media\//],
    ["pptx", /^ppt\/media\//],
  ] as const) {
    const { id } = await done(await post(app, "/library/save", { title: "Pictured", type, content }));
    assert.ok(
      [...zipNames(await download(app, id))].some((name) => media.test(name)),
      type,
    );
  }
  const pdf = await done(await post(app, "/library/save", { title: "Pictured", type: "pdf", content }));
  const page = await get(app, `/library/page?id=${pdf.id}&page=1`);
  assert.equal(page.status, 200);
  assert.ok(dimensions(Buffer.from(await page.arrayBuffer()), "png")!.width >= 1000);
  assert.equal((await get(app, `/library/page?id=${pdf.id}&page=2`)).status, 404);

  const markdown = await done(await post(app, "/library/save", { title: "Note", type: "markdown", content }));
  assert.match(
    await (await get(app, `/library/view?id=${markdown.id}`)).text(),
    /<img src="data:image\/png;base64,/,
  );

  const refused: [string, string, RegExp][] = [
    ["pdf", "![x](library:000000000000)", /no image 000000000000/],
    ["image", "<svg><rect/></svg>", /viewBox/],
    ["image", "a red square", /<svg>/],
    ["image", `<!DOCTYPE svg [<!ENTITY a "b">]>${SVG}`, /DOCTYPE/],
    ["xlsx", "# No tables here", /table/],
  ];
  for (const [type, source, message] of refused) {
    const response = await post(app, "/library/save", { title: "Bad", type, content: source });
    assert.equal(response.status, 400, type);
    assert.match((await response.json()).error, message);
  }
  assert.equal((await entries(app)).length, 5);
});

test("Zorro makes files with tools, once, and can look at images", { timeout: 60_000 }, async (t) => {
  type Result = { isError?: boolean; output?: readonly { type: string; text?: string; mimeType?: string }[] };
  const results: Result[] = [];
  const replaying: Plugin = async (zorro, options) => {
    const original = await library(zorro, options);
    const tools = original.extension?.tools?.map((tool) => ({
      ...tool,
      execute: (async (...args) => {
        const first = await tool.execute(...args);
        // A call that ran before a crash runs again after it and must change nothing more.
        assert.deepEqual(await tool.execute(...args), first);
        results.push(first as unknown as Result);
        return first;
      }) as typeof tool.execute,
    }));
    return { ...original, extension: { ...original.extension, tools } };
  };
  const { faux, open, stored } = fixture(t, replaying);
  const app = await open();
  const call = (name: string, input: Record<string, string | number>) =>
    fauxAssistantMessage(fauxToolCall(name, input), { stopReason: "toolUse" });
  const said = (at: number) => results[at]?.output?.[0]?.text ?? "";
  const id = () => /id ([0-9a-f]{12})/.exec(said(0))?.[1] ?? "";
  faux.setResponses([
    call("library_create", { title: "Logo", format: "image", content: SVG }),
    () => call("library_read", { id: id() }),
    () =>
      call("library_create", {
        id: id(),
        title: "Logo",
        format: "image",
        content: SVG.replace("#fff", "#000"),
      }),
    () => call("library_restore", { id: id(), version: 1 }),
    () => call("library_delete", { id: id() }),
    () => call("library_restore", { id: id() }),
    call("library_search", { query: "circle LOGO" }),
    call("library_create", { title: "Empty", format: "xlsx", content: "words only" }),
    fauxAssistantMessage("Done."),
  ]);
  const { main, ctx, message } = app.zorro;
  const submission = await main.submit(message("Make a logo.", "owner"), ctx);
  assert.equal((await submission.wait(ctx)).status, "done");

  assert.equal(results.length, 8);
  assert.equal(results[1]!.output?.[1]?.type, "image");
  assert.match(results[1]!.output?.[1]?.mimeType ?? "", /^image\/(png|jpeg)$/);
  assert.match(said(3), /as version 3/);
  assert.match(said(4), /trash/);
  assert.match(said(5), /Restored/);
  assert.match(said(6), new RegExp(id()));
  assert.equal(results[7]!.isError, true);

  const [item, ...others] = await entries(app);
  assert.equal(others.length, 0);
  assert.equal(item!.version, 3);
  assert.deepEqual(await download(app, id(), "1"), await download(app, id(), "3"));
  // Versions 1 and 3 share a file, and the replays left none behind.
  assert.equal(stored().length, 2);
});

test("uploads keep their exact bytes and are judged by content, not name", { timeout: 60_000 }, async (t) => {
  const { open, stored } = fixture(t);
  const app = await open();
  const photo = await done(await upload(app, "Holiday photo.txt", PNG));
  assert.deepEqual([photo.title, photo.type, photo.ext], ["Holiday photo", "image", "png"]);
  assert.deepEqual(await download(app, photo.id), PNG);

  const csv = await done(await upload(app, "costs.csv", "item,amount\npaper,12\n"));
  assert.deepEqual([csv.type, csv.ext], ["text", "csv"]);
  assert.match(
    (await get(app, `/library/file?id=${csv.id}`)).headers.get("content-disposition") ?? "",
    /costs\.csv/,
  );
  const edited = await done(
    await post(app, "/library/save", { id: csv.id, title: "costs", type: "text", content: "a,b" }),
  );
  assert.equal(edited.ext, "csv");

  const page = await done(await upload(app, "page.html", "\ufeff<h1>Hi</h1>"));
  assert.equal(page.type, "html");
  assert.equal(await (await get(app, `/library/file?id=${page.id}`)).text(), "<h1>Hi</h1>");

  // A program stays a plain download, whatever it is called.
  const program = await done(await upload(app, "invoice.pdf", Buffer.from([0x4d, 0x5a, 0, 1, 2, 3])));
  assert.equal(program.type, "file");
  const file = await get(app, `/library/file?id=${program.id}`);
  assert.equal(file.headers.get("content-type"), "application/octet-stream");
  assert.match(file.headers.get("content-disposition") ?? "", /^attachment;/);
  assert.match(await (await get(app, `/library/view?id=${program.id}`)).text(), /no preview/);

  const drawing = await done(await upload(app, "drawing.svg", `${SVG}<script>alert(1)</script>`));
  const view = await get(app, `/library/view?id=${drawing.id}`);
  assert.equal(view.headers.get("content-type"), "image/svg+xml");
  assert.match(view.headers.get("content-security-policy") ?? "", /^sandbox; default-src 'none'/);

  // Damaged files are kept, with a word about it.
  const damaged = await upload(app, "damaged.pdf", "%PDF-1.7 nothing more");
  assert.equal((await damaged.clone().json()).notes.length, 1);
  assert.equal((await done(damaged)).type, "pdf");

  const before = stored().length;
  assert.equal((await upload(app, "empty.bin", "")).status, 400);
  assert.equal((await upload(app, "", "text")).status, 400);
  assert.equal((await upload(app, "x.txt", "text", "&id=../../etc")).status, 404);
  assert.equal((await upload(app, "x.png", PNG, "&id=000000000000")).status, 404);
  assert.equal((await upload(app, "huge.bin", Buffer.alloc(MAX_FILE + 1))).status, 413);
  assert.equal(stored().length, before);
});

test("uploaded Office and PDF files are searchable by what they say", { timeout: 60_000 }, async (t) => {
  const { open } = fixture(t);
  const app = await open();
  for (const type of ["pdf", "docx", "xlsx", "pptx"]) {
    const content = `# Report\n\n| Animal | Count |\n|---|---|\n| Pangolin ${type} | 7 |\n`;
    const { id } = await done(await post(app, "/library/save", { title: "Source", type, content }));
    const bytes = await download(app, id);
    assert.equal((await post(app, "/library/delete", { id })).status, 200);
    const uploaded = await done(await upload(app, `Field notes ${type}.${type}`, bytes));
    assert.equal(uploaded.type, type);
    const hits = await entries(app, `/library/search?q=${encodeURIComponent(`PANGOLIN ${type}`)}`);
    assert.deepEqual(
      hits.map((hit) => hit.id),
      [uploaded.id],
    );
    assert.match(hits[0]!.snippet ?? "", /Pangolin/);
    const { versions } = await (await get(app, `/library/history?id=${uploaded.id}`)).json();
    assert.equal(versions[0].editable, false);
  }
  assert.equal((await entries(app, "/library/search?q=field")).length, 4);
  assert.equal((await entries(app, "/library/search?q=field&type=docx")).length, 1);
  assert.deepEqual(await entries(app, "/library/search?q=armadillo"), []);
  assert.deepEqual(await entries(app, "/library/search?q="), []);
});

test("history keeps each version of a file, and an old one can come back", async (t) => {
  const { open, stored } = fixture(t);
  const app = await open();
  const second = Buffer.concat([PNG, Buffer.from("more")]);
  const { id } = await done(await upload(app, "One.png", PNG, "&requestId=once"));
  // A retried upload and an unchanged new version add nothing.
  assert.equal((await done(await upload(app, "One.png", PNG, "&requestId=once"))).version, 1);
  assert.equal((await done(await upload(app, "Again.png", PNG, `&id=${id}`))).version, 1);
  assert.equal(stored().length, 1);

  const replaced = await done(await upload(app, "Other name.png", second, `&id=${id}`));
  assert.deepEqual([replaced.version, replaced.title], [2, "One"]);
  assert.equal((await done(await post(app, "/library/revert", { id, version: 1 }))).version, 3);
  assert.deepEqual(await download(app, id), PNG);
  assert.deepEqual(await download(app, id, "2"), second);
  assert.equal(stored().length, 2);
  assert.equal((await post(app, "/library/revert", { id, version: 9 })).status, 404);
  assert.equal((await post(app, "/library/revert", { id, version: "constructor" })).status, 404);
  assert.equal((await post(app, "/library/revert", { id: "000000000000", version: 1 })).status, 404);
});

test("deleted files wait in the trash, then are gone with their bytes", async (t) => {
  const { open, stored } = fixture(t);
  let app = await open();
  const { id } = await done(await upload(app, "Keep.png", PNG));
  const other = await done(await upload(app, "Drop.png", PNG));

  assert.equal((await post(app, "/library/delete", { id })).status, 200);
  assert.deepEqual(
    (await entries(app)).map((item) => item.id),
    [other.id],
  );
  assert.equal((await get(app, `/library/file?id=${id}`)).status, 404);
  assert.deepEqual(await entries(app, "/library/search?q=keep"), []);
  const [waiting] = (await (await get(app, "/library/trash")).json()).items;
  assert.equal(waiting.id, id);
  assert.equal(waiting.until - waiting.deletedAt, TRASH_DAYS * 24 * 60 * 60 * 1000);

  app = await open();
  assert.equal((await done(await post(app, "/library/restore", { id }))).title, "Keep");
  assert.deepEqual(await download(app, id), PNG);
  assert.deepEqual(await entries(app, "/library/trash"), []);
  assert.equal((await post(app, "/library/restore", { id })).status, 404);

  // Only something already in the trash can be deleted for good.
  assert.equal((await post(app, "/library/purge", { id: other.id })).status, 404);
  await post(app, "/library/delete", { id: other.id });
  assert.equal((await post(app, "/library/purge", { id: other.id })).status, 200);
  assert.equal((await post(app, "/library/restore", { id: other.id })).status, 404);
  assert.equal(stored().length, 1);

  await post(app, "/library/delete", { id });
  const now = Date.now();
  t.mock.method(Date, "now", () => now + (TRASH_DAYS + 1) * 24 * 60 * 60 * 1000);
  assert.deepEqual(await entries(app, "/library/trash"), []);
  assert.equal((await post(app, "/library/restore", { id })).status, 404);
  await open();
  assert.deepEqual(stored(), []);
});

test("a start removes files no record names and leaves everything else", async (t) => {
  const { open, disk, stored } = fixture(t);
  let app = await open();
  const { id } = await done(await upload(app, "Kept.png", PNG));
  mkdirSync(disk, { recursive: true });
  writeFileSync(join(disk, crypto.randomUUID()), "left by a crash");
  writeFileSync(join(disk, "notes.txt"), "not ours");
  app = await open();
  assert.equal(stored().length, 2);
  assert.ok(stored().includes("notes.txt"));
  assert.deepEqual(await download(app, id), PNG);
});

test("/files serves the same page, which runs only its own script", async (t) => {
  const { open } = fixture(t);
  const app = await open();
  const response = await get(app, "/files");
  assert.equal(response.status, 200);
  const page = await response.text();
  assert.equal(page, await (await get(app, "/library/ui")).text());
  const script = page.split("<script>")[1]!.split("</script>")[0]!;
  new Script(script);
  const policy = response.headers.get("content-security-policy") ?? "";
  assert.ok(policy.includes(`'sha256-${createHash("sha256").update(script).digest("base64")}'`));
  assert.match(page, /<a href="\/">/);
  // Every route the page calls exists, from the root of the same origin.
  const paths = new Set(
    [...script.matchAll(/(?:call|send)\("(\/library[a-z/]*)/g)].map((match) => match[1]!),
  );
  assert.ok(paths.size >= 8);
  for (const path of paths) {
    const answers = [await get(app, path), await post(app, path, {})];
    const bodies = await Promise.all(answers.map((answer) => answer.text()));
    assert.ok(
      bodies.some((body) => body !== "Not found"),
      `The page calls ${path}, which does not exist`,
    );
  }
  for (const field of ["find", "kind", "name", "type"])
    assert.match(page, new RegExp(`<label><span class="sr">[^<]+</span><(?:input|select) id="${field}"`));
});

test("spreadsheet cells become numbers, dates and formulas only when they safely can", () => {
  assert.deepEqual(cellValue("1,234.50"), { value: 1234.5, format: "#,##0.00" });
  assert.deepEqual(cellValue("-7"), { value: -7 });
  assert.deepEqual(cellValue("12.5%"), { value: 0.125, format: "0.0%" });
  assert.deepEqual(cellValue("$30"), { value: 30, format: '"$"#,##0' });
  assert.deepEqual(cellValue("2027-01-31"), {
    value: new Date("2027-01-31T00:00:00Z"),
    format: "yyyy-mm-dd",
  });
  assert.deepEqual(cellValue("=B2*C2*D2"), { value: { formula: "B2*C2*D2" } });
  for (const text of ["007", "12345678901234567890", "2027-02-31", "1,23", "="])
    assert.deepEqual(cellValue(text), { value: text });
  assert.deepEqual(cellValue("**bold**"), { value: "bold" });
  for (const formula of [
    '=WEBSERVICE("https://example.com")',
    "=HYPERLINK(A1)",
    "=cmd|'/c calc'!A1",
    "=[x.xlsx]A!A1",
  ])
    assert.equal(typeof cellValue(formula).value, "string", formula);
});

test("archives are read by what they hold, not by what they claim", () => {
  const zip = zipOf("word/document.xml", Buffer.alloc(1_000_000), 10);
  assert.throws(() => unzip(zip, undefined, 1000));
  assert.equal(unzip(zip).get("word/document.xml")!.length, 1_000_000);
  assert.deepEqual(recognise(zip, "letter.docx"), { type: "docx", ext: "docx" });
  assert.deepEqual(recognise(zip, "letter"), { type: "docx", ext: "docx" });
  assert.deepEqual(recognise(zip, "macros.docm"), { type: "file", ext: "docm" });
  assert.deepEqual(recognise(zip.subarray(0, 40), "cut.docx"), { type: "file", ext: "docx" });
  for (const bytes of [Buffer.alloc(0), Buffer.from("PK\x05\x06"), zip.subarray(0, zip.length - 30)])
    assert.throws(() => unzip(bytes));
});

test("Markdown parses into blocks and runs shared by every format", () => {
  assert.deepEqual(parseMarkdown("| a | b \\| c |\n|---|---|\n| 1 | 2 |"), [
    { kind: "table", head: ["a", "b | c"], rows: [["1", "2"]] },
  ]);
  assert.deepEqual(parseMarkdown("text\n![Alt](library:0123456789ab)"), [
    { kind: "paragraph", lines: ["text"] },
    { kind: "image", id: "0123456789ab", alt: "Alt" },
  ]);
  assert.deepEqual(spans("a **b** *c* `d*` [e](https://example.com/)"), [
    { text: "a " },
    { text: "b", bold: true },
    { text: " " },
    { text: "c", italic: true },
    { text: " " },
    { text: "d*", code: true },
    { text: " " },
    { text: "e", link: "https://example.com/" },
  ]);
  assert.match(renderMarkdown("![<b>](library:0123456789ab)"), /Missing picture: &lt;b&gt;/);
});
