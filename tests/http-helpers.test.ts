import assert from "node:assert/strict";
import { test } from "node:test";
import { readBytes, readJson, readJsonObject, sendJson, sendPrivateJson } from "../src/http.ts";
import { serve } from "../src/server.ts";

const JSON_TYPE = { "content-type": "application/json" };
const encode = (text: string) => new TextEncoder().encode(text);

/** A body that arrives in these pieces, and whether the rest was cancelled. */
function pieces(...chunks: Uint8Array[]) {
  const seen = { cancelled: false, pulled: 0 };
  const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller) {
      const chunk = chunks[seen.pulled++];
      if (chunk) controller.enqueue(new Uint8Array(chunk));
      else controller.close();
    },
    cancel() {
      seen.cancelled = true;
    },
  });
  return { stream, seen };
}

test("bytes come back unchanged, however they are split", async () => {
  const bytes = Uint8Array.from({ length: 1000 }, (_, i) => i % 256);
  const { stream, seen } = pieces(bytes.subarray(0, 1), bytes.subarray(1, 700), bytes.subarray(700));
  const response = new Response(stream);
  const read = await readBytes(response, 1000);
  assert.ok("bytes" in read);
  assert.deepEqual(new Uint8Array(read.bytes), bytes);
  assert.equal(seen.cancelled, false);
  assert.equal(response.body?.locked, false);
});

test("an empty body is not a missing one", async () => {
  assert.deepEqual(await readBytes(new Response(null), 10), { problem: "missing" });
  const read = await readBytes(new Response(pieces().stream), 10);
  assert.ok("bytes" in read);
  assert.equal(read.bytes.length, 0);
});

test("the limit counts what arrives, and the rest is cancelled", async () => {
  const chunk = new Uint8Array(4);
  const exact = await readBytes(new Response(pieces(chunk, chunk).stream), 8);
  assert.ok("bytes" in exact);
  assert.equal(exact.bytes.length, 8);

  const many = pieces(...Array.from({ length: 1000 }, () => chunk));
  // The declared length is wrong on purpose.
  const response = new Response(many.stream, { headers: { "content-length": "1" } });
  assert.deepEqual(await readBytes(response, 7), { problem: "too-large" });
  assert.equal(many.seen.cancelled, true);
  assert.ok(many.seen.pulled < 10, `${many.seen.pulled} pieces were asked for`);
  assert.equal(response.body?.locked, false);
});

test("a source that never finishes cancelling does not hold up the answer", { timeout: 5_000 }, async () => {
  const stream = new ReadableStream({
    start: (controller) => controller.enqueue(new Uint8Array(20)),
    cancel: () => new Promise<void>(() => {}),
  });
  assert.deepEqual(await readBytes(new Response(stream), 10), { problem: "too-large" });
});

test("the signal stops a body that stalls, before or during the reading", { timeout: 5_000 }, async () => {
  for (const early of [true, false]) {
    let cancelled = false;
    const stream = new ReadableStream({
      start: (controller) => controller.enqueue(encode("{")),
      cancel: () => {
        cancelled = true;
      },
    });
    const response = new Response(stream, { headers: JSON_TYPE });
    const stop = new AbortController();
    if (early) stop.abort();
    const reading = readJsonObject(response, 100, { signal: stop.signal });
    if (!early) setTimeout(() => stop.abort(), 10);
    assert.deepEqual(await reading, { problem: "aborted" });
    assert.equal(cancelled, true);
    assert.equal(response.body?.locked, false);
  }
});

test("a signal that fires after the reading changes nothing", async () => {
  const stop = new AbortController();
  const read = await readBytes(new Response("done"), 10, { signal: stop.signal });
  stop.abort();
  assert.ok("bytes" in read);
  assert.equal(read.bytes.toString(), "done");
});

test("a stream that fails is broken, not empty", async () => {
  const failing = () => {
    let sent = false;
    return new ReadableStream({
      pull(controller) {
        if (sent) controller.error(new Error("connection lost"));
        else controller.enqueue(encode('{"a":1}'));
        sent = true;
      },
    });
  };
  assert.deepEqual(await readBytes(new Response(failing()), 100), { problem: "broken" });
  const response = new Response(failing(), { headers: JSON_TYPE });
  assert.equal(await readJson(response, 100), undefined);
});

test("JSON is read across pieces that split a character", async () => {
  const bytes = encode('{"name":"Zoë 🦊"}');
  const single = Array.from(bytes, (_, i) => bytes.subarray(i, i + 1));
  const response = new Response(pieces(...single).stream, { headers: JSON_TYPE });
  assert.deepEqual(await readJson(response, bytes.length), { name: "Zoë 🦊" });
});

test("each problem with JSON has its own reason, and readJson gives undefined for all of them", async () => {
  const typed =
    (body: string | null, type = "application/json") =>
    () =>
      new Response(body, { headers: { "content-type": type } });
  const cases = [
    [typed("{}", "text/plain"), "wrong-type"],
    [typed("{}", "application/problem+json"), "wrong-type"],
    [() => new Response(encode("{}")), "wrong-type"],
    [typed(null), "missing"],
    [typed(`{"a":"${"x".repeat(50)}"}`), "too-large"],
    [typed(""), "invalid"],
    [typed("{"), "invalid"],
    [typed("null"), "invalid"],
    [typed("[1]"), "invalid"],
    [typed('"text"'), "invalid"],
  ] as const;
  for (const [make, problem] of cases) {
    assert.deepEqual(await readJsonObject(make(), 20), { problem });
    assert.equal(await readJson(make(), 20), undefined, problem);
  }
  for (const type of ["application/json", "Application/JSON; charset=utf-8", " application/json ;x=y"])
    assert.deepEqual(await readJson(typed('{"a":1}', type)(), 20), { a: 1 }, type);
});

test("any type and strict UTF-8 are only on when asked for", async () => {
  const bad = Uint8Array.from([...encode('{"a":"'), 0xff, ...encode('"}')]);
  const make = () => new Response(bad, { headers: JSON_TYPE });
  assert.deepEqual(await readJson(make(), 100), { a: "\ufffd" });
  assert.deepEqual(await readJsonObject(make(), 100, { strict: true }), { problem: "invalid" });

  const untyped = () => new Response(encode('{"a":1}'));
  assert.deepEqual(await readJsonObject(untyped(), 100), { problem: "wrong-type" });
  assert.deepEqual(await readJsonObject(untyped(), 100, { anyType: true }), { body: { a: 1 } });
});

test("JSON answers keep their status and headers", async () => {
  const plain = sendJson({ a: 1 });
  assert.equal(plain.status, 200);
  assert.deepEqual(Object.fromEntries(plain.headers), { ...JSON_TYPE, "cache-control": "no-store" });
  assert.deepEqual(await plain.json(), { a: 1 });

  const secret = sendPrivateJson({ error: "No." }, 404);
  assert.equal(secret.status, 404);
  assert.deepEqual(Object.fromEntries(secret.headers), {
    ...JSON_TYPE,
    "cache-control": "no-store",
    "cross-origin-resource-policy": "same-origin",
    "referrer-policy": "same-origin",
    "x-content-type-options": "nosniff",
  });
  assert.deepEqual(await secret.json(), { error: "No." });
});

test("a server reads binary and streamed requests up to the limit", { timeout: 10_000 }, async (t) => {
  const limit = 200_000;
  const server = await serve(0, async (request) => {
    const read = await readBytes(request, limit);
    return "bytes" in read ? new Response(new Uint8Array(read.bytes)) : sendJson(read, 413);
  });
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}/`;

  const bytes = Uint8Array.from({ length: limit }, (_, i) => (i * 7) % 256);
  const whole = await fetch(url, { method: "POST", body: bytes });
  assert.equal(whole.status, 200);
  assert.deepEqual(new Uint8Array(await whole.arrayBuffer()), bytes);

  // Sent in pieces, a request declares no length.
  const { stream } = pieces(bytes.subarray(0, 90_000), bytes.subarray(90_000));
  const streamed = { method: "POST", body: stream, duplex: "half" };
  const answer = await fetch(new Request(url, streamed));
  assert.equal(answer.status, 200);
  assert.deepEqual(new Uint8Array(await answer.arrayBuffer()), bytes);

  const over = await fetch(url, { method: "POST", body: new Uint8Array(limit + 1) });
  assert.equal(over.status, 413);
  assert.deepEqual(await over.json(), { problem: "too-large" });
});
