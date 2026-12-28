/** Makes the report. Nothing here touches the page, the network or the disk, so the tests run it as it is. */

export const MAX_ATTACHMENT = 256 * 1024;

const KINDS = { problem: "Problem", idea: "Idea", question: "Question" };

/** A name on one line: file names may hold line breaks, which would look like text of the report. */
const oneLine = (text) => text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, " ").trim();

/** A chosen file, whole: as text when it is valid UTF-8, otherwise as base64. */
export async function readAttachment(file) {
  if (file.size > MAX_ATTACHMENT) throw new RangeError("This file is larger than 256 KB.");
  const bytes = new Uint8Array(await file.arrayBuffer());
  const about = { name: oneLine(file.name) || "file", type: file.type || "unknown", size: bytes.length };
  try {
    const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    if (!content.includes("\0")) return { ...about, encoding: "text", content };
  } catch {
    // Not text.
  }
  const content = btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));
  return { ...about, encoding: "base64", content };
}

/** Holds what it is given and nothing else: no time, browser or address is added on the way. */
export function buildReport({ kind, description = "", fields = [], attachment }) {
  // Half a surrogate pair would be saved as another character than the preview has.
  const words = description.toWellFormed().trim();
  return {
    format: "zorro-report",
    version: 1,
    kind: Object.hasOwn(KINDS, kind) ? kind : "problem",
    ...(words ? { description: words } : {}),
    ...(fields.length ? { diagnostics: fields.map(({ id, label, value }) => ({ id, label, value })) } : {}),
    ...(attachment ? { attachment } : {}),
  };
}

export const toJson = (report) => `${JSON.stringify(report, null, 2)}\n`;

/** Longer than any run of backticks inside, so the content cannot end its own block. */
function fenced(content) {
  const longest = Math.max(2, ...Array.from(content.matchAll(/`+/g), ([run]) => run.length));
  const fence = "`".repeat(longest + 1);
  return `${fence}\n${content}${content.endsWith("\n") ? "" : "\n"}${fence}`;
}

export function toMarkdown({ kind, description, diagnostics, attachment }) {
  const parts = ["# Zorro report", `Kind: ${KINDS[kind]}`];
  if (description) parts.push("## Description", description);
  if (diagnostics)
    parts.push("## Diagnostics", diagnostics.map(({ label, value }) => `- ${label}: ${value}`).join("\n"));
  if (attachment) {
    const { name, type, size, encoding, content } = attachment;
    parts.push(
      "## Attachment",
      `${name} (${type}, ${size} bytes${encoding === "base64" ? ", as base64" : ""})`,
      fenced(content),
    );
  }
  return `${parts.join("\n\n")}\n`;
}
