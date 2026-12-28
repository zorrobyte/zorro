/** Reads PDF and Office files: their text for search and the model, and previews for the owner's page. */
import type { Canvas, SKRSContext2D } from "@napi-rs/canvas";
import type { Cell } from "exceljs";
import {
  decodeXml,
  type OpenPdf,
  openPdf,
  openZip,
  pdfText,
  relations,
  type ZipLimits,
} from "../../src/documents.ts";
import type { FileType } from "./formats.ts";
import { dimensions } from "./images.ts";
import { escapeHtml } from "./markdown.ts";

export type Facts = { text?: string; pages?: number; width?: number; height?: number };

const MAX_TEXT = 300_000;
const MAX_TEXT_PAGES = 500;
const MAX_ROWS = 500;
const MAX_COLUMNS = 50;
const UNPACKED = 200 * 1024 * 1024;
const ZIP_LIMITS: ZipLimits = { files: 10_000, entry: UNPACKED, total: UNPACKED };

async function pdfFacts(bytes: Buffer): Promise<Facts> {
  const document = await openPdf(bytes);
  try {
    let text = "";
    let read = 0;
    for await (const page of pdfText(document)) {
      text += `${page}\n\n`;
      if (++read >= MAX_TEXT_PAGES || text.length >= MAX_TEXT) break;
    }
    return { pages: document.pdf.numPages, text: text.trim().slice(0, MAX_TEXT) };
  } finally {
    await document.close();
  }
}

type CanvasMaker = {
  create(width: number, height: number): { canvas: Canvas; context: SKRSContext2D };
};

/**
 * Draws PDF pages as pictures, because phones do not show a PDF inside a page. The last document stays open, since
 * its pages are asked for one after another.
 */
export function pdfPages() {
  let current: { key: string; document: OpenPdf } | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(task: () => Promise<T>): Promise<T> => {
    const result = queue.then(task);
    queue = result.catch(() => {});
    return result;
  };
  const forget = async () => {
    const old = current;
    current = undefined;
    await old?.document.close();
  };
  return {
    /** The page as a PNG, or undefined when the document has no such page. */
    draw: (key: string, read: () => Promise<Buffer>, number: number) =>
      inTurn(async () => {
        if (current?.key !== key) {
          await forget();
          current = { key, document: await openPdf(await read()) };
        }
        const { pdf } = current.document;
        if (!Number.isInteger(number) || number < 1 || number > pdf.numPages) return undefined;
        const page = await pdf.getPage(number);
        const natural = page.getViewport({ scale: 1 });
        // Sharp on a phone, and bounded for posters: pages can declare any size.
        const viewport = page.getViewport({
          scale: Math.min(1400 / natural.width, 3000 / natural.height),
        });
        // pdf.js's own canvas maker: a canvas from another copy of the package would refuse its paths.
        const { canvas, context } = (pdf.canvasFactory as unknown as CanvasMaker).create(
          Math.max(1, Math.ceil(viewport.width)),
          Math.max(1, Math.ceil(viewport.height)),
        );
        const target = { canvas, canvasContext: context, viewport };
        await page.render(target as unknown as Parameters<typeof page.render>[0]).promise;
        page.cleanup();
        return canvas.encode("png");
      }),
    close: () => inTurn(forget),
  };
}

/** Every outermost <tag>…</tag>, in order. Searches forward only, so damaged XML cannot make it slow. */
function elements(xml: string, tag: string): { at: number; xml: string }[] {
  const found: { at: number; xml: string }[] = [];
  const close = `</${tag}>`;
  let from = 0;
  while (true) {
    const at = xml.indexOf(`<${tag}`, from);
    if (at < 0) return found;
    from = at + tag.length + 1;
    if (!/[\s>/]/.test(xml[from] ?? "")) continue;
    const opened = xml.indexOf(">", from);
    if (opened < 0) return found;
    if (xml[opened - 1] === "/") {
      from = opened + 1;
      continue;
    }
    const end = xml.indexOf(close, opened);
    if (end < 0) return found;
    found.push({ at, xml: xml.slice(at, end) });
    from = end + close.length;
  }
}

type SlidePart =
  | { kind: "title" | "text"; at: number; lines: string[] }
  | { kind: "table"; at: number; rows: string[][] }
  | { kind: "image"; at: number; source: string };

const drawnText = (xml: string) =>
  elements(xml, "a:p").map((paragraph) =>
    decodeXml(
      elements(paragraph.xml, "a:t")
        .map((run) => run.xml.slice(run.xml.indexOf(">") + 1))
        .join(""),
    ),
  );

/** The slides in the order they are shown. */
function readSlides(bytes: Buffer): SlidePart[][] {
  const parts = openZip(bytes, ZIP_LIMITS).unpack((name) =>
    /^ppt\/(presentation\.xml$|_rels\/|slides\/|media\/)/.test(name),
  );
  const read = (name: string) => parts.get(name)?.toString("utf8") ?? "";
  const targets = relations(read("ppt/_rels/presentation.xml.rels"));
  const order = [...read("ppt/presentation.xml").matchAll(/<p:sldId\s[^>]*\br:id="([^"]+)"/g)];
  return order.map(([, id = ""]) => {
    const name = (targets.get(id) ?? "").replace(/^\/?(?:ppt\/)?/, "");
    const xml = read(`ppt/${name}`);
    const media = relations(read(`ppt/${name.replace(/^slides\//, "slides/_rels/")}.rels`));
    const slide: SlidePart[] = [];
    for (const shape of elements(xml, "p:sp")) {
      const lines = drawnText(shape.xml).filter((line) => line.trim());
      const title = /<p:ph\s[^>]*type="(?:ctrTitle|title)"/.test(shape.xml);
      if (lines.length) slide.push({ kind: title ? "title" : "text", at: shape.at, lines });
    }
    for (const frame of elements(xml, "p:graphicFrame")) {
      const rows = elements(frame.xml, "a:tr").map((row) =>
        elements(row.xml, "a:tc").map((cell) => drawnText(cell.xml).join(" ")),
      );
      if (rows.length) slide.push({ kind: "table", at: frame.at, rows });
    }
    for (const picture of elements(xml, "p:pic")) {
      const target = media.get(/<a:blip\s[^>]*r:embed="([^"]+)"/.exec(picture.xml)?.[1] ?? "") ?? "";
      const file = target.replace(/^(?:\.\.\/|\/ppt\/)/, "");
      const kind = /\.(png|jpe?g|gif|webp)$/i.exec(file)?.[1]?.toLowerCase().replace("jpg", "jpeg");
      const data = parts.get(`ppt/${file}`);
      if (kind && data)
        slide.push({
          kind: "image",
          at: picture.at,
          source: `data:image/${kind};base64,${data.toString("base64")}`,
        });
    }
    return slide.sort((a, b) => a.at - b.at);
  });
}

type Sheet = { name: string; rows: string[][]; cut: boolean };

function shown(cell: Cell): string {
  const formula = cell.formula;
  const value = formula ? cell.result : cell.value;
  // A workbook made here has no results until a spreadsheet program has opened it.
  if (formula && (value === undefined || value === null)) return `=${formula}`;
  if (value === null || value === undefined) return "";
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return "";
    return value
      .toISOString()
      .replace("T00:00:00.000Z", "")
      .replace("T", " ")
      .replace(/:\d\d\.\d{3}Z$/, "");
  }
  if (typeof value === "number") {
    const format = cell.numFmt ?? "";
    if (format.includes("%")) return `${Number((value * 100).toPrecision(12))}%`;
    const currency = /^"?([$€£])"?#/.exec(format)?.[1];
    if (currency) return value.toLocaleString("en-US", { style: "currency", currency: CODES[currency]! });
    return format.startsWith("#,##0") ? value.toLocaleString("en-US") : String(value);
  }
  if (typeof value === "object") {
    if ("richText" in value) return value.richText.map((run) => run.text).join("");
    if ("error" in value) return String(value.error);
    if ("text" in value) return String(value.text);
    return "";
  }
  return String(value);
}
const CODES: Record<string, string> = { $: "USD", "€": "EUR", "£": "GBP" };

/** Refuses an archive that is damaged or would unpack without end; the Office packages have no limit of their own. */
const checkArchive = (bytes: Buffer) => void openZip(bytes, ZIP_LIMITS).unpack();

async function readSheets(bytes: Buffer): Promise<Sheet[]> {
  checkArchive(bytes);
  const { default: ExcelJS } = await import("exceljs");
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(bytes as unknown as Parameters<typeof book.xlsx.load>[0]);
  return book.worksheets
    .filter((sheet) => sheet.state === "visible")
    .map((sheet) => {
      const columns = Math.min(sheet.columnCount, MAX_COLUMNS);
      const count = Math.min(sheet.rowCount, MAX_ROWS);
      const rows = Array.from({ length: count }, (_, r) => {
        const row = sheet.getRow(r + 1);
        return Array.from({ length: columns }, (_, c) => shown(row.getCell(c + 1)));
      });
      return { name: sheet.name, rows, cut: sheet.rowCount > count || sheet.columnCount > columns };
    });
}

async function readWord(bytes: Buffer) {
  checkArchive(bytes);
  return { mammoth: (await import("mammoth")).default, input: { buffer: bytes } };
}

/** What search, the model and the page need to know about a file. Throws when the file cannot be read. */
export async function inspectFile(type: FileType, ext: string, bytes: Buffer): Promise<Facts> {
  const limited = (text: string) => ({ text: text.trim().slice(0, MAX_TEXT) });
  switch (type) {
    case "pdf":
      return pdfFacts(bytes);
    case "docx": {
      const { mammoth, input } = await readWord(bytes);
      return limited((await mammoth.extractRawText(input)).value.replace(/\n{3,}/g, "\n\n"));
    }
    case "xlsx":
      return limited(
        (await readSheets(bytes))
          .map(({ name, rows }) => `${name}\n${rows.map((row) => row.join("\t").trimEnd()).join("\n")}`)
          .join("\n\n"),
      );
    case "pptx": {
      const slides = readSlides(bytes);
      const text = slides.map((slide, i) => {
        const lines = slide.flatMap((part) =>
          part.kind === "image"
            ? []
            : part.kind === "table"
              ? part.rows.map((row) => row.join("\t"))
              : part.lines,
        );
        return `Slide ${i + 1}\n${lines.join("\n")}`;
      });
      return { ...limited(text.join("\n\n")), pages: slides.length };
    }
    case "image":
      return dimensions(bytes, ext) ?? {};
    default:
      return {};
  }
}

const htmlTable = (rows: string[][]) =>
  `<div class="table"><table>${rows
    .map((row) => `<tr>${row.map((cell) => `<td>${escapeHtml(cell)}</td>`).join("")}</tr>`)
    .join("")}</table></div>`;

/** An Office file as HTML for a sandboxed page: its content, not its exact layout. */
export async function previewOffice(type: "docx" | "xlsx" | "pptx", bytes: Buffer): Promise<string> {
  if (type === "docx") {
    const { mammoth, input } = await readWord(bytes);
    return (await mammoth.convertToHtml(input)).value;
  }
  if (type === "xlsx")
    return (await readSheets(bytes))
      .map(
        ({ name, rows, cut }) =>
          `<h2>${escapeHtml(name)}</h2>${htmlTable(rows)}${
            cut ? "<p>Only the first part is shown. Download the file for the rest.</p>" : ""
          }`,
      )
      .join("\n");
  return readSlides(bytes)
    .map((slide, i) => {
      const parts = slide.map((part) => {
        if (part.kind === "table") return htmlTable(part.rows);
        if (part.kind === "image") return `<p><img src="${part.source}" alt=""></p>`;
        const lines = part.lines.map(escapeHtml);
        return part.kind === "title"
          ? `<h2>${lines.join("<br>")}</h2>`
          : lines.map((line) => `<p>${line}</p>`).join("");
      });
      return `<section class="slide"><small>${i + 1}</small>${parts.join("")}</section>`;
    })
    .join("\n");
}
