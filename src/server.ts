import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { inspect } from "node:util";

const OPTIONS = {
  // Node allows five minutes per request by default, too short for a large upload from a phone.
  requestTimeout: 30 * 60_000,
  // Outlives a reverse proxy's idle connections (Caddy: 2 minutes), so it never reuses a closed one.
  keepAliveTimeout: 125_000,
};

/** Following a link or redirect here in a tab, as an OAuth flow does on its way back. Not a frame or fetch. */
const isVisit = (method: string | undefined, headers: IncomingHttpHeaders) =>
  method === "GET" && headers["sec-fetch-mode"] === "navigate" && headers["sec-fetch-dest"] === "document";

/** Query strings can hold OAuth codes and other secrets, so they stay out of the log. */
const redact = (error: unknown) => inspect(error).replace(/\?[^\s'"`<>)]+/g, "?[redacted]");

type Exists = (path: string) => boolean | Promise<boolean>;

const MENU = /<nav id="pages"[\s\S]*?<\/nav>/;
const MENU_LINK = /<a\b[^>]*\bhref="(\/[^"#?]*)[^"]*"[^>]*>[\s\S]*?<\/a>/g;

/**
 * The page without the menu links whose path nothing serves: most pages come from a plugin, which can be missing or
 * switched off. Anything that is not HTML passes through untouched.
 */
async function withLiveMenu(page: Response, exists: Exists): Promise<Response> {
  if (!page.headers.get("content-type")?.startsWith("text/html")) return page;
  const html = await page.text();
  const paths = new Set(Array.from(MENU.exec(html)?.[0].matchAll(MENU_LINK) ?? [], ([, path]) => path!));
  const found = new Map(
    await Promise.all(Array.from(paths, async (path) => [path, await exists(path)] as const)),
  );
  const live = html.replace(MENU, (menu) =>
    menu.replace(MENU_LINK, (link, path: string) => (found.get(path) ? link : "")),
  );
  return new Response(live, { status: page.status, headers: page.headers });
}

/**
 * Middleware that answers for the web client's own files, keyed "GET /path", and returns undefined for every other
 * request. The app and the combined service both use it, so they serve the same client. `exists` tells which of the
 * other paths in the menu are served. The files are passed in, because the backend also runs without them.
 */
export function clientPages(pages: Record<string, () => Response>, exists: Exists) {
  const has = (path: string) => Object.hasOwn(pages, `GET ${path}`);
  return (request: Request): Response | Promise<Response> | undefined => {
    const { pathname } = new URL(request.url);
    if (!has(pathname)) return undefined;
    if (request.method === "HEAD") return new Response(null);
    if (request.method !== "GET") return undefined;
    return withLiveMenu(pages[`GET ${pathname}`]!(), (path) => has(path) || exists(path));
  };
}

/** Serves a fetch-style handler on this machine only. */
export function serve(
  port: number,
  handler: (request: Request) => Response | Promise<Response>,
  publicOrigin?: string,
): Promise<Server> {
  const server = createServer(OPTIONS, async (incoming, outgoing) => {
    const gone = new AbortController();
    outgoing.on("close", () => gone.abort());
    try {
      const address = server.address();
      const { host, origin } = incoming.headers;
      const expected = publicOrigin ?? `http://${host}`;
      if (
        !address ||
        typeof address === "string" ||
        (publicOrigin
          ? host !== new URL(publicOrigin).host
          : ![
              `localhost:${address.port}`,
              `127.0.0.1:${address.port}`,
              ...(address.port === 80 ? ["localhost", "127.0.0.1"] : []),
            ].includes(host ?? "")) ||
        (origin !== undefined && origin !== expected) ||
        (incoming.headers["sec-fetch-site"] === "cross-site" && !isVisit(incoming.method, incoming.headers))
      ) {
        outgoing.writeHead(403).end();
        return;
      }
      // An absolute request target would otherwise run into the origin it is appended to.
      if (!incoming.url?.startsWith("/")) {
        outgoing.writeHead(400).end();
        return;
      }
      const hasBody = incoming.method !== "GET" && incoming.method !== "HEAD";
      const response = await handler(
        new Request(`${expected}${incoming.url}`, {
          method: incoming.method,
          headers: incoming.headers as Record<string, string>,
          signal: gone.signal,
          ...(hasBody ? { body: Readable.toWeb(incoming) as ReadableStream, duplex: "half" } : {}),
        }),
      );
      outgoing.setHeader("x-content-type-options", "nosniff");
      outgoing.setHeader("x-frame-options", "SAMEORIGIN");
      // Not "no-referrer": browsers then send "Origin: null" with form posts, which are refused above.
      outgoing.setHeader("referrer-policy", "same-origin");
      outgoing.setHeader("cache-control", "no-store");
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) await pipeline(response.body, outgoing, { signal: gone.signal });
      else outgoing.end();
    } catch (error) {
      if (gone.signal.aborted) return;
      if (!(error instanceof Error && error.name === "AbortError"))
        console.error(`${incoming.method} ${incoming.url?.split("?")[0]}:`, redact(error));
      // Text added to a response that has started would corrupt it. Cutting it off shows that it failed.
      if (outgoing.headersSent) outgoing.destroy();
      else outgoing.writeHead(500).end("Something went wrong");
    }
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}
