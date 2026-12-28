import assert from "node:assert/strict";
import type { Server } from "node:http";
import { test } from "node:test";
import { gateway } from "../app/gateway.ts";
import { serve } from "../src/server.ts";

function port(server: Server) {
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return address.port;
}
async function stop(server: Server) {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}
test("the app streams events, forwards JSON and can restart separately from the backend", async (t) => {
  const backend = await serve(0, async (req) =>
    req.method === "POST"
      ? Response.json(await req.json())
      : new Response("data: hello\n\n", { headers: { "content-type": "text/event-stream" } }),
  );
  t.after(() => stop(backend));
  const app = await serve(0, gateway(port(backend)));
  const url = `http://127.0.0.1:${port(app)}`;
  try {
    assert.match(await (await fetch(url)).text(), /Zorro/);
    assert.equal(await (await fetch(`${url}/events`)).text(), "data: hello\n\n");
    const reply = await fetch(`${url}/send`, { method: "POST", body: JSON.stringify({ text: "test" }) });
    assert.deepEqual(await reply.json(), { text: "test" });
  } finally {
    await stop(app);
  }
  assert.equal(backend.listening, true);
  const next = await serve(0, gateway(port(backend)));
  try {
    assert.equal(await (await fetch(`http://127.0.0.1:${port(next)}/events`)).text(), "data: hello\n\n");
  } finally {
    await stop(next);
  }
});
test("remote gateway requires an exact HTTPS origin, key and live cookie", async (t) => {
  const origin = "https://zorro.example.com";
  const key = crypto.randomUUID();
  assert.throws(() => gateway(7800, origin));
  assert.throws(() => gateway(7800, "http://example.com", key));
  const backend = await serve(0, (req) =>
    Response.json({ cookie: req.headers.get("cookie"), auth: req.headers.get("authorization") }),
  );
  t.after(() => stop(backend));
  const app = gateway(port(backend), origin, key);
  const call = (path: string, init?: RequestInit) => app(new Request(origin + path, init));
  assert.equal((await call("/events")).status, 401);
  assert.equal((await call("/session", { method: "POST", body: `key=${key}` })).status, 403);
  const login = await call("/session", { method: "POST", headers: { origin }, body: `key=${key}` });
  assert.equal(login.status, 303);
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  assert.ok(cookie.startsWith("__Host-zorro="));
  const headers = { cookie, origin, authorization: "not-forwarded" };
  assert.deepEqual(await (await call("/goals", { headers })).json(), { cookie: null, auth: null });
  assert.equal(
    (await call("/actions/decide", { method: "POST", headers: { cookie, origin: "https://example.org" } }))
      .status,
    403,
  );
  await call("/logout", { method: "POST", headers });
  assert.equal((await call("/goals", { headers })).status, 401);
});
