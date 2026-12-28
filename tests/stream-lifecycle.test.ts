/** That open answers end with their client, session or server, also after a garbage collection. All over loopback. */
import assert from "node:assert/strict";
import { once } from "node:events";
import {
  request as httpRequest,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type Server,
} from "node:http";
import { connect } from "node:net";
import { text } from "node:stream/consumers";
import { type TestContext, test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { gateway } from "../app/gateway.ts";
import { type Limits, serve } from "../src/server.ts";

const KiB = 1024;
const TYPES = ["text/event-stream", "application/octet-stream"];
const HELLO = "data: hello\n\n";

type Handler = (request: Request) => Response | Promise<Response>;

setFlagsFromString("--expose-gc");
const gc: () => void = runInNewContext("gc");

/** Collects what nothing refers to any more, and makes sure that it did. */
async function collect() {
  const canary = new WeakRef({});
  for (let round = 0; round < 5; round++) {
    await turn();
    gc();
  }
  assert.equal(canary.deref(), undefined, "nothing was garbage collected");
}

async function listen(t: TestContext, handler: Handler, publicOrigin?: string, limits?: Partial<Limits>) {
  const server = await serve(0, handler, publicOrigin, limits);
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return { server, port: address.port };
}

/** Closes without cutting anything off, so it only ends when no connection is left open. */
const shut = (server: Server) =>
  new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });

function open(port: number, method = "GET", headers: OutgoingHttpHeaders = {}) {
  const request = httpRequest({ host: "127.0.0.1", port, path: "/file", method, headers, agent: false });
  // Most of these are cut off. What the test waits for tells about it.
  request.on("error", () => {});
  return request;
}

async function get(port: number, method?: string, headers?: OutgoingHttpHeaders) {
  const request = open(port, method, headers);
  request.end();
  const [response] = (await once(request, "response")) as [IncomingMessage];
  response.on("error", () => {});
  return response;
}

/**
 * An answer that says hello and then nothing, without an end. It is given only the signal, because holding the request
 * here would hide that the server has lost it.
 */
function quiet() {
  const started = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  return {
    started: started.promise,
    aborted: aborted.promise,
    cancelled: cancelled.promise,
    watch(signal: AbortSignal) {
      signal.addEventListener("abort", () => aborted.resolve());
      started.resolve();
    },
    answer: (type: string, headers: Record<string, string> = {}) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start: (controller) => controller.enqueue(new TextEncoder().encode(HELLO)),
          cancel: () => cancelled.resolve(),
        }),
        { headers: { "content-type": type, ...headers } },
      ),
  };
}

for (const type of TYPES)
  test(`a client that leaves an open ${type} stops it after a garbage collection`, {
    timeout: 10_000,
  }, async (t) => {
    const source = quiet();
    const { server, port } = await listen(t, (request) => {
      source.watch(request.signal);
      return source.answer(type);
    });
    const response = await get(port);
    const chunks = response[Symbol.asyncIterator]();
    assert.equal(String((await chunks.next()).value), HELLO);
    await collect();
    response.destroy();
    await Promise.all([source.aborted, source.cancelled]);
    await shut(server);
  });

for (const type of TYPES)
  for (const end of ["the session ends", "the client leaves", "the app stops"])
    test(`an open ${type} ends behind the gateway when ${end}, after a garbage collection`, {
      timeout: 10_000,
    }, async (t) => {
      const origin = "https://zorro.example.com";
      const key = "test-access-key-".repeat(3);
      const source = quiet();
      const backend = await listen(t, (request) => {
        source.watch(request.signal);
        return source.answer(type);
      });
      const app = gateway(backend.port, origin, key);
      const front = await listen(t, app, origin);
      const login = await app(
        new Request(`${origin}/session`, { method: "POST", headers: { origin }, body: `key=${key}` }),
      );
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!;

      const response = await get(front.port, "GET", { host: new URL(origin).host, cookie });
      assert.equal(response.statusCode, 200);
      const chunks = response[Symbol.asyncIterator]();
      assert.equal(String((await chunks.next()).value), HELLO);
      await collect();

      if (end === "the client leaves") response.destroy();
      else {
        const cut = assert.rejects(chunks.next());
        if (end === "the app stops") front.server.closeAllConnections();
        else await app(new Request(`${origin}/logout`, { method: "POST", headers: { origin, cookie } }));
        await cut;
      }
      await Promise.all([source.aborted, source.cancelled]);
      await Promise.all([shut(front.server), shut(backend.server)]);
    });

test("a refused body stops its handler after a garbage collection, and the late answer is discarded", {
  timeout: 10_000,
}, async (t) => {
  const source = quiet();
  const late = Promise.withResolvers<Response>();
  const { server, port } = await listen(
    t,
    (request) => {
      source.watch(request.signal);
      return late.promise;
    },
    undefined,
    { body: KiB },
  );
  const request = open(port, "POST");
  const answered = once(request, "response") as Promise<[IncomingMessage]>;
  request.write("the beginning");
  await source.started;
  await collect();
  request.end(Buffer.alloc(KiB));
  const [response] = await answered;
  assert.equal(response.statusCode, 413);
  assert.equal(await text(response), "The request is too large");
  await source.aborted;
  late.resolve(source.answer("text/event-stream"));
  await source.cancelled;
  await shut(server);
});

test("an answer to HEAD ends with its headers and cancels its content", { timeout: 10_000 }, async (t) => {
  for (const type of TYPES) {
    const source = quiet();
    const { server, port } = await listen(t, (request) => {
      source.watch(request.signal);
      return source.answer(type, { "content-length": "1000" });
    });
    const response = await get(port, "HEAD");
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers["content-type"], type);
    assert.equal(response.headers["content-length"], "1000");
    assert.equal(await text(response), "");
    await Promise.all([source.aborted, source.cancelled]);
    await shut(server);
  }
});

test("a client that leaves also stops the answers that wait behind an open one", {
  timeout: 10_000,
}, async (t) => {
  const sources = [quiet(), quiet()];
  const { server, port } = await listen(t, (request) => {
    const source = sources[Number(new URL(request.url).pathname.slice(1))]!;
    source.watch(request.signal);
    return source.answer("text/event-stream");
  });
  const socket = connect(port, "127.0.0.1");
  socket.on("error", () => {});
  for (const index of sources.keys())
    socket.write(`GET /${index} HTTP/1.1\r\nhost: 127.0.0.1:${port}\r\n\r\n`);
  await Promise.all(sources.map(({ started }) => started));
  await collect();
  socket.destroy();
  await Promise.all(sources.flatMap(({ aborted, cancelled }) => [aborted, cancelled]));
  await shut(server);
});
