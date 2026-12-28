/** The kinds of file in the library: their names, extensions and how an upload is recognised. */
import { isUtf8 } from "node:buffer";
import { zipNames } from "./zip.ts";

/** Kept as the text itself. */
export const WRITTEN = ["text", "markdown", "html"] as const;
/** Made from a text source (Markdown, or SVG for an image), which is kept so the file can be edited. */
export const GENERATED = ["pdf", "docx", "xlsx", "pptx", "image"] as const;
/** Everything; "file" is an upload of any other kind. */
export const TYPES = [...WRITTEN, ...GENERATED, "file"] as const;
export type WrittenType = (typeof WRITTEN)[number];
export type GeneratedType = (typeof GENERATED)[number];
export type FileType = (typeof TYPES)[number];

export const MAX_CONTENT = 1024 * 1024;

export const isWritten = (type: FileType): type is WrittenType =>
  (WRITTEN as readonly string[]).includes(type);
export const isGenerated = (type: FileType): type is GeneratedType =>
  (GENERATED as readonly string[]).includes(type);

const EXTENSIONS: Record<FileType, string> = {
  text: "txt",
  markdown: "md",
  html: "html",
  pdf: "pdf",
  docx: "docx",
  xlsx: "xlsx",
  pptx: "pptx",
  image: "png",
  file: "bin",
};
const OFFICE = "application/vnd.openxmlformats-officedocument";
const MIME: Record<string, string> = {
  pdf: "application/pdf",
  docx: `${OFFICE}.wordprocessingml.document`,
  xlsx: `${OFFICE}.spreadsheetml.sheet`,
  pptx: `${OFFICE}.presentationml.presentation`,
  png: "image/png",
  jpg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
};

export function mimeOf(type: FileType, ext = EXTENSIONS[type]): string {
  if (type === "text") return "text/plain; charset=utf-8";
  if (type === "markdown" || type === "html") return `text/${type}; charset=utf-8`;
  // An unknown upload never gets a type a browser would open.
  return (type !== "file" && MIME[ext]) || "application/octet-stream";
}

/** The title as a plain file name: no folders, no leading dots, nothing a header or file system trips over. */
export function fileName(title: string, type: FileType, extension = EXTENSIONS[type]): string {
  let base = title.replace(/[\\/:*?"<>|\p{Cc}]/gu, "-");
  if (base.toLowerCase().endsWith(`.${extension}`)) base = base.slice(0, -extension.length - 1);
  base = [...base.replace(/^[.\s]+/, "")]
    .slice(0, 80)
    .join("")
    .replace(/[.\s]+$/, "");
  return `${base || "artifact"}.${extension}`;
}

const SUFFIX = /\.([a-z0-9]{1,8})$/i;
/** A file name without its extension, as a title. */
export const titleOf = (name: string) => name.replace(SUFFIX, "") || name;

const OFFICE_PARTS = {
  docx: "word/document.xml",
  xlsx: "xl/workbook.xml",
  pptx: "ppt/presentation.xml",
} as const;

/** What an upload really is, judged by its bytes. The name only settles what the bytes leave open. */
export function recognise(bytes: Buffer, name: string): { type: FileType; ext: string } {
  const named = SUFFIX.exec(name)?.[1]?.toLowerCase() ?? "";
  const has = (signature: string, at = 0) =>
    bytes.toString("latin1", at, at + signature.length) === signature;

  if (has("%PDF-")) return { type: "pdf", ext: "pdf" };
  if (has("\x89PNG\r\n\x1a\n")) return { type: "image", ext: "png" };
  if (has("\xff\xd8\xff")) return { type: "image", ext: "jpg" };
  if (has("GIF87a") || has("GIF89a")) return { type: "image", ext: "gif" };
  if (has("RIFF") && has("WEBP", 8)) return { type: "image", ext: "webp" };
  if (has("PK\x03\x04")) {
    try {
      const names = zipNames(bytes);
      for (const type of ["docx", "xlsx", "pptx"] as const)
        if (names.has(OFFICE_PARTS[type]) && (!named || named === type)) return { type, ext: type };
    } catch {
      // Damaged: kept as an ordinary file below.
    }
  }
  if (bytes.length <= MAX_CONTENT && !bytes.includes(0) && isUtf8(bytes)) {
    if (named === "svg" && bytes.includes("<svg")) return { type: "image", ext: "svg" };
    if (named === "html" || named === "htm") return { type: "html", ext: "html" };
    if (named === "md" || named === "markdown") return { type: "markdown", ext: "md" };
    return { type: "text", ext: named || "txt" };
  }
  return { type: "file", ext: named || "bin" };
}
