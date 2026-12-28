/** Everyday Markdown, parsed once into blocks that become a web preview or an Office or PDF document. */

export type Block =
  | { kind: "code"; text: string }
  | { kind: "heading"; level: number; text: string }
  | { kind: "rule" }
  | { kind: "quote"; blocks: Block[] }
  | { kind: "list"; ordered: boolean; start: number; items: { level: number; text: string }[] }
  | { kind: "table"; head: string[]; rows: string[][] }
  /** A picture from the library, alone on its line: ![what it shows](library:0123456789ab) */
  | { kind: "image"; id: string; alt: string }
  | { kind: "paragraph"; lines: string[] };

/** A run of text in one style. */
export type Span = { text: string; bold?: boolean; italic?: boolean; code?: boolean; link?: string };

const LIST = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/s;
const IMAGE = /^ {0,3}!\[([^\]\n]{0,300})\]\(library:([0-9a-f]{12})\)\s*$/;
/** Code spans and web links; what is between them is ordinary text. */
const TOKEN = /(`[^`\n]+`|\[[^[\]\n]{1,500}\]\(https?:\/\/[^\s()]{1,2000}\))/;

const cells = (line: string) =>
  line
    .trim()
    .replace(/^\||(?<!\\)\|$/g, "")
    .split(/(?<!\\)\|/)
    .map((cell) => cell.replaceAll("\\|", "|").trim());

export function parseMarkdown(source: string, depth = 0): Block[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const out: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }
    const fence = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      const code: string[] = [];
      for (i++; i < lines.length && !lines[i]!.trimStart().startsWith(fence); i++) code.push(lines[i]!);
      i++;
      out.push({ kind: "code", text: code.join("\n") });
      continue;
    }
    const heading = /^ {0,3}(#{1,6})\s+(.*)$/s.exec(line);
    if (heading) {
      out.push({ kind: "heading", level: heading[1]!.length, text: heading[2]! });
      i++;
      continue;
    }
    if (/^ {0,3}([-*_])(?: *\1){2,} *$/.test(line)) {
      out.push({ kind: "rule" });
      i++;
      continue;
    }
    if (depth < 4 && /^ {0,3}>/.test(line)) {
      const quote: string[] = [];
      for (; i < lines.length && /^ {0,3}>/.test(lines[i]!); i++)
        quote.push(lines[i]!.replace(/^ {0,3}> ?/, ""));
      out.push({ kind: "quote", blocks: parseMarkdown(quote.join("\n"), depth + 1) });
      continue;
    }
    const first = LIST.exec(line);
    if (first) {
      const ordered = /\d/.test(first[2]!);
      const items: { level: number; text: string }[] = [];
      for (; i < lines.length; i++) {
        const entry = LIST.exec(lines[i]!);
        if (!entry || /\d/.test(entry[2]!) !== ordered) break;
        items.push({
          level: Math.min(5, Math.floor(entry[1]!.length / 2)),
          text: entry[3]!.replace(/^\[ \] /, "☐ ").replace(/^\[[xX]\] /, "☑ "),
        });
      }
      out.push({ kind: "list", ordered, start: ordered ? Number.parseInt(first[2]!, 10) : 1, items });
      continue;
    }
    const divider = lines[i + 1];
    if (line.includes("|") && divider?.includes("-") && cells(divider).every((c) => /^:?-+:?$/.test(c))) {
      const rows: string[][] = [];
      for (i += 2; i < lines.length && lines[i]!.includes("|"); i++) rows.push(cells(lines[i]!));
      out.push({ kind: "table", head: cells(line), rows });
      continue;
    }
    const image = IMAGE.exec(line);
    if (image) {
      out.push({ kind: "image", alt: image[1]!, id: image[2]! });
      i++;
      continue;
    }
    const paragraph = [line];
    for (i++; i < lines.length; i++) {
      const next = lines[i]!;
      if (!next.trim() || /^ {0,3}(#{1,6}\s|>|`{3}|~{3})/.test(next) || LIST.test(next) || IMAGE.test(next))
        break;
      paragraph.push(next);
    }
    out.push({ kind: "paragraph", lines: paragraph });
  }
  return out;
}

/** The library pictures a document shows. */
export const pictureIds = (blocks: Block[]): string[] => [
  ...new Set(
    blocks.flatMap((block) =>
      block.kind === "image" ? [block.id] : block.kind === "quote" ? pictureIds(block.blocks) : [],
    ),
  ),
];

const italics = (text: string): Span[] =>
  text
    .split(/((?<![*\w])\*[^*\s][^*\n]*\*)/)
    .map((part, i) => (i % 2 ? { text: part.slice(1, -1), italic: true } : { text: part }));
const styled = (text: string): Span[] =>
  text
    .split(/(\*\*[^*\n]+\*\*)/)
    .flatMap((part, i) => (i % 2 ? [{ text: part.slice(2, -2), bold: true }] : italics(part)));

/** One line of text as styled runs, for documents. */
export const spans = (text: string): Span[] =>
  text
    .split(TOKEN)
    .flatMap((part, i): Span[] => {
      if (i % 2 === 0) return styled(part);
      if (part.startsWith("`")) return [{ text: part.slice(1, -1), code: true }];
      const split = part.indexOf("](");
      const link = part.slice(split + 2, -1);
      return styled(part.slice(1, split)).map((span) => ({ ...span, link }));
    })
    .filter((span) => span.text);
export const plain = (text: string) =>
  spans(text)
    .map((span) => span.text)
    .join("");

export const escapeHtml = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

const emphasis = (text: string) =>
  escapeHtml(text)
    .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*\w])\*([^*\s][^*\n]*)\*/g, "$1<em>$2</em>");

/** Code spans and web links are taken out first; everything else is escaped before it gets any markup. */
const inline = (text: string) =>
  text
    .split(TOKEN)
    .map((part, i) => {
      if (i % 2 === 0) return emphasis(part);
      if (part.startsWith("`")) return `<code>${escapeHtml(part.slice(1, -1))}</code>`;
      const split = part.indexOf("](");
      const href = escapeHtml(part.slice(split + 2, -1));
      return `<a href="${href}" target="_blank" rel="noopener noreferrer">${emphasis(part.slice(1, split))}</a>`;
    })
    .join("");

const row = (items: string[], tag: string) =>
  `<tr>${items.map((cell) => `<${tag}>${inline(cell)}</${tag}>`).join("")}</tr>`;

function blockHtml(block: Block, pictures: ReadonlyMap<string, string>): string {
  switch (block.kind) {
    case "code":
      return `<pre><code>${escapeHtml(block.text)}</code></pre>`;
    case "heading":
      return `<h${block.level}>${inline(block.text)}</h${block.level}>`;
    case "rule":
      return "<hr>";
    case "quote":
      return `<blockquote>${blocksHtml(block.blocks, pictures)}</blockquote>`;
    case "list": {
      const tag = block.ordered ? "ol" : "ul";
      const start = block.ordered ? ` start="${block.start}"` : "";
      const items = block.items.map(({ level, text }) => `<li class="in${level}">${inline(text)}</li>`);
      return `<${tag}${start}>${items.join("")}</${tag}>`;
    }
    case "table":
      return `<div class="table"><table><thead>${row(block.head, "th")}</thead><tbody>${block.rows
        .map((cellsOfRow) => row(cellsOfRow, "td"))
        .join("")}</tbody></table></div>`;
    case "image": {
      const source = pictures.get(block.id);
      const alt = escapeHtml(block.alt);
      return source
        ? `<p><img src="${escapeHtml(source)}" alt="${alt}"></p>`
        : `<p>[Missing picture${alt && `: ${alt}`}]</p>`;
    }
    case "paragraph":
      return `<p>${block.lines.map(inline).join("<br>")}</p>`;
  }
}
const blocksHtml = (blocks: Block[], pictures: ReadonlyMap<string, string>) =>
  blocks.map((block) => blockHtml(block, pictures)).join("\n");

/** Markdown as HTML. Raw HTML in the source stays visible text. `pictures` maps library ids to image addresses. */
export const renderMarkdown = (source: string, pictures: ReadonlyMap<string, string> = new Map()) =>
  blocksHtml(parseMarkdown(source), pictures);
