import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { request as httpRequest, type IncomingMessage, type Server } from "node:http";
import { type TestContext, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { gateway } from "../app/gateway.ts";
import { deviceLabel, FAILURE_WINDOW, LIFETIME, MAX_FAILURES, MAX_SESSIONS } from "../app/sessions.ts";
import { serve } from "../src/server.ts";

const origin = "https://zorro.example.com";
const key = "test-access-key-".repeat(3);
const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/141.0.7390.55 Safari/537.36";
const PHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 Version/19.0 Mobile/15E148 Safari/604.1";

type Handler = (request: Request) => Response | Promise<Response>;
interface Device {
  id: string;
  label: string;
  current: boolean;
  signedIn: number;
  lastRequest: number;
  expires: number;
}

async function listen(t: TestContext, handler: Handler, publicOrigin?: string) {
  const server: Server = await serve(0, handler, publicOrigin);
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return address.port;
}

/** A remote gateway, and what a browser with a given cookie does there. */
async function remote(t: TestContext, handler: Handler = () => new Response("ok")) {
  const app = gateway(await listen(t, handler), origin, key);
  const call = (path: string, init?: RequestInit) => app(new Request(origin + path, init));
  const submit = (submitted: string, headers: Record<string, string> = {}) =>
    call("/session", { method: "POST", headers: { origin, ...headers }, body: `key=${submitted}` });
  const signIn = async (userAgent = MAC) => {
    const response = await submit(key, { "user-agent": userAgent });
    assert.equal(response.status, 303);
    return response.headers.get("set-cookie")!.split(";")[0]!;
  };
  const get = (path: string, cookie: string) => call(path, { headers: { cookie } });
  const devices = async (cookie: string): Promise<Device[]> => {
    const response = await get("/devices/data", cookie);
    assert.equal(response.status, 200);
    return (await response.json()).devices;
  };
  const revoke = (cookie: string, body: unknown, headers: Record<string, string> = {}) =>
    call("/devices/revoke", {
      method: "POST",
      headers: { origin, cookie, ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  const status = async (cookie: string) => (await get("/goals", cookie)).status;
  return { app, call, submit, signIn, get, devices, revoke, status };
}

/** A backend whose every answer starts and then stays open. */
function endless(headers: Record<string, string> = {}) {
  // Kept, because the signal of a request that is garbage collected never fires.
  const requests: Request[] = [];
  const handler = (request: Request) => {
    requests.push(request);
    const type = request.url.endsWith("/events") ? "text/event-stream" : "application/octet-stream";
    return new Response(
      new ReadableStream<Uint8Array>({
        start: (controller) => controller.enqueue(new TextEncoder().encode("data: hello\n\n")),
      }),
      { headers: { "content-type": type, ...headers } },
    );
  };
  /** Resolves once the connections of all requests so far are closed. */
  const stopped = () =>
    Promise.all(requests.map(({ signal }) => (signal.aborted ? undefined : once(signal, "abort"))));
  return { handler, requests, stopped };
}

/** Opens a path over a real connection and waits for the start of the answer. */
async function connect(port: number, path: string, cookie: string) {
  const outgoing = httpRequest({
    host: "127.0.0.1",
    port,
    path,
    headers: { host: new URL(origin).host, cookie },
    agent: false,
  });
  outgoing.end();
  const [response] = (await once(outgoing, "response")) as [IncomingMessage];
  outgoing.on("error", () => {});
  assert.equal(response.statusCode, 200);
  const chunks = response[Symbol.asyncIterator]();
  assert.equal(String((await chunks.next()).value), "data: hello\n\n");
  return { chunks, leave: () => outgoing.destroy() };
}

setFlagsFromString("--expose-gc");
const gc: () => void = runInNewContext("gc");
/** Frees everything that only an open stream's weak references still point to. */
async function collectGarbage() {
  for (let i = 0; i < 3; i++) {
    await setImmediate();
    gc();
  }
}

test("devices are listed, the current one first, without cookies or browser details", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const { signIn, get, devices } = await remote(t);
  const mac = await signIn(MAC);
  t.mock.timers.tick(1000);
  const phone = await signIn(PHONE);
  t.mock.timers.tick(1000);

  const response = await get("/devices/data", mac);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("cross-origin-resource-policy"), "same-origin");
  const text = await response.text();
  for (const secret of [mac, phone]) assert.ok(!text.includes(secret.split("=")[1]!));
  assert.doesNotMatch(text, /Mozilla|Chrome\/|10_15|19_0/);
  const listed = JSON.parse(text);
  assert.equal(listed.remote, true);
  assert.deepEqual(
    listed.devices.map(({ id, ...rest }: Device) => rest),
    [
      {
        label: "Chrome on Mac",
        current: true,
        signedIn: 1_800_000_000_000,
        lastRequest: 1_800_000_002_000,
        expires: 1_800_000_000_000 + LIFETIME,
      },
      {
        label: "Safari on iPhone",
        current: false,
        signedIn: 1_800_000_001_000,
        lastRequest: 1_800_000_001_000,
        expires: 1_800_000_001_000 + LIFETIME,
      },
    ],
  );
  const seen = await devices(phone);
  assert.deepEqual(
    seen.map(({ label, current }) => [label, current]),
    [
      ["Safari on iPhone", true],
      ["Chrome on Mac", false],
    ],
  );
  assert.deepEqual(new Set(seen.map(({ id }) => id)), new Set(listed.devices.map(({ id }: Device) => id)));
});

test("the same browser gets a new id with every sign-in", async (t) => {
  const { signIn, devices } = await remote(t);
  const ids = [(await devices(await signIn()))[0]!.id, (await devices(await signIn()))[0]!.id];
  assert.notEqual(ids[0], ids[1]);
});

test("labels come from a fixed list of words", () => {
  assert.equal(deviceLabel(MAC), "Chrome on Mac");
  assert.equal(deviceLabel(PHONE), "Safari on iPhone");
  assert.equal(deviceLabel("Mozilla/5.0 (Windows NT 10.0) Chrome/141.0 Edg/141.0"), "Edge on Windows");
  assert.equal(deviceLabel("(Linux; Android 16) Chrome/141.0 Mobile Safari/537.36"), "Chrome on Android");
  assert.equal(deviceLabel("Mozilla/5.0 (X11; Linux x86_64; rv:145.0) Firefox/145.0"), "Firefox on Linux");
  assert.equal(deviceLabel("<script>alert(1)</script>"), "Unknown browser on unknown system");
  assert.equal(deviceLabel(null), "Unknown browser on unknown system");
});

test("one, the other or all sessions can be ended", async (t) => {
  const { signIn, devices, revoke, status } = await remote(t);
  const [first, second, third] = [await signIn(), await signIn(PHONE), await signIn()];
  const phone = (await devices(first)).find(({ label }) => label === "Safari on iPhone")!;

  const one = await revoke(first, { id: phone.id, confirm: true });
  assert.equal(one.status, 200);
  assert.equal(one.headers.get("set-cookie"), null);
  const { devices: left, ...result } = await one.json();
  assert.deepEqual(result, { ended: 1, signedOut: false, remote: true });
  assert.equal(left.length, 2);
  assert.deepEqual([await status(first), await status(second), await status(third)], [200, 401, 200]);
  assert.equal((await revoke(first, { id: phone.id, confirm: true })).status, 404);

  assert.equal((await (await revoke(first, { scope: "others", confirm: true })).json()).ended, 1);
  assert.deepEqual([await status(first), await status(third)], [200, 401]);
  assert.equal((await (await revoke(first, { scope: "others", confirm: true })).json()).ended, 0);

  const fourth = await signIn();
  const all = await revoke(first, { scope: "all", confirm: true });
  assert.deepEqual(await all.json(), { ended: 2, signedOut: true });
  assert.match(all.headers.get("set-cookie")!, /^__Host-zorro=; Path=\/; Secure; .*Max-Age=0$/);
  assert.deepEqual([await status(first), await status(fourth)], [401, 401]);
});

test("ending the current session by its id signs this device out and leaves the others", async (t) => {
  const { signIn, devices, revoke, status } = await remote(t);
  const [here, there] = [await signIn(), await signIn()];
  const { id } = (await devices(here)).find(({ current }) => current)!;
  const response = await revoke(here, { id, confirm: true });
  assert.deepEqual(await response.json(), { ended: 1, signedOut: true });
  assert.match(response.headers.get("set-cookie")!, /Max-Age=0/);
  assert.deepEqual([await status(here), await status(there)], [401, 200]);
});

test("nothing ends without a session, the exact origin, a confirmation and one clear choice", async (t) => {
  let reached = 0;
  const { call, signIn, get, devices, revoke, status } = await remote(t, () => {
    reached++;
    return new Response("ok");
  });
  const [here, there] = [await signIn(), await signIn()];
  const { id } = (await devices(here)).find(({ current }) => !current)!;
  const everyone = { scope: "all", confirm: true };

  for (const body of [
    "",
    "not json",
    "null",
    "[]",
    { scope: "all" },
    { id },
    { id, confirm: "true" },
    { confirm: true },
    { scope: "everyone", confirm: true },
    { id, scope: "all", confirm: true },
    { id: 1, confirm: true },
    { ...everyone, padding: "x".repeat(4096) },
  ])
    assert.equal((await revoke(here, body)).status, 400, JSON.stringify(body));
  assert.equal((await revoke(here, everyone, { origin: "https://example.org" })).status, 403);
  assert.equal((await revoke(here, everyone, { origin: "null" })).status, 403);
  const noOrigin = { method: "POST", headers: { cookie: here }, body: JSON.stringify(everyone) };
  assert.equal((await call("/devices/revoke", noOrigin)).status, 403);
  assert.equal((await revoke("", everyone)).status, 401);
  // The id on the page is not a cookie.
  assert.equal((await revoke(`__Host-zorro=${id}`, everyone)).status, 401);
  assert.equal((await get("/devices/data", "")).status, 401);
  assert.equal((await get("/devices/revoke", here)).status, 405);
  const posted = await call("/devices/data", { method: "POST", headers: { origin, cookie: here } });
  assert.equal(posted.status, 405);
  assert.equal(reached, 0);
  assert.deepEqual([await status(here), await status(there)], [200, 200]);
});

test("a session that ends while its own request arrives can't end others", async (t) => {
  const { app, signIn, revoke, status } = await remote(t);
  const [lost, owner] = [await signIn(), await signIn()];
  const body = new TransformStream<Uint8Array, Uint8Array>();
  const writer = body.writable.getWriter();
  const pending = app(
    new Request(`${origin}/devices/revoke`, {
      method: "POST",
      headers: { origin, cookie: lost },
      body: body.readable,
      duplex: "half",
    } as RequestInit),
  );
  await revoke(owner, { scope: "others", confirm: true });
  await writer.write(new TextEncoder().encode(JSON.stringify({ scope: "all", confirm: true })));
  await writer.close();
  assert.equal((await pending).status, 401);
  assert.equal(await status(owner), 200);
});

for (const path of ["/events", "/file"]) {
  test(`ending a session cuts off its open ${path}`, { timeout: 10_000 }, async (t) => {
    const { handler, stopped } = endless();
    const { app, signIn, revoke } = await remote(t, handler);
    const front = await listen(t, app, origin);
    const [here, there] = [await signIn(), await signIn()];
    const { chunks } = await connect(front, path, there);
    await collectGarbage();

    await revoke(here, { scope: "others", confirm: true });
    await assert.rejects(chunks.next());
    await stopped();
  });

  test(`a client that leaves an open ${path} closes it at the backend`, { timeout: 10_000 }, async (t) => {
    const { handler, stopped } = endless();
    const { app, signIn, status } = await remote(t, handler);
    const front = await listen(t, app, origin);
    const cookie = await signIn();
    const { leave } = await connect(front, path, cookie);
    await collectGarbage();

    leave();
    await stopped();
    assert.equal(await status(cookie), 200);
  });
}

test("ending a session cuts off everything it has open", { timeout: 10_000 }, async (t) => {
  const { handler, requests, stopped } = endless();
  const { app, signIn, revoke } = await remote(t, handler);
  const front = await listen(t, app, origin);
  const [here, there] = [await signIn(), await signIn()];
  const open = await Promise.all(
    Array.from({ length: 24 }, (_, i) => connect(front, i % 2 ? "/events" : "/file", there)),
  );
  assert.equal(requests.length, 24);
  await collectGarbage();

  await revoke(here, { scope: "others", confirm: true });
  await Promise.all(open.map(({ chunks }) => assert.rejects(chunks.next())));
  await stopped();
});

test("a request that still waits for its answer ends with its session", { timeout: 10_000 }, async (t) => {
  const arrived = Promise.withResolvers<Request>();
  const { signIn, get, revoke } = await remote(t, (request) => {
    arrived.resolve(request);
    return new Promise(() => {});
  });
  const [here, there] = [await signIn(), await signIn()];
  const pending = get("/history", there);
  const { signal } = await arrived.promise;
  const closed = once(signal, "abort");
  await collectGarbage();

  await revoke(here, { scope: "others", confirm: true });
  const response = await pending;
  assert.equal(response.status, 401);
  assert.equal(await response.text(), "Sign in again");
  await closed;
});

test("an answer that can't be passed on is closed at the backend", { timeout: 10_000 }, async (t) => {
  const { handler, stopped } = endless({ location: "http://[" });
  const { signIn, get } = await remote(t, handler);
  assert.equal((await get("/file", await signIn())).status, 503);
  await stopped();
});

test("ending another session leaves this one's streams alone", { timeout: 10_000 }, async (t) => {
  const more = Promise.withResolvers<void>();
  const { signIn, get, revoke } = await remote(
    t,
    () =>
      new Response(
        new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(new TextEncoder().encode("one"));
            await more.promise;
            controller.enqueue(new TextEncoder().encode("two"));
            controller.close();
          },
        }),
      ),
  );
  const here = await signIn();
  await signIn();
  const response = await get("/file", here);
  await revoke(here, { scope: "others", confirm: true });
  more.resolve();
  assert.equal(await response.text(), "onetwo");
});

test("sessions are bounded: a new sign-in ends the one that was quiet the longest", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { signIn, devices, status } = await remote(t);
  const cookies: string[] = [];
  for (let i = 0; i < MAX_SESSIONS; i++) {
    cookies.push(await signIn());
    t.mock.timers.tick(1000);
  }
  // The oldest is in use again, so the second oldest has to go.
  assert.equal(await status(cookies[0]!), 200);
  t.mock.timers.tick(1000);
  const last = await signIn();
  assert.equal((await devices(last)).length, MAX_SESSIONS);
  assert.deepEqual([await status(cookies[0]!), await status(cookies[1]!)], [200, 401]);
  assert.equal(await status(cookies[2]!), 200);
});

test("expired sessions leave the list, however much they were used", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { signIn, devices, status } = await remote(t);
  const old = await signIn();
  t.mock.timers.tick(LIFETIME - 1000);
  assert.equal(await status(old), 200);
  const fresh = await signIn();
  assert.equal((await devices(fresh)).length, 2);
  t.mock.timers.tick(1000);
  assert.equal((await devices(fresh)).length, 1);
  assert.equal(await status(old), 401);
});

test("repeated wrong keys pause sign-in for everyone, but not the sessions that are open", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { submit, signIn, status } = await remote(t);
  const open = await signIn();
  // Sent together, and each with another forwarding address.
  const attempts = await Promise.all(
    Array.from({ length: MAX_FAILURES + 5 }, (_, i) => submit("wrong", { "x-forwarded-for": `::${i}` })),
  );
  const answers = attempts.map((response) => response.status);
  assert.equal(answers.filter((answer) => answer === 401).length, MAX_FAILURES);
  assert.equal(answers.filter((answer) => answer === 429).length, 5);

  t.mock.timers.tick(FAILURE_WINDOW - 5000);
  const paused = await submit(key, { "x-forwarded-for": "198.51.100.1", forwarded: "for=198.51.100.1" });
  assert.equal(paused.status, 429);
  assert.equal(paused.headers.get("retry-after"), "5");
  assert.equal(paused.headers.get("set-cookie"), null);
  assert.equal(await status(open), 200);

  // Attempts during the pause do not make it longer.
  t.mock.timers.tick(5000);
  assert.equal(await status(await signIn()), 200);
  assert.equal((await submit("wrong")).status, 401);
});

test("a clock that is set back does not lock sign-in", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const { submit } = await remote(t);
  for (let i = 0; i < MAX_FAILURES; i++) await submit("wrong");
  assert.equal((await submit(key)).status, 429);
  t.mock.timers.setTime(1_700_000_000_000);
  assert.equal((await submit(key)).status, 303);
});

test("the page needs a session and allows only its own script", async (t) => {
  const { call, signIn, get } = await remote(t);
  const cookie = await signIn();
  const signedOut = await call("/devices", { headers: { "sec-fetch-mode": "navigate" } });
  assert.equal(signedOut.status, 401);
  assert.match(await signedOut.text(), /action="\/session"/);

  const page = await get("/devices", cookie);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("cache-control"), "no-store");
  const script = /<script>([\s\S]*?)<\/script>/.exec(await page.text())![1]!;
  const policy = page.headers.get("content-security-policy")!;
  assert.ok(policy.includes(`script-src 'sha256-${createHash("sha256").update(script).digest("base64")}'`));
  assert.match(policy, /default-src 'none'/);
  assert.match(policy, /frame-ancestors 'none'/);
  assert.equal((await call("/devices", { method: "HEAD", headers: { cookie } })).status, 200);
});

test("local mode explains itself and has nothing to end", async (t) => {
  let reached = 0;
  const backend = await listen(t, () => {
    reached++;
    return new Response("ok");
  });
  const local = `http://127.0.0.1:${await listen(t, gateway(backend))}`;
  const page = await fetch(`${local}/devices`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /local mode/);
  assert.deepEqual(await (await fetch(`${local}/devices/data`)).json(), { remote: false, devices: [] });
  const body = JSON.stringify({ scope: "all", confirm: true });
  const refused = await fetch(`${local}/devices/revoke`, { method: "POST", body });
  assert.equal(refused.status, 409);
  assert.equal(refused.headers.get("set-cookie"), null);
  assert.match((await refused.json()).error, /local mode/);
  assert.equal(reached, 0);
});

/** As much of an element as the page's script uses. */
class FakeElement {
  textContent = "";
  hidden = false;
  disabled = false;
  onclick?: () => unknown;
  children: FakeElement[] = [];
  append(...children: FakeElement[]) {
    this.children.push(...children);
  }
  replaceChildren(...children: FakeElement[]) {
    this.children = children;
  }
  setAttribute() {}
}

test("the page asks before it signs anything out", async (t) => {
  const { call, signIn, get, status } = await remote(t);
  const [here, there] = [await signIn(), await signIn(PHONE)];
  const script = /<script>([\s\S]*?)<\/script>/.exec(await (await get("/devices", here)).text())![1]!;

  const elements = new Map<string, FakeElement>();
  const element = (id: string) => {
    if (!elements.has(id)) elements.set(id, new FakeElement());
    return elements.get(id)!;
  };
  const questions: string[] = [];
  const visited: string[] = [];
  let agree = false;
  runInNewContext(script, {
    document: {
      getElementById: element,
      createElement: () => new FakeElement(),
      addEventListener() {},
    },
    location: { replace: (to: string) => visited.push(to) },
    confirm: (question: string) => {
      questions.push(question);
      return agree;
    },
    fetch: (path: string, init?: RequestInit) =>
      call(path, { ...init, headers: { "content-type": "application/json", cookie: here, origin } }),
  });
  while (!element("devices").children.length) await setImmediate();
  assert.equal(element("local").hidden, true);
  assert.equal(element("remote").hidden, false);
  assert.equal(element("devices").children.length, 2);
  const signOutPhone = () => element("devices").children[1]!.children[1]!.onclick!();

  await signOutPhone();
  await element("others").onclick!();
  await element("all").onclick!();
  assert.equal(questions.length, 3);
  assert.match(questions[0]!, /^Sign out Safari on iPhone/);
  assert.deepEqual([await status(here), await status(there)], [200, 200]);

  agree = true;
  await signOutPhone();
  assert.equal(await status(there), 401);
  assert.equal(element("devices").children.length, 1);
  assert.equal(element("others").disabled, true);
  assert.equal(element("note").textContent, "Signed out 1 device.");
  assert.deepEqual(visited, []);

  await element("all").onclick!();
  assert.equal(await status(here), 401);
  assert.deepEqual(visited, ["/"]);
});
