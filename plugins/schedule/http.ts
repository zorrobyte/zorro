/** The page at /tasks, and how its requests are read and answered. */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** A request the owner's page can explain; anything else is a fault. */
export class Refusal extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

const PRIVATE = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
};
const PAGE_HTML = readFileSync(join(import.meta.dirname, "tasks.html"), "utf8");
const PAGE_SCRIPT = /<script>([\s\S]*?)<\/script>/.exec(PAGE_HTML)?.[1] ?? "";
const PAGE_POLICY = [
  "default-src 'none'",
  `script-src 'sha256-${createHash("sha256").update(PAGE_SCRIPT).digest("base64")}'`,
  "style-src 'unsafe-inline'",
  "img-src 'self'",
  "manifest-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'self'",
].join("; ");

export const page = () =>
  new Response(PAGE_HTML, {
    headers: {
      ...PRIVATE,
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": PAGE_POLICY,
    },
  });

const json = (value: unknown, status = 200) => Response.json(value, { status, headers: PRIVATE });

export async function respond(work: () => Promise<unknown>): Promise<Response> {
  try {
    return json((await work()) ?? { ok: true });
  } catch (error) {
    if (error instanceof Refusal) return json({ error: error.message }, error.status);
    throw error;
  }
}

export const post = (work: (body: Record<string, unknown>) => Promise<unknown>) => (request: Request) =>
  respond(async () => {
    const body: unknown = await request.json().catch(() => null);
    if (body === null || typeof body !== "object" || Array.isArray(body))
      throw new Refusal("Expected a JSON object.");
    return work(body as Record<string, unknown>);
  });
