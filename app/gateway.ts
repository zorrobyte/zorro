import { randomBytes, timingSafeEqual } from "node:crypto";
import { setTimeout } from "node:timers";
import { clientPages } from "../src/server.ts";
import { clientRoutes } from "./assets.ts";

const login = `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign in · Zorro</title><style>body{font:17px system-ui;margin:14vh auto;padding:24px;max-width:390px;background:#faf8f4;color:#27221f}input,button{display:block;box-sizing:border-box;width:100%;padding:12px;border:1px solid #ccc;border-radius:12px;font:inherit;margin:12px 0}button{background:#a3381c;color:white}</style>
<h1>Zorro</h1><form action="/session" method="post"><label>Access key<input type="password" required autocomplete="current-password" name="key"></label><button>Sign in</button></form></html>`;

const LIFETIME = 7 * 86400000;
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
async function submittedKey(request: Request) {
  const reader = request.body?.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let body = "";
  while (reader && size <= MAX_LOGIN) {
    const { done, value } = await reader.read();
    if (done) return new URLSearchParams(body).get("key") ?? "";
    size += value.byteLength;
    body += decoder.decode(value, { stream: true });
  }
  return "";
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
  const client = clientPages(clientRoutes(), exists);
  const sessions = new Map<string, { expires: number; ended: AbortController }>();
  /** Also cuts off the session's open streams and downloads. */
  const end = (id: string) => {
    sessions.get(id)?.ended.abort();
    sessions.delete(id);
  };
  const cookie = "__Host-zorro";
  // Lax rather than Strict, so a sign-in survives the way back from a service's OAuth page.
  // Every request that can change something still needs the exact Origin.
  const setCookie = (id: string, seconds: number) =>
    `${cookie}=${id}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${seconds}`;
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    let signal = request.signal;
    if (origin) {
      // Browsers send no Origin with a GET or HEAD of their own page, and neither changes anything.
      const reads = request.method === "GET" || request.method === "HEAD";
      if (url.origin !== origin || (!reads && request.headers.get("origin") !== origin))
        return new Response("Invalid origin", { status: 403 });
      const now = Date.now();
      for (const [id, { expires }] of sessions) if (expires <= now) end(id);
      const current =
        request.headers
          .get("cookie")
          ?.split(/;\s*/)
          .find((pair) => pair.startsWith(`${cookie}=`))
          ?.slice(cookie.length + 1) ?? "";
      if (request.method === "POST" && url.pathname === "/session") {
        const supplied = Buffer.from(await submittedKey(request));
        const expected = Buffer.from(key!);
        if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
          return new Response("Invalid access key", { status: 401 });
        const id = randomBytes(32).toString("hex");
        end(current);
        sessions.set(id, { expires: now + LIFETIME, ended: new AbortController() });
        setTimeout(end, LIFETIME, id).unref();
        return new Response(null, {
          status: 303,
          headers: { location: "/", "set-cookie": setCookie(id, LIFETIME / 1000) },
        });
      }
      if (request.method === "POST" && url.pathname === "/logout") {
        end(current);
        return new Response(null, {
          status: 303,
          headers: { location: "/", "set-cookie": setCookie("", 0) },
        });
      }
      const session = sessions.get(current);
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
      signal = AbortSignal.any([signal, session.ended.signal]);
    }
    const page = client(request);
    if (page) return page;
    if (!["GET", "HEAD", "POST"].includes(request.method)) return new Response(null, { status: 405 });
    // Uncompressed, so byte ranges and lengths mean the same on both sides.
    const headers = new Headers({ "accept-encoding": "identity" });
    // The length lets the backend refuse an oversized upload before reading it.
    for (const name of request.body ? [...REQUEST_HEADERS, "content-length"] : REQUEST_HEADERS) {
      const value = request.headers.get(name);
      if (value) headers.set(name, value);
    }
    try {
      const target = `${backend}${url.pathname}${url.search}`;
      const response = await fetch(target, {
        method: request.method,
        headers,
        redirect: "manual",
        signal,
        ...(request.body ? { body: request.body, duplex: "half" as const } : {}),
      });
      const safe = new Headers(response.headers);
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
      // The pipe applies the signal to the body itself, however long the stream stays open.
      const body = response.body?.pipeThrough(new TransformStream(), { signal }) ?? null;
      return new Response(body, { status: response.status, headers: safe });
    } catch {
      // An upload that was under way when its session ended says so, instead of blaming the backend.
      if (signal.aborted && !request.signal.aborted) return new Response("Sign in again", { status: 401 });
      return new Response("Zorro backend unavailable", { status: 503 });
    }
  };
}
