/** Responses of the routes below /computer, all private to the owner. */
import { createHash } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { SavedFile } from "./browser.ts";

const UI = readFileSync(join(import.meta.dirname, "page.html"), "utf8");
const UI_SCRIPT = /<script>([\s\S]*?)<\/script>/.exec(UI)?.[1] ?? "";
const UI_POLICY = [
  "default-src 'none'",
  `script-src 'sha256-${createHash("sha256").update(UI_SCRIPT).digest("base64")}'`,
  "style-src 'unsafe-inline'",
  "connect-src 'self'",
  "img-src 'self' data:",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

export const PRIVATE = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
};

export const json = (value: unknown, status = 200) => Response.json(value, { status, headers: PRIVATE });
export const refuse = (error: string, status = 400) => json({ error }, status);

export const page = () =>
  new Response(UI, {
    headers: {
      ...PRIVATE,
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": UI_POLICY,
    },
  });

/** Always a file, never a page of this origin. */
export function attachment(file: SavedFile, path: string): Response {
  const ascii = file.name.replace(/[^ -~]|[%"\\]/g, "_");
  const encoded = encodeURIComponent(file.name).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return new Response(Readable.toWeb(createReadStream(path)) as ReadableStream, {
    headers: {
      ...PRIVATE,
      "content-type": "application/octet-stream",
      "content-length": String(file.size),
      "content-disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`,
      "content-security-policy": "sandbox; default-src 'none'",
    },
  });
}
