/**
 * The one address that strangers may open: the static pages the owner has approved, on a port and an origin of their
 * own. It is off unless both settings are there.
 *
 * It shares nothing with the signed-in app, and does not use `serve`, because that hands on a parsed address, in which
 * "/x/../published/space" already looks like the real one. Nothing is logged: the address holds the token.
 */
import { createServer, type Server } from "node:http";

const TARGET = /^\/published\/space\?token=([0-9a-f]{64})$/;
/**
 * The policy of the backend's public route, from plugins/spaces/static.ts. The app does not load plugins, so it is
 * written out here. An answer without exactly this policy comes from something else and is not shown.
 */
const POLICY =
  "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
/** On every answer, whatever the backend says. */
const HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy": POLICY,
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "cross-origin-resource-policy": "same-origin",
  "x-content-type-options": "nosniff",
  "x-dns-prefetch-control": "off",
  "x-frame-options": "DENY",
  "x-robots-tag": "noindex, nofollow, noarchive",
};
const OPTIONS = {
  headersTimeout: 10_000,
  requestTimeout: 10_000,
  // Outlives a reverse proxy's idle connections (Caddy: 2 minutes), so it never reuses a closed one.
  keepAliveTimeout: 125_000,
};
/** The backend makes pages of at most 1 MiB. */
const MAX_PAGE = 1024 * 1024;
/** For the whole answer of the backend, in milliseconds. */
const PATIENCE = 10_000;
/** Requests at the backend at one time, so that strangers cannot crowd out the owner. */
const MOST = 16;

const notice = (title: string, text: string) =>
  Buffer.from(`<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<p>${text}</p>
</html>`);
const MISSING = notice("Page not found", "This page is not available.");
const REFUSED = notice("Not allowed", "This address can only be opened.");
const UNAVAILABLE = notice("Try again later", "This page cannot be shown right now.");

/** Reads ZORRO_PAGES_ORIGIN and ZORRO_PAGES_PORT. Without either there are no public pages. */
export function pagesSettings(
  env: Record<string, string | undefined>,
  app: { origin?: string; ports: number[] },
): { origin: string; port: number } | undefined {
  const { ZORRO_PAGES_ORIGIN: origin, ZORRO_PAGES_PORT: digits } = env;
  if (!origin && !digits) return undefined;
  if (!origin || !digits) throw Error("Public pages need both ZORRO_PAGES_ORIGIN and ZORRO_PAGES_PORT");
  if (!origin.startsWith("https://") || !URL.canParse(origin) || new URL(origin).origin !== origin)
    throw Error("ZORRO_PAGES_ORIGIN must be an exact HTTPS origin, such as https://pages.example.com");
  if (origin === app.origin) throw Error("ZORRO_PAGES_ORIGIN must differ from ZORRO_ORIGIN");
  const port = /^\d{1,5}$/.test(digits) ? Number(digits) : 0;
  if (port < 1 || port > 65535) throw Error("Invalid ZORRO_PAGES_PORT");
  if (app.ports.includes(port)) throw Error("Public pages need a port of their own");
  return { origin, port };
}

/** The approved page, or undefined if the link leads nowhere. Throws at anything that is not a public page. */
async function load(address: string, signal: AbortSignal): Promise<Buffer | undefined> {
  // Made from scratch. Nothing the visitor sent but the token gets this far.
  const headers = { "accept-encoding": "identity" };
  const response = await fetch(address, { headers, redirect: "manual", signal });
  if (response.status === 404) return undefined;
  const reader = response.body?.getReader();
  if (response.status !== 200 || response.headers.get("content-security-policy") !== POLICY || !reader)
    throw Error("Not a public page");
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks);
    size += value.byteLength;
    if (size > MAX_PAGE) throw Error("Too large for a public page");
    chunks.push(value);
  }
}

/** Serves the public pages of the backend on this machine only, for a proxy that provides HTTPS at `origin`. */
export function servePages({
  origin,
  port,
  backend,
}: {
  origin: string;
  port: number;
  backend: number;
}): Promise<Server> {
  const { host } = new URL(origin);
  let busy = 0;
  const server = createServer(OPTIONS, async (incoming, outgoing) => {
    const send = (status: number, page: Buffer, more: Record<string, string> = {}) => {
      if (!outgoing.destroyed)
        outgoing.writeHead(status, { ...HEADERS, "content-length": page.length, ...more }).end(page);
    };
    const { method, url, headers, headersDistinct } = incoming;
    // The connection ends too, so whatever else was sent on it is not read as another request.
    if (method !== "GET") return send(405, REFUSED, { allow: "GET", connection: "close" });
    const token = TARGET.exec(url ?? "")?.[1];
    const hasBody = headers["transfer-encoding"] || Number(headers["content-length"]);
    // Two Host headers do not match either.
    if (!token || hasBody || headersDistinct.host?.join() !== host)
      return send(404, MISSING, { connection: "close" });
    if (busy >= MOST) return send(503, UNAVAILABLE, { "retry-after": "1" });

    const cut = new AbortController();
    const stop = () => cut.abort();
    const timer = setTimeout(stop, PATIENCE);
    outgoing.on("close", stop);
    busy++;
    try {
      const page = await load(`http://127.0.0.1:${backend}/published/space?token=${token}`, cut.signal);
      send(page ? 200 : 404, page ?? MISSING);
    } catch {
      send(503, UNAVAILABLE);
    } finally {
      busy--;
      clearTimeout(timer);
      // Lets go of an answer that was not read to its end.
      stop();
    }
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}
