/** What `serve` does with requests that are too large, too slow, cut off or left unread. All of it over loopback. */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { createReadStream, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { Agent, type ClientRequest, request as httpRequest, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { type Limits, serve } from "../src/server.ts";

const KiB = 1024;
const MiB = 1024 * KiB;

type Handler = (request: Request) => Response | Promise<Response>;

async function listen(t: TestContext, handler: Handler, limits?: Partial<Limits>) {
  const server = await serve(0, handler, undefined, limits);
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return address.port;
}

/** A request whose body the test sends itself. Without a content-length it is chunked. */
function open(port: number, path = "/", given: object = {}, method = "POST", agent: Agent | false = false) {
  // As browsers and proxies do. Without it, Node asks the server to close the connection right after the answer.
  const headers = { connection: "keep-alive", ...given };
  const request = httpRequest({ host: "127.0.0.1", port, path, method, headers, agent });
  // Some of these end in the middle. What the test waits for tells about it.
  request.on("error", () => {});
  return request;
}

async function answer(request: ClientRequest) {
  const [response] = (await once(request, "response")) as [IncomingMessage];
  return { status: response.statusCode, headers: response.headers, text: await text(response) };
}

async function post(port: number, path: string, body: Buffer | string, headers: object = {}) {
  const request = open(port, path, headers);
  request.end(body);
  return answer(request);
}

/** Like the routes of the plugins: a body that cannot be read is a bad request. */
const readsJson: Handler = async (request) => {
  const body = await request.json().catch(() => undefined);
  return body === undefined ? new Response("Expected JSON", { status: 400 }) : Response.json(body);
};

const measures: Handler = async (request) => new Response(String((await request.arrayBuffer()).byteLength));

test("a declared body over the limit is refused before the handler sees it", {
  timeout: 10_000,
}, async (t) => {
  let handled = 0;
  const port = await listen(
    t,
    (request) => {
      handled++;
      return measures(request);
    },
    { body: KiB, upload: 4 * KiB },
  );
  const refused = await post(port, "/send", Buffer.alloc(KiB + 1));
  assert.equal(refused.status, 413);
  assert.equal(refused.text, "The request is too large");
  assert.equal(refused.headers["x-content-type-options"], "nosniff");
  assert.equal(refused.headers["cache-control"], "no-store");
  assert.equal((await post(port, "/media/upload?name=x", Buffer.alloc(4 * KiB + 1))).status, 413);
  assert.equal(handled, 0);

  // The limits themselves are allowed. The path decides which applies, not the type of the file or the query.
  assert.equal((await post(port, "/send", Buffer.alloc(KiB))).text, String(KiB));
  const json = { "content-type": "application/json" };
  assert.equal((await post(port, "/media/upload?name=x", Buffer.alloc(4 * KiB), json)).text, String(4 * KiB));
  assert.equal((await post(port, "/send?to=/upload", Buffer.alloc(2 * KiB))).status, 413);
});

test("a chunked body is refused when it passes the limit, whatever the handler answers", {
  timeout: 10_000,
}, async (t) => {
  const signals: AbortSignal[] = [];
  const port = await listen(
    t,
    (request) => {
      signals.push(request.signal);
      return readsJson(request);
    },
    { body: 100 * KiB },
  );
  const request = open(port);
  const answered = answer(request);
  for (let sent = 0; sent < 150; sent += 10) request.write(Buffer.alloc(10 * KiB, " "));
  request.end();
  const refused = await answered;
  assert.equal(refused.status, 413);
  assert.equal(refused.text, "The request is too large");
  assert.equal(signals[0]!.aborted, true);

  assert.deepEqual(JSON.parse((await post(port, "/", '{"fits":true}')).text), { fits: true });
});

test("the default limits let the largest body of every route through", { timeout: 60_000 }, async (t) => {
  const port = await listen(t, async (request) => {
    const reader = request.body!.getReader();
    let size = 0;
    for (let part = await reader.read(); !part.done; part = await reader.read())
      size += part.value.byteLength;
    return new Response(String(size));
  });
  for (const [path, size] of [
    ["/library/save", 6 * MiB + 64 * KiB],
    ["/spaces/save", 6 * MiB + 64 * KiB],
    ["/computer/import", 4 * MiB],
    ["/library/upload?name=a.pdf", 50 * MiB],
    ["/workspace/upload?path=a.zip", 100 * MiB],
    ["/media/upload?name=a.m4a&type=audio%2Fmp4", 200 * MiB],
  ] as const)
    assert.equal((await post(port, path, Buffer.alloc(size))).text, String(size), path);
  assert.equal((await post(port, "/library/save", Buffer.alloc(9 * MiB))).status, 413);
});

test("a body that stops arriving ends with 408", { timeout: 10_000 }, async (t) => {
  const port = await listen(t, readsJson, { idleTime: 100 });
  for (const path of ["/send", "/media/upload"]) {
    const request = open(port, path);
    const answered = answer(request);
    request.write('{"text":');
    const refused = await answered;
    assert.equal(refused.status, 408, path);
    assert.equal(refused.headers.connection, "close", path);
  }
});

test("a body that trickles in has a time limit, but an upload may take longer", {
  timeout: 10_000,
}, async (t) => {
  const port = await listen(t, measures, { bodyTime: 250, idleTime: 5_000 });
  const trickle = async (path: string) => {
    const request = open(port, path);
    const answered = answer(request);
    for (let sent = 0; sent < 10; sent++) {
      if (!request.destroyed) request.write("x");
      await delay(50);
    }
    request.end();
    return answered;
  };
  const [message, upload] = await Promise.all([trickle("/send"), trickle("/media/upload")]);
  assert.equal(message.status, 408);
  assert.deepEqual([upload.status, upload.text], [200, "10"]);
});

test("a handler that is slow to read does not count against the client", { timeout: 10_000 }, async (t) => {
  const port = await listen(
    t,
    async (request) => {
      await delay(500);
      return measures(request);
    },
    { idleTime: 100 },
  );
  assert.equal((await post(port, "/media/upload", Buffer.alloc(5 * MiB))).text, String(5 * MiB));
});

test("a handler can turn a body away, and the client still sees why", { timeout: 10_000 }, async (t) => {
  const port = await listen(t, async (request) => {
    if (new URL(request.url).pathname === "/cancelled") {
      const reader = request.body!.getReader();
      await reader.read();
      await reader.cancel();
    }
    return Response.json({ error: "Not this one." }, { status: 422 });
  });
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  const sockets = new Set<unknown>();
  for (const path of ["/cancelled", "/unread", "/unread"]) {
    const request = open(port, path, {}, "POST", agent);
    request.once("socket", (socket) => sockets.add(socket));
    const answered = answer(request);
    await pipeline(Readable.from(Array.from({ length: 5 }, () => Buffer.alloc(MiB))), request);
    const refused = await answered;
    assert.equal(refused.status, 422, path);
    assert.deepEqual(JSON.parse(refused.text), { error: "Not this one." });
  }
  // The rest was read each time, so the connection was good for the next request.
  assert.equal(sockets.size, 1);
});

test("a file that is refused is sent to its end, and then the answer comes", {
  timeout: 20_000,
}, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "zorro-limits-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const file = join(home, "film.mp4");
  writeFileSync(file, Buffer.alloc(20 * MiB, 1));
  const port = await listen(t, (request) =>
    Response.json({ error: "No." }, { status: Number(new URL(request.url).searchParams.get("status")) }),
  );
  for (const status of [401, 413, 503]) {
    const request = open(port, `/media/upload?status=${status}`);
    const answered = answer(request);
    await pipeline(createReadStream(file), request);
    const refused = await answered;
    assert.deepEqual([refused.status, JSON.parse(refused.text)], [status, { error: "No." }]);
    assert.notEqual(refused.headers.connection, "close");
  }
  const fetched = await fetch(`http://127.0.0.1:${port}/media/upload?status=413`, {
    method: "POST",
    body: new Uint8Array(readFileSync(file)),
  });
  assert.deepEqual([fetched.status, await fetched.json()], [413, { error: "No." }]);
});

test("a client that waits for its answer before it sends more gets it", { timeout: 10_000 }, async (t) => {
  const port = await listen(
    t,
    (request) =>
      new URL(request.url).pathname === "/sized"
        ? new Response("sized", { status: 422, headers: { "content-length": "5" } })
        : new Response("plain", { status: 422 }),
    { answerTime: 100 },
  );
  for (const path of ["/plain", "/sized"]) {
    const request = open(port, path, { "content-length": 100 });
    const closed = once(request, "close");
    const answered = answer(request);
    request.write("the beginning");
    const refused = await answered;
    assert.deepEqual([refused.status, `/${refused.text}`], [422, path]);
    assert.equal(refused.headers.connection, "close");
    await closed;
  }
});

test("a body without an end is cut off after the answer", { timeout: 10_000 }, async (t) => {
  const port = await listen(t, () => new Response("done"), { body: MiB });
  const endless = Readable.from(
    (function* () {
      while (true) yield Buffer.alloc(64 * KiB);
    })(),
  );
  const request = open(port);
  const [response] = await Promise.all([answer(request), assert.rejects(pipeline(endless, request))]);
  assert.deepEqual([response.status, response.text], [200, "done"]);
});

test("a client that leaves in the middle of a body stops the handler", { timeout: 10_000 }, async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const started = Promise.withResolvers<void>();
  const ended = Promise.withResolvers<{ error: unknown; aborted: boolean }>();
  const port = await listen(t, async (request) => {
    const reader = request.body!.getReader();
    await reader.read();
    started.resolve();
    const error = await reader.read().then(
      () => undefined,
      (reason) => reason,
    );
    ended.resolve({ error, aborted: request.signal.aborted });
    throw error;
  });
  const request = open(port, "/media/upload", { "content-length": 100 });
  request.write("the beginning");
  await started.promise;
  request.destroy();
  const { error, aborted } = await ended.promise;
  assert.match(String(error), /cut off/);
  assert.equal(aborted, true);
  await delay(20);
  assert.equal(log.mock.callCount(), 0);
});

test("requests for another host are refused without waiting for their body", {
  timeout: 10_000,
}, async (t) => {
  let handled = 0;
  const port = await listen(t, () => {
    handled++;
    return new Response();
  });
  for (const headers of [
    { host: "example.org" },
    { host: `127.0.0.1.example.org:${port}` },
    { origin: "https://example.org" },
    { origin: "null" },
    { origin: `https://127.0.0.1:${port}` },
  ]) {
    const request = open(port, "/send", { ...headers, "content-length": 100 });
    const answered = answer(request);
    request.flushHeaders();
    const refused = await answered;
    assert.equal(refused.status, 403, JSON.stringify(headers));
    assert.equal(refused.headers["x-content-type-options"], "nosniff");
    request.destroy();
  }
  assert.equal(handled, 0);
});

test("a signed delivery arrives byte for byte, without an Origin", { timeout: 10_000 }, async (t) => {
  const secret = "synthetic-signing-secret";
  const sign = (body: Uint8Array | string) => createHmac("sha256", secret).update(body).digest("base64");
  const port = await listen(t, async (request) => {
    const body = new Uint8Array(await request.arrayBuffer());
    const valid = request.headers.get("webhook-signature") === `v1,${sign(body)}`;
    return Response.json({ valid, id: request.headers.get("webhook-id") }, { status: valid ? 200 : 401 });
  });
  // Spaces, escapes and accents that parsing and writing again would change.
  const body = '{ "b": 1.0,\r\n  "a": "\\u00e9 é" }\n';
  const headers = {
    "content-type": "application/json",
    "webhook-id": "msg-1",
    "webhook-signature": `v1,${sign(body)}`,
  };
  const delivered = await post(port, "/triggers", body, headers);
  assert.deepEqual([delivered.status, JSON.parse(delivered.text)], [200, { valid: true, id: "msg-1" }]);
  assert.equal((await post(port, "/triggers", body.trim(), headers)).status, 401);
});

test("an event stream opens before its first event and ends when the client leaves", {
  timeout: 10_000,
}, async (t) => {
  const cancelled = Promise.withResolvers<void>();
  const signals: AbortSignal[] = [];
  const port = await listen(t, (request) => {
    signals.push(request.signal);
    // It says nothing and does not watch the signal, so only its cancellation can end it.
    const silent = new ReadableStream<Uint8Array>({ cancel: () => cancelled.resolve() });
    return new Response(silent, { headers: { "content-type": "text/event-stream" } });
  });
  const request = open(port, "/events", {}, "GET");
  request.end();
  const [response] = (await once(request, "response")) as [IncomingMessage];
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers["content-type"], "text/event-stream");
  assert.equal(signals[0]!.aborted, false);
  request.destroy();
  await cancelled.promise;
  assert.equal(signals[0]!.aborted, true);
});

test("a client that takes no more events is cut off, but a quiet stream and a paused download are not", {
  timeout: 20_000,
}, async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const cancelled = Promise.withResolvers<void>();
  const size = 64 * MiB;
  const port = await listen(
    t,
    (request) => {
      const { pathname } = new URL(request.url);
      const events = { headers: { "content-type": "text/event-stream" } };
      if (pathname === "/quiet")
        return new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              await delay(500);
              controller.enqueue(new TextEncoder().encode("data: late\n\n"));
              controller.close();
            },
          }),
          events,
        );
      let left = size / MiB;
      const flood = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (pathname === "/file" && left-- === 0) controller.close();
          else controller.enqueue(new Uint8Array(MiB));
        },
        cancel: () => cancelled.resolve(),
      });
      return pathname === "/file"
        ? new Response(flood, {
            headers: { "content-type": "application/pdf", "content-length": String(size) },
          })
        : new Response(flood, events);
    },
    { eventTime: 200 },
  );
  const get = async (path: string) => {
    const request = open(port, path, {}, "GET");
    request.end();
    const [response] = (await once(request, "response")) as [IncomingMessage];
    return response;
  };

  // Nothing reads this one.
  const stalled = await get("/flood");
  stalled.on("error", () => {});
  await cancelled.promise;

  assert.equal(await text(await get("/quiet")), "data: late\n\n");

  const paused = await get("/file");
  await delay(500);
  let received = 0;
  for await (const chunk of paused) received += chunk.length;
  assert.equal(received, size);
  assert.equal(log.mock.callCount(), 0);
});
