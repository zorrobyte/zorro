import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import ExcelJS from "exceljs";
import { mediaInput, mediaRoutes, TEXT_LIMIT } from "../plugins/chat/media.ts";
import { inspectFile, pdfPages, previewOffice } from "../plugins/library/inspect.ts";
import { decodeXml, openZip, relations } from "../src/documents.ts";
import type { Zorro } from "../src/plugin.ts";

// ---- Files to read ----

type Files = [name: string, content: string | Buffer][];

function zip(files: Files, { method = 8, flags = 0 } = {}): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of files) {
    const path = Buffer.from(name);
    const data = typeof content === "string" ? Buffer.from(content) : content;
    const packed = method === 8 ? deflateRawSync(data) : data;
    // The fields both headers share, from the version up to the length of the extra field.
    const shared = Buffer.alloc(26);
    shared.writeUInt16LE(20, 0);
    shared.writeUInt16LE(flags, 2);
    shared.writeUInt16LE(method, 4);
    shared.writeUInt32LE(crc32(data), 10);
    shared.writeUInt32LE(packed.length, 14);
    shared.writeUInt32LE(data.length, 18);
    shared.writeUInt16LE(path.length, 22);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    central.push(Buffer.from("PK\x01\x02\x14\x00", "latin1"), shared, tail, path);
    local.push(Buffer.from("PK\x03\x04", "latin1"), shared, path, packed);
    offset += 30 + path.length + packed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.write("PK\x05\x06", "latin1");
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

/** One page for each text; an empty text makes a blank page. */
function pdf(texts: string[]): Buffer {
  const pageAt = (index: number) => 4 + 2 * index;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Count ${texts.length} /Kids [${texts.map((_, i) => `${pageAt(i)} 0 R`).join(" ")}] >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ...texts.flatMap((text, i) => {
      const drawing = text ? `BT /F1 24 Tf 72 700 Td (${text}) Tj ET` : "";
      return [
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${pageAt(i) + 1} 0 R >>`,
        `<< /Length ${drawing.length} >>\nstream\n${drawing}\nendstream`,
      ];
    }),
  ];
  let out = "%PDF-1.4\n";
  const offsets = objects.map((object, i) => {
    const at = out.length;
    out += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return `${String(at).padStart(10, "0")} 00000 n \n`;
  });
  const size = objects.length + 1;
  const table = `xref\n0 ${size}\n0000000000 65535 f \n${offsets.join("")}`;
  const trailer = `trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${out.length}\n%%EOF\n`;
  return Buffer.from(out + table + trailer, "latin1");
}

const PACKAGE = "http://schemas.openxmlformats.org/package/2006";
const RELATION = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const rels = (entries: [id: string, type: string, target: string][]) =>
  `<Relationships xmlns="${PACKAGE}/relationships">${entries
    .map(([id, type, target]) => `<Relationship Id="${id}" Type="${RELATION}/${type}" Target="${target}"/>`)
    .join("")}</Relationships>`;

const docx = (paragraphs: string[]) =>
  zip([
    [
      "[Content_Types].xml",
      `<Types xmlns="${PACKAGE}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/></Types>`,
    ],
    ["_rels/.rels", rels([["rId1", "officeDocument", "word/document.xml"]])],
    [
      "word/document.xml",
      `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs
        .map((text) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`)
        .join("")}</w:body></w:document>`,
    ],
  ]);

const PICTURE = Buffer.from("not looked at by the reader");
/** The second file is the first slide shown. */
const pptx = () => {
  const shape = (text: string, kind = "body") =>
    `<p:sp><p:nvPr><p:ph type="${kind}"/></p:nvPr><p:txBody><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp>`;
  return zip([
    [
      "ppt/presentation.xml",
      '<p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId1"/></p:sldIdLst>',
    ],
    [
      "ppt/_rels/presentation.xml.rels",
      rels([
        ["rId1", "slide", "slides/slide1.xml"],
        ["rId2", "slide", "slides/slide2.xml"],
      ]),
    ],
    ["ppt/slides/slide1.xml", `<p:sld>${shape("Costs &amp; risks")}</p:sld>`],
    [
      "ppt/slides/slide2.xml",
      `<p:sld>${shape("Welcome", "ctrTitle")}<p:pic><a:blip r:embed="rId1"/></p:pic></p:sld>`,
    ],
    ["ppt/slides/_rels/slide2.xml.rels", rels([["rId1", "image", "../media/image1.png"]])],
    ["ppt/media/image1.png", PICTURE],
  ]);
};

async function xlsx(): Promise<Buffer> {
  const book = new ExcelJS.Workbook();
  const totals = book.addWorksheet("Totals");
  totals.getCell("A1").value = "Item";
  totals.getCell("C1").value = "Share";
  totals.getCell("A2").value = "R&D";
  totals.getCell("C2").value = 0.25;
  totals.getCell("C2").numFmt = "0%";
  book.addWorksheet("Notes", { state: "hidden" }).getCell("A1").value = "aside";
  return Buffer.from((await book.xlsx.writeBuffer()) as unknown as Uint8Array);
}

// ---- The chat, through its routes and its worker ----

function chat(t: TestContext, closed: Promise<void> = new Promise(() => {})) {
  const home = mkdtempSync(join(tmpdir(), "zorro-readers-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const logs: string[] = [];
  const zorro = {
    config: { plugins: { chat: {} }, model: "test/test", providers: {} },
    home,
    harness: { closed },
    log: (_plugin: string, message: string) => logs.push(message),
  } as unknown as Zorro;
  const upload = mediaRoutes(zorro)["POST /media/upload"]!;
  /** Everything the model is told about the file. */
  const tell = async (name: string, bytes: Buffer): Promise<string> => {
    const query = new URLSearchParams({ name, size: String(bytes.length) });
    const response = await upload(
      new Request(`http://localhost/media/upload?${query}`, { method: "POST", body: new Uint8Array(bytes) }),
    );
    assert.equal(response.status, 200, await response.clone().text());
    const [part] = await mediaInput(zorro, [(await response.json()).item.id]);
    assert.ok(part?.type === "text");
    return part.text;
  };
  return { logs, tell };
}
const contents = (told: string) => /<(attachment-\w+)>\n(.*)\n<\/\1>/s.exec(told)?.[2];

test("the chat reads every document format in its worker", { timeout: 60_000 }, async (t) => {
  const { tell, logs } = chat(t);
  const cell = (text: string) => `<table:table-cell><text:p>${text}</text:p></table:table-cell>`;
  const ods = zip([["content.xml", `<table:table-row>${cell("A")}${cell("B &lt; C")}</table:table-row>`]]);
  const files: [name: string, bytes: Buffer, text: string][] = [
    ["a.pdf", pdf(["First page", "", "Third page"]), "Page 1\nFirst page\n\nPage 3\nThird page"],
    ["a.docx", docx(["Fish &amp; chips", "Second"]), "Fish & chips\nSecond"],
    ["a.xlsx", await xlsx(), "Sheet Totals\nItem\t\tShare\nR&D\t\t0.25\n\nSheet Notes\naside"],
    ["a.pptx", pptx(), "Slide 1\nCosts & risks\n\nSlide 2\nWelcome"],
    ["a.ods", ods, "A\tB < C"],
  ];
  for (const [name, bytes, text] of files) assert.equal(contents(await tell(name, bytes)), text, name);
  assert.deepEqual(logs, []);
});

test("the chat keeps the start of a long document and says so", { timeout: 60_000 }, async (t) => {
  const { tell } = chat(t);
  const told = await tell("long.docx", docx(["x".repeat(3 * TEXT_LIMIT)]));
  assert.equal(contents(told)?.length, TEXT_LIMIT);
  assert.match(told, /\[Only the beginning is shown\.\]$/);
});

test("the chat reports scans and files it cannot read", { timeout: 60_000 }, async (t) => {
  const { tell, logs } = chat(t);
  assert.match(await tell("scan.pdf", pdf([""])), /No text was found in this document\. It may be a scan\./);
  assert.deepEqual(logs, []);
  const whole = docx(["text"]);
  const damaged: [string, Buffer][] = [
    ["bad.pdf", Buffer.from("%PDF-1.7\nnothing else")],
    ["cut.docx", whole.subarray(0, whole.length - 30)],
    ["bomb.docx", zip([["word/document.xml", Buffer.alloc(65 * 1024 * 1024)]])],
    ["locked.xlsx", zip([["xl/workbook.xml", "<workbook/>"]], { flags: 1 })],
  ];
  for (const [name, bytes] of damaged)
    assert.match(await tell(name, bytes), /This file could not be read\./, name);
  // Reported once each, and the reader still works afterwards.
  assert.equal(logs.length, damaged.length);
  assert.equal(contents(await tell("good.docx", whole)), "text");
});

test("shutting down stops the reader", { timeout: 60_000 }, async (t) => {
  const { tell } = chat(t, Promise.resolve());
  await assert.rejects(tell("a.docx", docx(["text"])), /Zorro is stopping/);
});

// ---- The library ----

test("the library reads text and page counts", { timeout: 60_000 }, async () => {
  assert.deepEqual(await inspectFile("pdf", "pdf", pdf(["First page", "", "Third page"])), {
    pages: 3,
    text: "First page\n\n\n\nThird page",
  });
  assert.deepEqual(await inspectFile("docx", "docx", docx(["Fish &amp; chips", "Second"])), {
    text: "Fish & chips\n\nSecond",
  });
  // Values as a spreadsheet shows them, from visible sheets only.
  assert.deepEqual(await inspectFile("xlsx", "xlsx", await xlsx()), {
    text: "Totals\nItem\t\tShare\nR&D\t\t25%",
  });
  // In the order the slides are shown.
  assert.deepEqual(await inspectFile("pptx", "pptx", pptx()), {
    text: "Slide 1\nWelcome\n\nSlide 2\nCosts & risks",
    pages: 2,
  });
});

test("the library previews Office files as escaped HTML", { timeout: 60_000 }, async () => {
  assert.equal(await previewOffice("docx", docx(["Fish &amp; chips"])), "<p>Fish &amp; chips</p>");
  const sheets = await previewOffice("xlsx", await xlsx());
  assert.match(sheets, /<h2>Totals<\/h2>.*<td>R&amp;D<\/td><td><\/td><td>25%<\/td>/);
  assert.doesNotMatch(sheets, /Notes/);
  const slides = await previewOffice("pptx", pptx());
  assert.match(slides, /^<section class="slide"><small>1<\/small><h2>Welcome<\/h2>/);
  assert.ok(slides.includes(`<img src="data:image/png;base64,${PICTURE.toString("base64")}"`));
  assert.match(slides, /<p>Costs &amp; risks<\/p>/);
});

test("the library draws PDF pages", { timeout: 60_000 }, async () => {
  const pages = pdfPages();
  let reads = 0;
  const read = async () => {
    reads++;
    return pdf(["One", "Two"]);
  };
  try {
    const drawn = await pages.draw("key", read, 2);
    assert.equal(drawn?.toString("latin1", 1, 4), "PNG");
    assert.equal(await pages.draw("key", read, 3), undefined);
    assert.equal(reads, 1);
  } finally {
    await pages.close();
  }
});

test("the library refuses damaged files", { timeout: 60_000 }, async () => {
  await assert.rejects(inspectFile("pdf", "pdf", Buffer.from("%PDF-1.7\nnothing else")));
  const files = { docx: docx(["text"]), xlsx: await xlsx(), pptx: pptx() };
  for (const type of ["docx", "xlsx", "pptx"] as const) {
    const bytes = files[type];
    const cut = bytes.subarray(0, bytes.length - 30);
    await assert.rejects(inspectFile(type, type, cut), /zip archive/, type);
    await assert.rejects(previewOffice(type, Buffer.from("PK")), /not a zip archive/, type);
  }
});

// ---- The shared parts ----

test("archives are held to their limits, whatever they declare", () => {
  const files: Files = [
    ["a.txt", "a".repeat(1000)],
    ["b.txt", "b".repeat(1000)],
  ];
  const roomy = { files: 2, entry: 1000, total: 2000 };
  for (const method of [0, 8]) {
    const bytes = zip(files, { method });
    assert.equal(openZip(bytes, roomy).unpack().get("b.txt")?.length, 1000);
    assert.throws(() => openZip(bytes, { ...roomy, files: 1 }), /too many files/);
    const tight = openZip(bytes, { ...roomy, total: 1500 });
    // Unpacked on request, and counted together.
    assert.deepEqual(tight.names, ["a.txt", "b.txt"]);
    assert.equal(tight.text("missing"), "");
    assert.equal(tight.text("a.txt").length, 1000);
    assert.throws(() => tight.text("b.txt"));
    assert.equal(openZip(bytes, { ...roomy, total: 1500 }).unpack((name) => name === "b.txt").size, 1);
  }
  assert.throws(() => openZip(zip(files), { ...roomy, entry: 999 }).text("a.txt"));

  // An archive that claims its files are tiny is measured by what comes out.
  const lying = zip(files);
  for (let at = lying.indexOf("PK\x01\x02"); at >= 0; at = lying.indexOf("PK\x01\x02", at + 1))
    lying.writeUInt32LE(1, at + 24);
  assert.throws(() => openZip(lying, { ...roomy, total: 1500 }).unpack());

  assert.throws(() => openZip(zip(files, { flags: 1 }), roomy).unpack(), /unreadable/);
  assert.throws(() => openZip(zip(files, { method: 12 }), roomy).unpack(), /unsupported/);
  assert.throws(() => openZip(Buffer.alloc(0), roomy), /not a zip archive/);
  const damaged = zip(files);
  damaged.write("XX", damaged.indexOf("PK\x01\x02"));
  assert.throws(() => openZip(damaged, roomy), /damaged/);
});

test("XML text and relationships are decoded", () => {
  assert.equal(decodeXml("&lt;a&gt; &amp;amp; &#65;&#x1F98A;"), "<a> &amp; A🦊");
  assert.equal(decodeXml("&constructor; &nbsp; &#0;&#x110000;|"), "&constructor; &nbsp; |");
  assert.deepEqual(
    [...relations('<Relationship Target="a&amp;b.xml" Id="rId1"/><Relationship Id="rId2" Target="c.xml"/>')],
    [
      ["rId1", "a&b.xml"],
      ["rId2", "c.xml"],
    ],
  );
});
