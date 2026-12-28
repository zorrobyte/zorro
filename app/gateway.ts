import { timingSafeEqual } from "node:crypto";
import { clientPages } from "../src/server.ts";
import { clientRoutes } from "./assets.ts";
import {
  deviceRoutes,
  devicesPage,
  LIFETIME,
  readSmall,
  sessionStore,
  signInThrottle,
  type Work,
} from "./sessions.ts";

const login = `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign in · Zorro</title><style>body{font:17px system-ui;margin:14vh auto;padding:24px;max-width:390px;background:#faf8f4;color:#27221f}input,button{display:block;box-sizing:border-box;width:100%;padding:12px;border:1px solid #ccc;border-radius:12px;font:inherit;margin:12px 0}button{background:#a3381c;color:white}</style>
<h1>Zorro</h1><form action="/session" method="post"><label>Access key<input type="password" required autocomplete="current-password" name="key"></label><button>Sign in</button></form></html>`;

const MAX_LOGIN = 4096;
/** How long a page waits to hear which links work. */
const MENU_TIMEOUT = 1000;

// Only these reach the backend. Cookies, credentials and forwarding headers stay here.
const REQUEST_HEADERS = [
  "content-type",
  "accept",
  "last-event-id",
  "range",
  "if-range",
  "if-none-match",
  "if-modified-since",
];
const PRIVATE_RESPONSE_HEADERS = [
  "set-cookie",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  // A browser would ask for a password that belongs to nothing here.
  "www-authenticate",
  "trailer",
  "transfer-encoding",
  "upgrade",
];

/** The access key from a sign-in form. Anyone can post one, so an oversized body is not read to its end. */
const submittedKey = async (request: Request) =>
  new URLSearchParams(await readSmall(request, MAX_LOGIN)).get("key") ?? "";

/**
 * Sends a request on and passes the answer back, until it is over, the client leaves or `work` is stopped. Until then
 * `work` holds the request and both ends of the answer. Nothing else does once the headers are through, and a request
 * that is garbage collected no longer tells when its client leaves.
 */
async function forward(
  request: Request,
  work: Work,
  target: string,
  init: RequestInit,
  pass: (headers: Headers) => Headers,
): Promise<Response> {
  const cut = new AbortController();
  const stopped = Promise.withResolvers<never>();
  let source: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let output: ReadableStreamDefaultController<Uint8Array> | undefined;
  const release = () => {
    work.delete(stop);
    request.signal.removeEventListener("abort", stop);
  };
  const stop = () => {
    release();
    cut.abort();
    const { reason } = cut.signal;
    stopped.reject(reason);
    output?.error(reason);
    // Not left to the signal alone: fetch can lose track of it too. This closes the connection to the backend.
    source?.cancel(reason).catch(() => {});
  };
  work.add(stop);
  request.signal.addEventListener("abort", stop);
  if (request.signal.aborted) stop();
  try {
    const answer = fetch(target, { ...init, signal: cut.signal }).then((response) => {
      const reader = response.body?.getReader();
      source = reader;
      // An answer that comes after all is not wanted any more.
      if (cut.signal.aborted) reader?.cancel(cut.signal.reason).catch(() => {});
      return { response, reader };
    });
    const { response, reader } = await Promise.race([answer, stopped.promise]);
    cut.signal.throwIfAborted();
    const head = { status: response.status, headers: pass(response.headers) };
    if (!reader) {
      release();
      return new Response(null, head);
    }
    const body = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          output = controller;
        },
        async pull(controller) {
          try {
            const { done, value } = await reader.read();
            if (cut.signal.aborted) return;
            if (!done) return controller.enqueue(value);
            release();
            controller.close();
          } catch (error) {
            release();
            throw error;
          }
        },
        cancel(reason) {
          release();
          return reader.cancel(reason);
        },
      },
      // Reads only what the client asks for.
      { highWaterMark: 0 },
    );
    return new Response(body, head);
  } catch (error) {
    stop();
    throw error;
  }
}

export function gateway(port: number, origin?: string, key?: string) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error("Invalid ZORRO_BACKEND_PORT");
  if (
    origin &&
    (new URL(origin).origin !== origin || !origin.startsWith("https://") || !key || key.length < 32)
  )
    throw Error(
      "Remote mode requires an exact HTTPS ZORRO_ORIGIN and a random ZORRO_ACCESS_KEY of at least 32 characters",
    );
  const backend = new URL(`http://127.0.0.1:${port}`).origin;
  /** Whether the backend has a page. A backend that is away says nothing about it, so the link stays. */
  const exists = async (path: string) => {
    try {
      const signal = AbortSignal.timeout(MENU_TIMEOUT);
      const response = await fetch(`${backend}${path}`, { method: "HEAD", redirect: "manual", signal });
      return response.status !== 404;
    } catch {
      return true;
    }
  };
  const client = clientPages({ ...clientRoutes(), "GET /devices": devicesPage }, exists);
  const sessions = sessionStore();
  const throttle = signInThrottle();
  /** In local mode there are no sessions to hold what is under way. */
  const local: Work = new Set();
  const cookie = "__Host-zorro";
  // Lax rather than Strict, so a sign-in survives the way back from a service's OAuth page.
  // Every request that can change something still needs the exact Origin.
  const setCookie = (token: string, seconds: number) =>
    `${cookie}=${token}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${seconds}`;
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    let work = local;
    let current = "";
    if (origin) {
      // Browsers send no Origin with a GET or HEAD of their own page, and neither changes anything.
      const reads = request.method === "GET" || request.method === "HEAD";
      if (url.origin !== origin || (!reads && request.headers.get("origin") !== origin))
        return new Response("Invalid origin", { status: 403 });
      current =
        request.headers
          .get("cookie")
          ?.split(/;\s*/)
          .find((pair) => pair.startsWith(`${cookie}=`))
          ?.slice(cookie.length + 1) ?? "";
      if (request.method === "POST" && url.pathname === "/session") {
        const supplied = Buffer.from(await submittedKey(request));
        const expected = Buffer.from(key!);
        // Only once the key is here, so that requests which arrive together can't all slip past. The right key waits
        // too: an answer to it would tell a guesser as much as signing in.
        const wait = throttle.wait();
        if (wait)
          return new Response(`Too many wrong access keys. Try again in ${wait} seconds.`, {
            status: 429,
            headers: { "retry-after": String(wait) },
          });
        if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
          throttle.failed();
          return new Response("Invalid access key", { status: 401 });
        }
        sessions.end(current);
        const token = sessions.open(request.headers.get("user-agent"));
        return new Response(null, {
          status: 303,
          headers: { location: "/", "set-cookie": setCookie(token, LIFETIME / 1000) },
        });
      }
      if (request.method === "POST" && url.pathname === "/logout") {
        sessions.end(current);
        return new Response(null, {
          status: 303,
          headers: { location: "/", "set-cookie": setCookie("", 0) },
        });
      }
      const session = sessions.use(current);
      if (!session) {
        const isPage = ["/", "/desk"].includes(url.pathname);
        // Signing in always leads to "/", so a link can't choose where it goes.
        return request.method === "GET" && (isPage || request.headers.get("sec-fetch-mode") === "navigate")
          ? new Response(login, {
              status: isPage ? 200 : 401,
              headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
            })
          : new Response("Sign in again", { status: 401 });
      }
      work = session.work;
    }
    const signedOut = () => !!origin && !sessions.has(current);
    const page = client(request);
    if (page) return page;
    const devices = await deviceRoutes(request, current, origin ? sessions : undefined);
    if (devices) {
      if (signedOut()) devices.headers.set("set-cookie", setCookie("", 0));
      return devices;
    }
    if (!["GET", "HEAD", "POST"].includes(request.method)) return new Response(null, { status: 405 });
    // Uncompressed, so byte ranges and lengths mean the same on both sides.
    const headers = new Headers({ "accept-encoding": "identity" });
    // The length lets the backend refuse an oversized upload before reading it.
    for (const name of request.body ? [...REQUEST_HEADERS, "content-length"] : REQUEST_HEADERS) {
      const value = request.headers.get(name);
      if (value) headers.set(name, value);
    }
    const target = `${backend}${url.pathname}${url.search}`;
    const pass = (received: Headers) => {
      const safe = new Headers(received);
      for (const name of PRIVATE_RESPONSE_HEADERS) safe.delete(name);
      // If the backend compressed anyway, fetch has decoded the body and its length no longer applies.
      if (safe.has("content-encoding"))
        for (const name of ["content-encoding", "content-length"]) safe.delete(name);
      const location = safe.get("location");
      if (location) {
        const next = new URL(location, target);
        // Absolute, because a path that starts with "//" would name another host.
        if (next.origin === backend)
          safe.set("location", `${url.origin}${next.pathname}${next.search}${next.hash}`);
      }
      return safe;
    };
    const init = {
      method: request.method,
      headers,
      redirect: "manual" as const,
      ...(request.body ? { body: request.body, duplex: "half" as const } : {}),
    };
    // The session can have ended since it was looked up, and then nothing would stop this request.
    if (signedOut()) return new Response("Sign in again", { status: 401 });
    try {
      return await forward(request, work, target, init, pass);
    } catch {
      // An upload that was under way when its session ended says so, instead of blaming the backend.
      if (signedOut()) return new Response("Sign in again", { status: 401 });
      return new Response("Zorro backend unavailable", { status: 503 });
    }
  };
}
