/**
 * Reading PDF, Office and OpenDocument files, for every plugin that needs to.
 *
 * Files come from outside, so nothing here trusts the sizes they claim. Nothing here limits time either: a caller
 * that takes files from anyone runs `documentText` in a worker it can stop.
 */
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";

const MiB = 1024 * 1024;

// ---- ZIP, the container of Office files ----

export interface ZipLimits {
  /** Files in the archive. */
  files: number;
  /** Bytes one packed file may unpack to. */
  entry: number;
  /** Bytes everything read from the archive may add up to. */
  total: number;
}

type Entry = { name: string; encrypted: boolean; method: number; packed: number; at: number };

const END = Buffer.from("PK\x05\x06", "latin1");
const END_SIZE = 22;

function directory(bytes: Buffer, maxFiles: number): Entry[] {
  const end = bytes.length < END_SIZE ? -1 : bytes.lastIndexOf(END, bytes.length - END_SIZE);
  if (end < 0) throw new Error("not a zip archive");
  const count = bytes.readUInt16LE(end + 10);
  if (count > maxFiles) throw new Error("too many files in the archive");
  let at = bytes.readUInt32LE(end + 16);
  const entries: Entry[] = [];
  for (let left = count; left > 0; left--) {
    if (bytes.readUInt32LE(at) !== 0x02014b50) throw new Error("damaged zip archive");
    const nameEnd = at + 46 + bytes.readUInt16LE(at + 28);
    entries.push({
      name: bytes.toString("utf8", at + 46, nameEnd),
      encrypted: (bytes.readUInt16LE(at + 8) & 1) === 1,
      method: bytes.readUInt16LE(at + 10),
      packed: bytes.readUInt32LE(at + 20),
      at: bytes.readUInt32LE(at + 42),
    });
    at = nameEnd + bytes.readUInt16LE(at + 30) + bytes.readUInt16LE(at + 32);
  }
  return entries;
}

/** Opens an archive. Files are unpacked when asked for; passing a limit throws, whatever sizes the archive declares. */
export function openZip(bytes: Buffer, limits: ZipLimits) {
  const entries = directory(bytes, limits.files);
  const byName = new Map(entries.map((entry) => [entry.name, entry]));
  let left = limits.total;

  function unpackEntry({ encrypted, method, packed, at }: Entry): Buffer {
    if (encrypted || bytes.readUInt32LE(at) !== 0x04034b50) throw new Error("unreadable zip archive");
    if (method !== 0 && method !== 8) throw new Error("unsupported zip compression");
    const start = at + 30 + bytes.readUInt16LE(at + 26) + bytes.readUInt16LE(at + 28);
    const body = bytes.subarray(start, start + packed);
    const maxOutputLength = Math.max(1, Math.min(limits.entry, left));
    const content = method === 0 ? body : inflateRawSync(body, { maxOutputLength });
    left -= content.length;
    if (left < 0 || content.length > limits.entry) throw new Error("the archive unpacks to too much");
    return content;
  }

  return {
    names: [...byName.keys()],
    /** One file as text; empty when the archive has no such file. */
    text(name: string): string {
      const entry = byName.get(name);
      return entry ? unpackEntry(entry).toString("utf8") : "";
    },
    /** All wanted files at once. Without a filter it proves that the whole archive is sound and within the limits. */
    unpack(wanted: (name: string) => boolean = () => true): Map<string, Buffer> {
      const files = new Map<string, Buffer>();
      for (const entry of entries) if (wanted(entry.name)) files.set(entry.name, unpackEntry(entry));
      return files;
    },
  };
}

// ---- XML ----

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

export const decodeXml = (text: string) =>
  text.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(\w+));/gi, (whole, decimal, hex, name) => {
    if (name) return Object.hasOwn(ENTITIES, name) ? ENTITIES[name]! : whole;
    const point = decimal ? Number(decimal) : Number.parseInt(hex, 16);
    return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : "";
  });

const attribute = (tag: string, name: string) =>
  decodeXml(new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1] ?? "");

/** The targets in an Office `.rels` file, by id. */
export const relations = (xml: string) =>
  new Map(
    Array.from(xml.matchAll(/<Relationship\s[^>]*>/g), ([tag]): [string, string] => [
      attribute(tag, "Id"),
      attribute(tag, "Target"),
    ]),
  );

// ---- PDF ----

export async function openPdf(bytes: Buffer) {
  const path = "pdfjs-dist/legacy/build/pdf.mjs";
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const asset = (name: string) => fileURLToPath(new URL(`../../${name}/`, import.meta.resolve(path)));
  const task = getDocument({
    // pdf.js takes the memory over, so it gets a copy.
    data: new Uint8Array(bytes),
    standardFontDataUrl: asset("standard_fonts"),
    cMapUrl: asset("cmaps"),
    cMapPacked: true,
    wasmUrl: asset("wasm"),
    verbosity: 0,
  });
  return { pdf: await task.promise, close: () => task.destroy() };
}
export type OpenPdf = Awaited<ReturnType<typeof openPdf>>;

/** The text of each page in turn, so a long document is only read as far as it is used. */
export async function* pdfText({ pdf }: OpenPdf): AsyncGenerator<string> {
  for (let number = 1; number <= pdf.numPages; number++) {
    const page = await pdf.getPage(number);
    const { items } = await page.getTextContent();
    const text = items.map((item) => ("str" in item ? item.str + (item.hasEOL ? "\n" : "") : "")).join("");
    page.cleanup();
    yield text;
  }
}

// ---- Plain text of a whole document ----

export type DocumentFormat = "pdf" | "docx" | "xlsx" | "pptx" | "odt" | "ods" | "odp";

/** The number of files is only bounded by the format itself, since each one is unpacked on its own. */
const TEXT_LIMITS: ZipLimits = { files: 0xffff, entry: 64 * MiB, total: 256 * MiB };

/** Stands for the end of a table cell until the line break before it is known. */
const CELL = "\ue000";
const joinCells = (text: string) => text.replaceAll(`\n${CELL}`, "\t").replaceAll(CELL, "\t");

/** The text runs of a Word or PowerPoint part, whose markup differs only in the prefix. */
function runs(xml: string, prefix: "w" | "a"): string {
  const token = new RegExp(
    `<${prefix}:t(?:\\s[^>]*)?>([^<]*)</${prefix}:t>|<${prefix}:(tab|br|cr)(?:\\s[^>]*)?/>|</${prefix}:(p|tc|tr)>`,
    "g",
  );
  let out = "";
  for (const [tag, text, space, close] of xml.matchAll(token)) {
    if (text !== undefined) out += decodeXml(text);
    // With attributes it is a tab stop in the paragraph's settings, not a tab.
    else if (space === "tab") out += tag.includes("=") ? "" : "\t";
    else out += close === "tc" ? CELL : "\n";
  }
  return joinCells(out);
}

const cellText = (xml: string) =>
  Array.from(xml.matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g), (match) => decodeXml(match[1]!)).join("");

function* spreadsheet(zip: ReturnType<typeof openZip>): Generator<string> {
  const strings = Array.from(zip.text("xl/sharedStrings.xml").matchAll(/<si>(.*?)<\/si>|<si\/>/gs), (match) =>
    cellText((match[1] ?? "").replace(/<rPh\b.*?<\/rPh>/gs, "")),
  );
  const targets = relations(zip.text("xl/_rels/workbook.xml.rels"));
  for (const [tag] of zip.text("xl/workbook.xml").matchAll(/<sheet\s[^>]*>/g)) {
    const target = targets.get(attribute(tag, "r:id")) ?? "";
    yield `\n\nSheet ${attribute(tag, "name")}\n`;
    let row: string[] = [];
    const sheet = zip.text(target.startsWith("/") ? target.slice(1) : `xl/${target}`);
    for (const [, attributes, content = ""] of sheet.matchAll(/<c\b([^>]*?)(?:\/>|>(.*?)<\/c>)|<\/row>/gs)) {
      if (attributes === undefined) {
        yield `${row.join("\t")}\n`;
        row = [];
        continue;
      }
      // Empty cells are left out of the file, so the column comes from the reference.
      let column = 0;
      for (const letter of /\sr="([A-Z]{1,3})\d+"/.exec(attributes)?.[1] ?? "")
        column = column * 26 + letter.charCodeAt(0) - 64;
      while (row.length < Math.min(column - 1, 200)) row.push("");
      const value = decodeXml(/<v(?:\s[^>]*)?>([^<]*)<\/v>/.exec(content)?.[1] ?? "");
      const type = attribute(attributes, "t");
      row.push(
        type === "s" ? (strings[Number(value)] ?? "") : type === "inlineStr" ? cellText(content) : value,
      );
    }
  }
}

const openDocument = (xml: string) =>
  joinCells(
    decodeXml(
      xml
        .replace(/<text:s\b[^>]*\/>/g, " ")
        .replace(/<text:tab\b[^>]*\/>/g, "\t")
        .replace(/<text:line-break\b[^>]*\/>|<\/text:(?:p|h)>|<\/table:table-row>/g, "\n")
        .replace(/<\/table:table-cell>/g, CELL)
        .replace(/<[^>]*>/g, ""),
    ),
  );

/** The text of a document, piece by piece, so a long one is only read as far as it is used. */
export async function* documentText(bytes: Buffer, format: DocumentFormat): AsyncGenerator<string> {
  if (format === "pdf") {
    const document = await openPdf(bytes);
    try {
      let number = 0;
      for await (const text of pdfText(document)) {
        number++;
        if (text.trim()) yield `\n\nPage ${number}\n${text}`;
      }
    } finally {
      await document.close();
    }
    return;
  }
  const zip = openZip(bytes, TEXT_LIMITS);
  if (format === "docx") yield runs(zip.text("word/document.xml"), "w");
  else if (format === "xlsx") yield* spreadsheet(zip);
  else if (format === "pptx") {
    const slides = zip.names
      .map((name) => Number(/^ppt\/slides\/slide(\d+)\.xml$/.exec(name)?.[1]))
      .filter((number) => number > 0)
      .sort((a, b) => a - b);
    for (const slide of slides)
      yield `\n\nSlide ${slide}\n${runs(zip.text(`ppt/slides/slide${slide}.xml`), "a")}`;
  } else yield openDocument(zip.text("content.xml"));
}
