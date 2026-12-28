/**
 * Makes real PDF, Word, Excel, PowerPoint and PNG files from the text the model or the owner wrote.
 * The format packages load on first use, so a library of plain text never pays for them.
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  Paragraph as DocxParagraph,
  Table as DocxTable,
  IParagraphOptions,
  IRunOptions,
  ParagraphChild,
} from "docx";
import type { GeneratedType } from "./formats.ts";
import { drawSvg, type Picture, Problem } from "./images.ts";
import { type Block, parseMarkdown, pictureIds, plain, spans } from "./markdown.ts";

export type Request = {
  type: GeneratedType;
  title: string;
  /** Markdown, or SVG for an image. */
  source: string;
  /** Loads a picture from the library; throws a Problem when there is none. */
  picture: (id: string) => Promise<Picture>;
  paper: "letter" | "a4";
  /** A TrueType or OpenType font for PDFs, for scripts the bundled one lacks. */
  font?: string;
};
export type Made = { bytes: Buffer; notes: string[]; pages?: number; width?: number; height?: number };
type Job = Omit<Request, "source" | "picture"> & { blocks: Block[]; pictures: Map<string, Picture> };
type Table = Extract<Block, { kind: "table" }>;

const INK = "1D1B19";
const DIM = "6F6963";
const SOFT = "EBE6DF";
const LINE = "DDD6CD";
const PAPER = "FBFAF8";
const ACCENT = "B3361F";
const MAX_PICTURES = 40;

const longest = (rows: string[][]) => rows.reduce((most, cells) => Math.max(most, cells.length), 0);
const filled = (cells: string[], columns: number) =>
  Array.from({ length: columns }, (_, column) => cells[column] ?? "");

/** Documents open with their title; one is added when the text does not start with its own. */
const withTitle = ({ title, blocks }: Job): Block[] =>
  blocks[0]?.kind === "heading" && blocks[0].level === 1
    ? blocks
    : [{ kind: "heading", level: 1, text: title.replace(/[*`]/g, "") }, ...blocks];

async function makePdf(job: Job): Promise<Made> {
  const { default: PDFDocument } = await import("pdfkit");
  const bundled = join(dirname(fileURLToPath(import.meta.resolve("dejavu-fonts-ttf/package.json"))), "ttf");
  const margin = 56;
  const doc = new PDFDocument({
    size: job.paper === "a4" ? "A4" : "LETTER",
    margin,
    bufferPages: true,
    info: { Title: job.title, Creator: "Zorro", Producer: "Zorro" },
  });
  const chunks: Buffer[] = [];
  const finished = new Promise<void>((resolve, reject) => {
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve());
    doc.on("error", reject);
  });
  const faces = {
    regular: "DejaVuSans",
    bold: "DejaVuSans-Bold",
    italic: "DejaVuSans-Oblique",
    mono: "DejaVuSansMono",
  };
  for (const [name, file] of Object.entries(faces))
    doc.registerFont(name, job.font ?? join(bundled, `${file}.ttf`));
  const style = (face: keyof typeof faces, size: number, color = INK) =>
    doc.font(face).fontSize(size).fillColor(`#${color}`);

  const fullWidth = doc.page.width - 2 * margin;
  const bottom = () => doc.page.height - margin;
  const room = (height: number) => {
    if (doc.y + height > bottom()) doc.addPage();
  };
  const used = new Set<string>();

  /** One line of Markdown, with its bold, italic, code and links. */
  const write = (text: string, x: number, width: number, size: number, color = INK, heading = false) => {
    const runs = spans(text);
    room(size * 1.4);
    runs.forEach((run, i) => {
      for (const character of run.text) used.add(character);
      const face = run.code ? "mono" : heading || run.bold ? "bold" : run.italic ? "italic" : "regular";
      style(face, size, run.link ? ACCENT : color);
      // pdfkit carries options over between runs, so a run without a link has to say so.
      const options: object = {
        width,
        lineGap: size * 0.25,
        continued: i < runs.length - 1,
        link: run.link ?? null,
        underline: run.link !== undefined,
      };
      if (i === 0) doc.text(run.text, x, doc.y, options);
      else doc.text(run.text, options);
    });
  };

  const table = ({ head, rows }: Table, x: number, width: number) => {
    const all = [head, ...rows].map((cells) => cells.map(plain));
    const columns = longest(all);
    if (width / columns < 30)
      throw new Problem(
        `A table with ${columns} columns does not fit on a page. Make it a spreadsheet instead.`,
      );
    const weights = Array.from({ length: columns }, (_, column) =>
      all.slice(0, 200).reduce((most, cells) => Math.max(most, Math.min(40, cells[column]?.length ?? 0)), 6),
    );
    const total = weights.reduce((sum, weight) => sum + weight, 0);
    // Every column keeps a readable minimum; the rest is shared by how much text each holds.
    const widths = weights.map((weight) => 24 + ((width - 24 * columns) * weight) / total);
    const size = columns > 6 ? 8 : 9.5;
    const draw = (cells: string[], header: boolean) => {
      style(header ? "bold" : "regular", size);
      const height =
        8 +
        cells.reduce(
          (most, cell, i) => Math.max(most, doc.heightOfString(cell || " ", { width: widths[i]! - 10 })),
          0,
        );
      if (height > bottom() - margin - 60) {
        // Taller than a page: written out in full below each other rather than cut off.
        for (const cell of cells) if (cell) doc.text(cell, x, doc.y, { width });
        return;
      }
      if (doc.y + height > bottom()) {
        doc.addPage();
        if (!header) draw(filled(all[0]!, columns), true);
      }
      const y = doc.y;
      let left = x;
      cells.forEach((cell, i) => {
        for (const character of cell) used.add(character);
        const cellWidth = widths[i]!;
        if (header) doc.rect(left, y, cellWidth, height).fill(`#${SOFT}`);
        doc.rect(left, y, cellWidth, height).lineWidth(0.5).stroke(`#${LINE}`);
        style(header ? "bold" : "regular", size).text(cell, left + 5, y + 4, { width: cellWidth - 10 });
        left += cellWidth;
      });
      doc.y = y + height;
    };
    all.forEach((cells, i) => {
      draw(filled(cells, columns), i === 0);
    });
  };

  const body = (blocks: Block[], x: number, width: number, color: string) => {
    for (const block of blocks) {
      switch (block.kind) {
        case "heading": {
          const size = [22, 17, 14, 12, 11, 11][block.level - 1]!;
          // A heading stays with at least the first lines after it.
          room(size * 4);
          if (doc.y > margin) doc.y += size * 0.5;
          write(block.text, x, width, size, color, true);
          doc.y += 5;
          break;
        }
        case "paragraph":
          for (const line of block.lines) write(line, x, width, 10.5, color);
          doc.y += 7;
          break;
        case "list":
          block.items.forEach(({ level, text }, i) => {
            const left = x + level * 16;
            const gutter = 22;
            room(16);
            const y = doc.y;
            const task = /^[☐☑] /.exec(text)?.[0];
            const marker = task?.trim() ?? (block.ordered ? `${block.start + i}.` : "•");
            style("regular", 10.5, color).text(marker, left, y, { lineBreak: false });
            doc.y = y;
            write(
              task ? text.slice(task.length) : text,
              left + gutter,
              width - level * 16 - gutter,
              10.5,
              color,
            );
            doc.y = Math.max(doc.y, y + 15) + 1;
          });
          doc.y += 7;
          break;
        case "code": {
          const text = block.text.replaceAll("\t", "    ") || " ";
          for (const character of text) used.add(character);
          style("mono", 8.5);
          const height = doc.heightOfString(text, { width: width - 20, lineGap: 2 }) + 16;
          if (height < bottom() - margin) {
            room(height);
            const y = doc.y;
            doc.roundedRect(x, y, width, height, 4).fill(`#${SOFT}`);
            style("mono", 8.5).text(text, x + 10, y + 8, { width: width - 20, lineGap: 2 });
            doc.y = y + height;
          } else doc.text(text, x, doc.y, { width, lineGap: 2 });
          doc.y += 10;
          break;
        }
        case "quote":
          body(block.blocks, x + 18, width - 18, DIM);
          break;
        case "table":
          table(block, x, width);
          doc.y += 12;
          break;
        case "image": {
          const picture = job.pictures.get(block.id)!;
          const scale = Math.min(width / picture.width, 420 / picture.height, 1);
          const height = picture.height * scale;
          room(height + 24);
          const y = doc.y;
          doc.image(picture.data, x, y, { width: picture.width * scale, height });
          doc.y = y + height + 6;
          if (block.alt) write(block.alt, x, width, 9, DIM);
          doc.y += 8;
          break;
        }
        case "rule":
          room(20);
          doc
            .moveTo(x, doc.y + 6)
            .lineTo(x + width, doc.y + 6)
            .lineWidth(0.5)
            .stroke(`#${LINE}`);
          doc.y += 18;
          break;
      }
    }
  };
  body(withTitle(job), margin, fullWidth, INK);

  // pdfkit has no public way to ask what a font covers. Without this the note is skipped, nothing else.
  style("regular", 10);
  const font = (doc as unknown as { _font?: { font?: { hasGlyphForCodePoint?(point: number): boolean } } })
    ._font?.font;
  const missing = [...used].filter(
    (character) => character.trim() && font?.hasGlyphForCodePoint?.(character.codePointAt(0)!) === false,
  );

  const { count } = doc.bufferedPageRange();
  if (count > 1)
    for (let page = 0; page < count; page++) {
      doc.switchToPage(page);
      // Text inside the margin would otherwise start another page.
      doc.page.margins.bottom = 0;
      style("regular", 8, DIM).text(`${page + 1} / ${count}`, margin, doc.page.height - 36, {
        width: fullWidth,
        align: "center",
        lineBreak: false,
      });
    }
  doc.end();
  await finished;
  return {
    bytes: Buffer.concat(chunks),
    pages: count,
    notes: missing.length
      ? [
          `The PDF font has no shapes for ${missing.slice(0, 12).join(" ")}, which appear as boxes. A Word document shows them, or set pdfFont for this plugin.`,
        ]
      : [],
  };
}

async function makeDocx(job: Job): Promise<Made> {
  const docx = await import("docx");
  const { ExternalHyperlink, Paragraph, TextRun } = docx;
  const headings = [
    docx.HeadingLevel.HEADING_1,
    docx.HeadingLevel.HEADING_2,
    docx.HeadingLevel.HEADING_3,
    docx.HeadingLevel.HEADING_4,
    docx.HeadingLevel.HEADING_5,
    docx.HeadingLevel.HEADING_6,
  ];
  const grey = { type: docx.ShadingType.CLEAR, fill: SOFT, color: "auto" };
  const runs = (text: string, extra: IRunOptions = {}): ParagraphChild[] =>
    spans(text).map((span) => {
      const options: IRunOptions = {
        ...extra,
        text: span.text,
        ...(span.bold ? { bold: true } : {}),
        ...(span.italic ? { italics: true } : {}),
        ...(span.code ? { font: "Courier New" } : {}),
      };
      return span.link
        ? new ExternalHyperlink({
            link: span.link,
            children: [new TextRun({ ...options, color: ACCENT, underline: {} })],
          })
        : new TextRun(options);
    });
  // Each ordered list needs its own numbering, or it would continue the one before.
  const starts: number[] = [];

  const body = (blocks: Block[], quoted: number): (DocxParagraph | DocxTable)[] =>
    blocks.flatMap((block): (DocxParagraph | DocxTable)[] => {
      const indent = { left: quoted * 400 };
      const color: IRunOptions = quoted ? { color: DIM } : {};
      const paragraph = (options: IParagraphOptions) => new Paragraph({ indent, ...options });
      switch (block.kind) {
        case "heading":
          return [paragraph({ heading: headings[block.level - 1]!, children: runs(block.text) })];
        case "paragraph":
          return [
            paragraph({
              children: block.lines.flatMap((line, i) => [
                ...(i ? [new TextRun({ break: 1 })] : []),
                ...runs(line, color),
              ]),
            }),
          ];
        case "list": {
          const reference = `list-${starts.length}`;
          if (block.ordered) starts.push(block.start);
          return block.items.map(
            ({ level, text }) =>
              new Paragraph({
                ...(block.ordered ? { numbering: { reference, level } } : { bullet: { level } }),
                spacing: { after: 60 },
                children: runs(text, color),
              }),
          );
        }
        case "code":
          return [
            paragraph({
              shading: grey,
              children: block.text
                .split("\n")
                .map((text, i) => new TextRun({ text, break: i ? 1 : 0, font: "Courier New", size: 18 })),
            }),
          ];
        case "quote":
          return body(block.blocks, quoted + 1);
        case "table": {
          const all = [block.head, ...block.rows];
          const columns = longest(all);
          if (columns > 63)
            throw new Problem("Word allows at most 63 columns. Make it a spreadsheet instead.");
          return [
            new docx.Table({
              width: { size: 100, type: docx.WidthType.PERCENTAGE },
              columnWidths: Array.from({ length: columns }, () => Math.floor(9360 / columns)),
              rows: all.map(
                (cells, i) =>
                  new docx.TableRow({
                    tableHeader: i === 0,
                    cantSplit: false,
                    children: filled(cells, columns).map(
                      (cell) =>
                        new docx.TableCell({
                          margins: { top: 60, bottom: 60, left: 100, right: 100 },
                          ...(i === 0 ? { shading: grey } : {}),
                          children: [
                            new Paragraph({
                              spacing: { after: 0 },
                              children: runs(cell, i === 0 ? { bold: true } : {}),
                            }),
                          ],
                        }),
                    ),
                  }),
              ),
            }),
            // Word needs a paragraph between two tables, and after the last one.
            new Paragraph({ spacing: { after: 60 } }),
          ];
        }
        case "image": {
          const picture = job.pictures.get(block.id)!;
          const scale = Math.min(600 / picture.width, 560 / picture.height, 1);
          return [
            paragraph({
              children: [
                new docx.ImageRun({
                  type: picture.format,
                  data: picture.data,
                  transformation: {
                    width: Math.max(1, Math.round(picture.width * scale)),
                    height: Math.max(1, Math.round(picture.height * scale)),
                  },
                  altText: { name: block.alt || "Picture", title: block.alt, description: block.alt },
                }),
              ],
            }),
            ...(block.alt ? [paragraph({ children: runs(block.alt, { color: DIM, size: 18 }) })] : []),
          ];
        }
        case "rule":
          return [
            paragraph({
              border: { bottom: { style: docx.BorderStyle.SINGLE, size: 6, space: 1, color: LINE } },
            }),
          ];
        default:
          return block satisfies never;
      }
    });

  const children = body(withTitle(job), 0);
  const heading = (size: number) => ({
    run: { size, bold: true, color: INK, font: "Calibri" },
    paragraph: { spacing: { before: 240, after: 100 }, keepNext: true },
  });
  const page = job.paper === "a4" ? { width: 11906, height: 16838 } : { width: 12240, height: 15840 };
  const document = new docx.Document({
    title: job.title,
    creator: "Zorro",
    lastModifiedBy: "Zorro",
    styles: {
      default: {
        document: { run: { font: "Calibri", size: 22, color: INK }, paragraph: { spacing: { after: 140 } } },
        heading1: heading(40),
        heading2: heading(30),
        heading3: heading(26),
        heading4: heading(23),
        heading5: heading(22),
        heading6: heading(22),
      },
    },
    numbering: {
      config: starts.map((start, i) => ({
        reference: `list-${i}`,
        levels: Array.from({ length: 6 }, (_, level) => ({
          level,
          format: docx.LevelFormat.DECIMAL,
          text: `%${level + 1}.`,
          alignment: docx.AlignmentType.START,
          start: level === 0 ? start : 1,
          style: { paragraph: { indent: { left: 720 * (level + 1), hanging: 360 } } },
        })),
      })),
    },
    sections: [{ properties: { page: { size: page } }, children }],
  });
  return { bytes: Buffer.from(await docx.Packer.toBuffer(document)), notes: [] };
}

/** Functions that fetch or start something when the workbook opens. Text from the web must not smuggle one in. */
const UNSAFE_FORMULA =
  /\b(?:WEBSERVICE|FILTERXML|HYPERLINK|IMAGE|IMPORT\w*|RTD|DDE|CALL|EXEC|REGISTER(?:\.ID)?)\s*\(|[[\]|]/i;
const CURRENCY: Record<string, string> = { $: '"$"', "€": '"€"', "£": '"£"' };

/** What a spreadsheet cell holds: a formula, a number, a date or text. */
export function cellValue(raw: string): {
  value: string | number | Date | { formula: string };
  format?: string;
} {
  const text = raw.replace(/^`(.*)`$/s, "$1").trim();
  if (/^=./s.test(text) && !UNSAFE_FORMULA.test(text)) return { value: { formula: text.slice(1) } };
  const number = /^(-?)([$€£]?)(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?(%?)$/.exec(text);
  if (number) {
    const [, sign, currency, whole, fraction = "", percent] = number;
    const digits = whole!.replaceAll(",", "");
    // Codes such as 007 and long identifiers would lose digits as numbers.
    if (!/^0\d/.test(digits) && digits.length + fraction.length <= 15) {
      const amount = Number(`${sign}${digits}${fraction}`);
      const places = fraction ? `.${"0".repeat(fraction.length - 1)}` : "";
      if (percent && !currency) return { value: amount / 100, format: `0${places}%` };
      if (!percent) {
        if (currency) return { value: amount, format: `${CURRENCY[currency]}#,##0${places}` };
        return whole!.includes(",") ? { value: amount, format: `#,##0${places}` } : { value: amount };
      }
    }
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    const date = new Date(`${text}T00:00:00Z`);
    // Excel's calendar starts in 1900, and an impossible day would roll over into the next month.
    if (date.getUTCFullYear() >= 1901 && date.toISOString().startsWith(text))
      return { value: date, format: "yyyy-mm-dd" };
  }
  return { value: plain(text) };
}

function sheetName(wanted: string, taken: Set<string>): string {
  const base =
    wanted
      .replace(/[[\]:*?/\\]/g, " ")
      .replace(/\s+/g, " ")
      .replace(/^[' ]+|[' ]+$/g, "")
      .slice(0, 31)
      .trim() || "Sheet";
  // Excel keeps "History" for itself.
  let name = base.toLowerCase() === "history" ? "History 1" : base;
  for (let i = 2; taken.has(name.toLowerCase()); i++) name = `${base.slice(0, 31 - ` ${i}`.length)} ${i}`;
  taken.add(name.toLowerCase());
  return name;
}

async function makeXlsx(job: Job): Promise<Made> {
  const sheets: { name: string; table: Table }[] = [];
  const taken = new Set<string>();
  let heading = job.title;
  for (const block of job.blocks) {
    if (block.kind === "heading") heading = plain(block.text);
    if (block.kind === "table") sheets.push({ name: sheetName(heading, taken), table: block });
  }
  if (!sheets.length)
    throw new Problem(
      "A spreadsheet is made from Markdown tables, one sheet for each. Add at least one table, with a heading above it to name the sheet.",
    );

  const { default: ExcelJS } = await import("exceljs");
  const book = new ExcelJS.Workbook();
  book.creator = "Zorro";
  book.lastModifiedBy = "Zorro";
  book.title = job.title;
  // Formulas are stored without results, so the program that opens the file has to work them out.
  book.calcProperties = { fullCalcOnLoad: true };
  for (const { name, table } of sheets) {
    const sheet = book.addWorksheet(name, { views: [{ state: "frozen", ySplit: 1 }] });
    const widths: number[] = [];
    [table.head, ...table.rows].forEach((cells, r) => {
      cells.forEach((raw, c) => {
        if (raw.length > 32_000) throw new Problem("A spreadsheet cell can hold at most 32,000 characters.");
        widths[c] = Math.max(widths[c] ?? 8, Math.min(60, raw.length + 2));
        if (!raw) return;
        const cell = sheet.getCell(r + 1, c + 1);
        if (r === 0) {
          cell.value = plain(raw);
          cell.font = { bold: true, color: { argb: `FF${INK}` } };
          cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: `FF${SOFT}` } };
          return;
        }
        const { value, format } = cellValue(raw);
        cell.value = value as typeof cell.value;
        if (format) cell.numFmt = format;
        if (raw.length > 60) cell.alignment = { wrapText: true, vertical: "top" };
      });
    });
    widths.forEach((width, c) => {
      sheet.getColumn(c + 1).width = width;
    });
  }
  const written = (await book.xlsx.writeBuffer()) as unknown as Uint8Array;
  const others = job.blocks.some((block) => block.kind !== "table" && block.kind !== "heading");
  return {
    bytes: Buffer.from(written),
    notes: others ? ["Only the tables went into the spreadsheet; other text was left out."] : [],
  };
}

type Line = {
  text: string;
  level: number;
  bullet?: "dot" | "number";
  start?: number;
  bold?: boolean;
  code?: boolean;
  dim?: boolean;
};
type Slide = { title: string; opening: boolean; blocks: Block[] };

const slideLines = (blocks: Block[], dim = false): Line[] =>
  blocks.flatMap((block): Line[] => {
    switch (block.kind) {
      case "heading":
        return [{ text: plain(block.text), level: 0, bold: true, dim }];
      case "paragraph":
        return block.lines.map((line) => ({ text: plain(line), level: 0, dim }));
      case "list":
        return block.items.map(({ level, text }) => ({
          text: plain(text),
          level,
          dim,
          bullet: block.ordered ? "number" : "dot",
          start: block.start,
        }));
      case "code":
        return block.text.split("\n").map((text) => ({ text: text || " ", level: 0, code: true }));
      case "quote":
        return slideLines(block.blocks, true);
      default:
        return [];
    }
  });

async function makePptx(job: Job): Promise<Made> {
  const slides: Slide[] = [];
  for (const block of job.blocks) {
    if (block.kind === "heading" && block.level <= 2)
      slides.push({
        title: plain(block.text),
        opening: block.level === 1 && slides.length === 0,
        blocks: [],
      });
    else if (block.kind === "rule") slides.push({ title: "", opening: false, blocks: [] });
    else {
      if (!slides.length) slides.push({ title: "", opening: false, blocks: [] });
      slides.at(-1)!.blocks.push(block);
    }
  }
  const deckSlides = slides.filter((slide) => slide.title || slide.blocks.length);
  const first = deckSlides[0];
  if (!first?.opening) deckSlides.unshift({ title: job.title, opening: true, blocks: [] });
  else if (first.blocks.length > 2 || first.blocks.some((block) => block.kind !== "paragraph")) {
    // Too much for a title slide: it gets one of its own, right after.
    deckSlides.splice(1, 0, { title: first.title, opening: false, blocks: first.blocks });
    first.blocks = [];
  }
  if (deckSlides.length > 200) throw new Problem("Keep a deck under 200 slides.");

  const { default: PptxGenJS } = await import("pptxgenjs");
  const deck = new PptxGenJS();
  deck.layout = "LAYOUT_WIDE";
  deck.title = job.title;
  deck.subject = job.title;
  deck.author = "Zorro";
  deck.company = "Zorro";
  const left = 0.6;
  const top = 1.55;
  const width = 12.1;
  const height = 5.4;

  const page = (title: string) => {
    const slide = deck.addSlide();
    slide.background = { color: PAPER };
    if (title)
      slide.addText(title, {
        x: left,
        y: 0.4,
        w: width,
        h: 0.9,
        fontFace: "Georgia",
        fontSize: 30,
        color: INK,
        valign: "middle",
        margin: 0,
        fit: "shrink",
      });
    return slide;
  };
  type Page = ReturnType<typeof page>;

  const put = (slide: Page, lines: Line[], size: number, w: number) =>
    slide.addText(
      lines.map((line) => ({
        text: line.text,
        options: {
          breakLine: true,
          fontFace: line.code ? "Courier New" : "Calibri",
          fontSize: line.code ? size - 4 : size,
          color: line.dim ? DIM : INK,
          bold: line.bold ?? false,
          paraSpaceAfter: line.code ? 0 : 6,
          ...(line.bullet ? { indentLevel: line.level } : {}),
          ...(line.bullet === "dot" ? { bullet: true } : {}),
          ...(line.bullet === "number"
            ? { bullet: { type: "number" as const, numberStartAt: line.start ?? 1 } }
            : {}),
        },
      })),
      { x: left, y: top, w, h: height, valign: "top", margin: 0, fit: "shrink" },
    );

  /** Roughly how much height the lines take, in inches. */
  const tall = (lines: Line[], size: number, w: number) =>
    lines.reduce((sum, line) => {
      const perRow = Math.max(8, ((w - line.level * 0.4 - (line.bullet ? 0.4 : 0)) * 72) / (size * 0.5));
      return sum + (Math.ceil(line.text.length / perRow) || 1) * ((size * 1.2) / 72) + 6 / 72;
    }, 0);

  for (const { title, opening, blocks } of deckSlides) {
    if (opening) {
      const slide = deck.addSlide();
      slide.background = { color: PAPER };
      slide.addShape("rect", { x: left, y: 2.5, w: 1.2, h: 0.08, fill: { color: ACCENT } });
      slide.addText(title, {
        x: left,
        y: 2.7,
        w: width,
        h: 1.6,
        fontFace: "Georgia",
        fontSize: 44,
        color: INK,
        valign: "top",
        margin: 0,
        fit: "shrink",
      });
      const subtitle = slideLines(blocks)
        .map((line) => line.text)
        .join("\n");
      if (subtitle)
        slide.addText(subtitle, {
          x: left,
          y: 4.4,
          w: width,
          h: 1.6,
          fontFace: "Calibri",
          fontSize: 22,
          color: DIM,
          valign: "top",
          margin: 0,
          fit: "shrink",
        });
      continue;
    }

    const lines = slideLines(blocks);
    const images = blocks.filter((block) => block.kind === "image");
    const tables = blocks.filter((block) => block.kind === "table");
    // One picture sits beside the text. Further pictures and all tables get slides of their own.
    const beside = images.length > 0;
    const textWidth = beside && lines.length ? 5.8 : width;
    const place = (slide: Page, image: Extract<Block, { kind: "image" }>, x: number, w: number) => {
      const picture = job.pictures.get(image.id)!;
      const scale = Math.min(w / picture.width, height / picture.height);
      const size = { w: picture.width * scale, h: picture.height * scale };
      slide.addImage({
        data: `image/${picture.format === "jpg" ? "jpeg" : "png"};base64,${picture.data.toString("base64")}`,
        x: x + (w - size.w) / 2,
        y: top + (height - size.h) / 2,
        ...size,
        altText: image.alt || title || job.title,
      });
    };

    let made = 0;
    const next = () => page(made++ && title ? `${title} (continued)` : title);
    const size = [22, 20, 18, 16].find((points) => tall(lines, points, textWidth) <= height) ?? 16;
    let rest = lines;
    while (rest.length) {
      let fit = 1;
      while (fit < rest.length && tall(rest.slice(0, fit + 1), size, textWidth) <= height) fit++;
      const slide = next();
      put(slide, rest.slice(0, fit), size, textWidth);
      if (rest === lines && images[0]) place(slide, images[0], left + 6.2, width - 6.2);
      rest = rest.slice(fit);
    }
    for (const image of lines.length ? images.slice(1) : images) place(next(), image, left, width);
    for (const { head, rows } of tables) {
      const columns = longest([head, ...rows]);
      if (columns > 12) throw new Problem("A table on a slide can have at most 12 columns.");
      const cells = (row: string[], header: boolean) =>
        filled(row, columns).map((cell) => ({
          text: plain(cell),
          options: { bold: header, color: INK, ...(header ? { fill: { color: SOFT } } : {}) },
        }));
      const perSlide = 11;
      for (let from = 0; from === 0 || from < rows.length; from += perSlide)
        next().addTable(
          [cells(head, true), ...rows.slice(from, from + perSlide).map((row) => cells(row, false))],
          {
            x: left,
            y: top,
            w: width,
            fontFace: "Calibri",
            fontSize: columns > 6 ? 12 : 15,
            valign: "middle",
            border: { type: "solid", pt: 0.75, color: LINE },
          },
        );
    }
    if (!made) next();
  }
  const written = await deck.write({ outputType: "nodebuffer" });
  return { bytes: Buffer.from(written as Uint8Array), notes: [] };
}

export async function makeFile({ source, picture, ...request }: Request): Promise<Made> {
  // Control characters are not allowed in the XML inside Office files, which would then refuse to open.
  const text = source.toWellFormed().replace(/[^\P{Cc}\t\n\r]|[\ufffe\uffff]/gu, "");
  if (request.type === "image") {
    const { data, width, height } = await drawSvg(text);
    return { bytes: data, width, height, notes: [] };
  }
  const blocks = parseMarkdown(text);
  const ids = request.type === "xlsx" ? [] : pictureIds(blocks);
  if (ids.length > MAX_PICTURES) throw new Problem(`Use at most ${MAX_PICTURES} pictures in one document.`);
  const pictures = new Map<string, Picture>();
  for (const id of ids) pictures.set(id, await picture(id));
  const job: Job = { ...request, blocks, pictures };
  switch (request.type) {
    case "pdf":
      return makePdf(job);
    case "docx":
      return makeDocx(job);
    case "xlsx":
      return makeXlsx(job);
    case "pptx":
      return makePptx(job);
  }
}
