import assert from "node:assert/strict";
import { once } from "node:events";
import { request as httpRequest, type IncomingMessage, type Server } from "node:http";
import { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import { type TestContext, test } from "node:test";
import { gateway } from "../app/gateway.ts";
import { serve } from "../src/server.ts";

const origin = "https://zorro.example.com";
const key = "test-access-key-".repeat(3);
const MiB = 1024 * 1024;
const LARGE = 52 * MiB;
const visit = { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };

type Handler = (request: Request) => Response | Promise<Response>;

function port(server: Server) {
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return address.port;
}

async function listen(t: TestContext, handler: Handler, publicOrigin?: string) {
  const server = await serve(0, handler, publicOrigin);
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return port(server);
}

/** Sends a request the way the HTTPS proxy does: over loopback, with the public Host. */
async function send(
  to: number,
  path: string,
  { method = "GET", headers = {}, body }: { method?: string; headers?: object; body?: Readable } = {},
): Promise<IncomingMessage> {
  const outgoing = httpRequest({
    host: "127.0.0.1",
    port: to,
    path,
    method,
    // Proxies keep their connections. Without this, Node asks for an end right after the answer.
    headers: { host: new URL(origin).host, connection: "keep-alive", ...headers },
    agent: false,
  });
  const [[response]] = await Promise.all([
    once(outgoing, "response"),
    body ? pipeline(body, outgoing) : outgoing.end(),
  ]);
  return response;
}

/** A signed-in remote gateway in front of a backend, called without a network in between. */
async function remote(t: TestContext, handler: Handler) {
  const backend = await listen(t, handler);
  const app = gateway(backend, origin, key);
  const call = (path: string, init?: RequestInit) => app(new Request(origin + path, init));
  const login = await call("/session", { method: "POST", headers: { origin }, body: `key=${key}` });
  assert.equal(login.status, 303);
  const setCookie = login.headers.get("set-cookie")!;
  return { app, backend, call, setCookie, cookie: setCookie.split(";")[0]! };
}

test("large uploads and downloads stream through with their length", async (t) => {
  const { app, cookie } = await remote(t, async (request) => {
    if (request.method === "GET") {
      let left = LARGE / MiB;
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (left-- > 0) controller.enqueue(new Uint8Array(MiB));
            else controller.close();
          },
        }),
        { headers: { "content-length": String(LARGE) } },
      );
    }
    let size = 0;
    await request.body!.pipeTo(
      new WritableStream<Uint8Array>({
        write(chunk) {
          size += chunk.byteLength;
        },
      }),
    );
    return Response.json({ size, declared: request.headers.get("content-length") });
  });
  const front = await listen(t, app, origin);

  const chunks = Array.from({ length: LARGE / MiB }, () => Buffer.alloc(MiB));
  const upload = await send(front, "/upload", {
    method: "POST",
    headers: { cookie, origin, "content-length": String(LARGE) },
    body: Readable.from(chunks),
  });
  assert.equal(upload.statusCode, 200);
  assert.deepEqual(JSON.parse(await text(upload)), { size: LARGE, declared: String(LARGE) });

  const download = await send(front, "/file", { headers: { cookie } });
  assert.equal(download.headers["content-length"], String(LARGE));
  let received = 0;
  for await (const chunk of download) received += chunk.length;
  assert.equal(received, LARGE);
});

test("byte ranges and validators reach the backend and partial responses come back intact", async (t) => {
  const file = "0123456789";
  const { app, cookie } = await remote(t, (request) => {
    if (request.headers.get("if-none-match") === '"v1"')
      return new Response(null, { status: 304, headers: { etag: '"v1"' } });
    const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get("range") ?? "");
    if (!range || request.headers.get("if-range") !== '"v1"') return new Response(file);
    const [start, stop] = [Number(range[1]), Number(range[2])];
    if (start >= file.length)
      return new Response(null, { status: 416, headers: { "content-range": `bytes */${file.length}` } });
    const part = file.slice(start, stop + 1);
    return new Response(part, {
      status: 206,
      headers: {
        "accept-ranges": "bytes",
        "content-length": String(part.length),
        "content-range": `bytes ${start}-${stop}/${file.length}`,
      },
    });
  });
  const front = await listen(t, app, origin);
  const get = (headers: object) => send(front, "/file", { headers: { cookie, ...headers } });

  const part = await get({ range: "bytes=2-5", "if-range": '"v1"' });
  assert.equal(part.statusCode, 206);
  assert.equal(part.headers["content-range"], "bytes 2-5/10");
  assert.equal(part.headers["content-length"], "4");
  assert.equal(part.headers["accept-ranges"], "bytes");
  assert.equal(await text(part), "2345");

  const beyond = await get({ range: "bytes=50-60", "if-range": '"v1"' });
  assert.equal(beyond.statusCode, 416);
  assert.equal(beyond.headers["content-range"], "bytes */10");
  beyond.resume();

  const unchanged = await get({ "if-none-match": '"v1"' });
  assert.equal(unchanged.statusCode, 304);
  assert.equal(unchanged.headers.etag, '"v1"');
  unchanged.resume();
});

test("events arrive before the backend finishes the stream", { timeout: 10_000 }, async (t) => {
  const more = Promise.withResolvers<void>();
  const { app, cookie } = await remote(
    t,
    () =>
      new Response(
        new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(new TextEncoder().encode("data: one\n\n"));
            await more.promise;
            controller.enqueue(new TextEncoder().encode("data: two\n\n"));
            controller.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
  );
  const front = await listen(t, app, origin);
  const events = await send(front, "/events", { headers: { cookie } });
  assert.equal(events.headers["content-type"], "text/event-stream");
  const chunks = events[Symbol.asyncIterator]();
  assert.equal(String((await chunks.next()).value), "data: one\n\n");
  more.resolve();
  assert.equal(String((await chunks.next()).value), "data: two\n\n");
  assert.equal((await chunks.next()).done, true);
});

test("an ended session loses access and its open streams", { timeout: 10_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { call, cookie } = await remote(
    t,
    () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start: (controller) => controller.enqueue(new TextEncoder().encode("data: hello\n\n")),
        }),
      ),
  );
  const open = async (session: string) => {
    const response = await call("/events", { headers: { cookie: session } });
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    assert.equal((await reader.read()).done, false);
    return reader;
  };

  const expiring = await open(cookie);
  t.mock.timers.tick(7 * 86400000);
  assert.equal((await call("/events", { headers: { cookie } })).status, 401);
  await assert.rejects(expiring.read());

  const login = await call("/session", { method: "POST", headers: { origin }, body: `key=${key}` });
  const next = login.headers.get("set-cookie")!.split(";")[0]!;
  const leaving = await open(next);
  await call("/logout", { method: "POST", headers: { origin, cookie: next } });
  assert.equal((await call("/events", { headers: { cookie: next } })).status, 401);
  await assert.rejects(leaving.read());
});

test("sign-in refuses wrong and oversized submissions", async (t) => {
  const { call } = await remote(t, () => new Response("unused"));
  const attempt = async (body?: string) =>
    (await call("/session", { method: "POST", headers: { origin }, body })).status;
  assert.equal(await attempt(), 401);
  assert.equal(await attempt("key=wrong"), 401);
  assert.equal(await attempt(`padding=${"x".repeat(MiB)}&key=${key}`), 401);
});

test("an OAuth return opens in a tab but needs a session", async (t) => {
  const seen: string[] = [];
  const { app, cookie, setCookie } = await remote(t, (request) => {
    seen.push(new URL(request.url).search);
    return new Response("connected");
  });
  assert.match(setCookie, /; Secure; HttpOnly; SameSite=Lax;/);
  const front = await listen(t, app, origin);
  const path = "/connections/return?status=success";

  const signedOut = await send(front, path, { headers: visit });
  assert.equal(signedOut.statusCode, 401);
  assert.equal(signedOut.headers.location, undefined);
  assert.equal(signedOut.headers["referrer-policy"], "same-origin");
  assert.match(await text(signedOut), /action="\/session"/);
  assert.deepEqual(seen, []);

  const signedIn = await send(front, path, { headers: { ...visit, cookie } });
  assert.equal(signedIn.statusCode, 200);
  assert.equal(await text(signedIn), "connected");
  assert.deepEqual(seen, ["?status=success"]);
});

test("other cross-site requests, hosts and request targets are refused", async (t) => {
  let reached = 0;
  const { app, cookie } = await remote(t, () => {
    reached++;
    return new Response("ok");
  });
  const front = await listen(t, app, origin);
  const status = async (path: string, options: { method?: string; headers?: object }) => {
    const response = await send(front, path, {
      ...options,
      headers: { cookie, ...options.headers },
    });
    response.resume();
    return response.statusCode;
  };
  assert.equal(await status("/goals", { headers: { ...visit, "sec-fetch-dest": "iframe" } }), 403);
  assert.equal(await status("/goals", { headers: { ...visit, "sec-fetch-mode": "no-cors" } }), 403);
  assert.equal(await status("/stop", { method: "POST", headers: { ...visit, origin } }), 403);
  assert.equal(await status("/stop", { method: "POST" }), 403);
  assert.equal(await status("/stop", { method: "POST", headers: { origin: "null" } }), 403);
  assert.equal(await status("/goals", { headers: { host: "example.org" } }), 403);
  assert.equal(await status("http://example.org/goals", {}), 400);
  assert.equal(reached, 0);
});

test("a chunked body over the limit gets 413 through the app and never finishes at the backend", {
  timeout: 20_000,
}, async (t) => {
  const ended = Promise.withResolvers<string>();
  const { app, cookie } = await remote(t, async (request) => {
    await request.arrayBuffer().then(
      () => ended.resolve("complete"),
      () => ended.resolve("cut off"),
    );
    return new Response("Expected JSON", { status: 400 });
  });
  const front = await listen(t, app, origin);
  const refused = await send(front, "/send", {
    method: "POST",
    headers: { cookie, origin, "content-type": "application/json" },
    body: Readable.from(Array.from({ length: 9 }, () => Buffer.alloc(MiB, " "))),
  });
  assert.equal(refused.statusCode, 413);
  assert.equal(await text(refused), "The request is too large");
  assert.equal(await ended.promise, "cut off");
});

test("an upload that is refused early gets the answer, from the backend or without one", {
  timeout: 20_000,
}, async (t) => {
  const { app, cookie } = await remote(t, () =>
    Response.json({ error: "Files can be at most 1 MB." }, { status: 413 }),
  );
  const front = await listen(t, app, origin);
  const upload = (to: number, headers: object) =>
    send(to, "/workspace/upload?path=big.bin", {
      method: "POST",
      headers: { origin, "content-length": String(20 * MiB), ...headers },
      body: Readable.from(Array.from({ length: 20 }, () => Buffer.alloc(MiB))),
    });
  const refused = await upload(front, { cookie });
  assert.equal(refused.statusCode, 413);
  assert.deepEqual(JSON.parse(await text(refused)), { error: "Files can be at most 1 MB." });

  const signedOut = await upload(front, {});
  assert.equal(signedOut.statusCode, 401);
  assert.equal(await text(signedOut), "Sign in again");

  // A port that was just given back, so nothing listens there.
  const reserved = await serve(0, () => new Response());
  const away = port(reserved);
  await new Promise((resolve) => reserved.close(resolve));
  const local = await listen(t, gateway(away));
  const host = `127.0.0.1:${local}`;
  const unavailable = await upload(local, { host, origin: `http://${host}` });
  assert.equal(unavailable.statusCode, 503);
  assert.equal(await text(unavailable), "Zorro backend unavailable");
});

test("a client that leaves stops its request at the backend", { timeout: 10_000 }, async (t) => {
  const started = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  const { app, cookie } = await remote(t, (request) => {
    request.signal.addEventListener("abort", () => stopped.resolve());
    started.resolve();
    return new Promise(() => {});
  });
  const front = await listen(t, app, origin);
  const leaving = httpRequest({
    host: "127.0.0.1",
    port: front,
    path: "/history",
    headers: { host: new URL(origin).host, cookie },
    agent: false,
  });
  leaving.on("error", () => {});
  leaving.end();
  await started.promise;
  leaving.destroy();
  await stopped.promise;
});

test("a backend that dies in the middle of an answer does not make it look complete", {
  timeout: 10_000,
}, async (t) => {
  t.mock.method(console, "error", () => {});
  const failing = Promise.withResolvers<void>();
  const { app, cookie } = await remote(
    t,
    () =>
      new Response(
        new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(new TextEncoder().encode("half of it"));
            await failing.promise;
            controller.error(new Error("The disk is gone"));
          },
        }),
      ),
  );
  const front = await listen(t, app, origin);
  const response = await send(front, "/file", { headers: { cookie } });
  const chunks = response[Symbol.asyncIterator]();
  assert.equal(String((await chunks.next()).value), "half of it");
  failing.resolve();
  await assert.rejects(chunks.next());
});

test("only safe headers cross the gateway, in either direction", async (t) => {
  const { call, cookie } = await remote(t, (request) =>
    Response.json(Object.fromEntries(request.headers), {
      headers: { "set-cookie": "backend=1", "www-authenticate": "Basic", "x-kept": "yes" },
    }),
  );
  const response = await call("/goals", {
    headers: {
      cookie,
      authorization: "Bearer test",
      "x-forwarded-for": "192.0.2.1",
      "x-forwarded-host": "example.org",
      forwarded: "for=192.0.2.1",
      accept: "application/json",
    },
  });
  assert.equal(response.headers.get("set-cookie"), null);
  assert.equal(response.headers.get("www-authenticate"), null);
  assert.equal(response.headers.get("x-kept"), "yes");
  const received = await response.json();
  assert.equal(received.accept, "application/json");
  for (const name of ["cookie", "authorization", "x-forwarded-for", "x-forwarded-host", "forwarded"])
    assert.equal(received[name], undefined, name);
});

test("redirects are passed on, never followed, and hide the backend address", async (t) => {
  let location = "";
  let requests = 0;
  const { backend, call, cookie } = await remote(t, () => {
    requests++;
    return new Response(null, { status: 302, headers: { location } });
  });
  const internal = `http://127.0.0.1:${backend}`;
  for (const [from, to] of [
    ["/desk?tab=settings#top", `${origin}/desk?tab=settings#top`],
    [`${internal}/desk`, `${origin}/desk`],
    [`${internal}//example.org/`, `${origin}//example.org/`],
    ["https://connect.example.com/start?state=1", "https://connect.example.com/start?state=1"],
  ] as const) {
    location = from;
    const before = requests;
    const response = await call("/connect", { headers: { cookie } });
    assert.equal(response.status, 302);
    assert.equal(response.headers.get("location"), to);
    assert.equal(requests, before + 1);
  }
});

test("failures are logged without query strings and credentials", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const server = await listen(t, () => {
    const sent = { authorization: "Bearer hidden-token", cookie: "a=hidden-a; b=hidden-b" };
    throw new Error("Could not load https://example.com/token?code=hidden-code", {
      cause: Object.assign(new Error("GET /return?state=hidden-state with Basic hidden-basic"), { sent }),
    });
  });
  const response = await fetch(`http://127.0.0.1:${server}/return?code=hidden-code`);
  assert.equal(response.status, 500);
  assert.equal(await response.text(), "Something went wrong");
  assert.equal(log.mock.callCount(), 1);
  const line = log.mock.calls[0]!.arguments.join(" ");
  assert.match(line, /^GET \/return: /);
  assert.match(line, /Could not load/);
  assert.doesNotMatch(line, /hidden/);
});
