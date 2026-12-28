/** The port for strangers: what it serves of a real backend, next to the private app, and everything it refuses. */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { request as httpRequest, type Server } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { type TestContext, test } from "node:test";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { gateway } from "../app/gateway.ts";
import { pagesSettings, servePages } from "../app/public-pages.ts";
import spaces from "../plugins/spaces/index.ts";
import { PUBLIC_POLICY } from "../plugins/spaces/static.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import { serve } from "../src/server.ts";

const ROOT = join(import.meta.dirname, "..");
const APP = "https://zorro.example.com";
const PAGES = "https://pages.example.com";
const KEY = "test-access-key-".repeat(3);
const TOKEN = "0123456789abcdef".repeat(4);
const LINK = `/published/space?token=${TOKEN}`;

type Handler = (request: Request) => Response | Promise<Response>;

function portOf(server: Server) {
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return address.port;
}

function stop(server: Server) {
  server.close();
  server.closeAllConnections();
}

/** Returns the port of a server that ends with the test. */
async function until(t: TestContext, starting: Promise<Server>) {
  const server = await starting;
  t.after(() => stop(server));
  return portOf(server);
}

/** A home for one test. `close` ends what still uses it, before it is removed. */
function temporary(t: TestContext, close: () => unknown = () => {}) {
  const path = mkdtempSync(join(tmpdir(), "zorro-pages-"));
  t.after(async () => {
    await close();
    rmSync(path, { recursive: true, force: true, maxRetries: 5 });
  });
  return path;
}

/** Ports that were free a moment ago. */
async function freePorts(count: number) {
  const servers = await Promise.all(Array.from({ length: count }, () => serve(0, () => new Response())));
  const ports = servers.map(portOf);
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  return ports;
}

type Sent = { method?: string; headers?: Record<string, string>; body?: string };

/** Sends a request the way the HTTPS proxy does: over loopback, with the public Host and the address as it is. */
async function send(
  port: number,
  origin: string,
  path: string,
  { method = "GET", headers, body }: Sent = {},
) {
  const outgoing = httpRequest({
    host: "127.0.0.1",
    port,
    path,
    method,
    headers: { host: new URL(origin).host, ...headers },
    agent: false,
  });
  outgoing.end(body);
  const [response] = await once(outgoing, "response");
  return { status: response.statusCode, headers: response.headers, body: await text(response) };
}

/** What a backend's public route answers. */
const approved = (html: string, headers: Record<string, string> = {}) =>
  new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": PUBLIC_POLICY,
      ...headers,
    },
  });

/** The public port in front of a stand-in for the backend. */
async function inFrontOf(t: TestContext, handler: Handler) {
  const backend = await until(t, serve(0, handler));
  return until(t, servePages({ origin: PAGES, port: 0, backend }));
}

/** Everything that is written to the console from now on. */
function listenToConsole(t: TestContext) {
  const lines: string[] = [];
  for (const name of ["log", "info", "warn", "error"] as const)
    t.mock.method(console, name, (...args: unknown[]) => lines.push(args.join(" ")));
  return lines;
}

test("an approved page is public on its own origin, and the app beside it stays private", async (t) => {
  let close: () => unknown = () => {};
  const home = temporary(t, () => close());
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  const config: Config = {
    owner: "Owner",
    timezone: "UTC",
    port: 7800,
    model: `${model.provider}/${model.id}`,
    thinking: "off",
    providers: {},
    plugins: { spaces: { publicOrigin: PAGES } },
  };
  const zorro = await openZorro({ config, home, models, persona: "test", plugins: { spaces } });
  close = () => zorro.close();
  const backend = await until(
    t,
    serve(0, (request) => zorro.fetch(request)),
  );
  const app = await until(t, serve(0, gateway(backend, APP, KEY), APP));
  const pages = await until(t, servePages({ origin: PAGES, port: 0, backend }));

  const login = await send(app, APP, "/session", {
    method: "POST",
    headers: { origin: APP },
    body: `key=${KEY}`,
  });
  const cookie = login.headers["set-cookie"][0].split(";")[0];
  const change = async (action: string, body: object) => {
    const answer = await send(app, APP, `/spaces/${action}`, {
      method: "POST",
      headers: { origin: APP, cookie, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(answer.status, 200, `${action}: ${answer.body}`);
    return JSON.parse(answer.body).item;
  };
  const { id } = await change("save", { title: "Trip", html: "<h1>Oslo</h1>" });
  const draft = await send(app, APP, `/spaces/public/draft?id=${id}`, { headers: { cookie } });
  const { version, digest } = JSON.parse(draft.body);
  const { publicLink } = await change("public/publish", { id, approve: true, version, digest });
  assert.ok(publicLink.url.startsWith(`${PAGES}/`), publicLink.url);
  const link = publicLink.url.slice(PAGES.length);

  const page = await send(pages, PAGES, link);
  assert.equal(page.status, 200);
  assert.match(page.body, /<title>Trip<\/title>[\s\S]*<h1>Oslo<\/h1>/);

  // The app writes the headers of the public route out again. They have to stay the same.
  const direct = await fetch(`http://127.0.0.1:${backend}${link}`);
  assert.equal(page.body, await direct.text());
  const connection = ["connection", "content-length", "date", "keep-alive", "transfer-encoding"];
  for (const [name, value] of direct.headers)
    if (!connection.includes(name)) assert.equal(page.headers[name], value, name);

  // The sign-in is worth nothing here, and the link opens nothing there.
  for (const path of ["/", "/session", "/history", `/spaces/item?id=${id}`, `/spaces/public/draft?id=${id}`])
    assert.equal((await send(pages, PAGES, path, { headers: { cookie } })).status, 404, path);
  assert.equal((await send(app, APP, link)).status, 401);
  assert.equal((await send(app, PAGES, link)).status, 403);
  assert.equal((await send(pages, APP, link)).status, 404);

  await change("public/revoke", { id });
  const ended = await send(pages, PAGES, link);
  const unknown = await send(pages, PAGES, LINK);
  assert.deepEqual([ended.status, unknown.status], [404, 404]);
  assert.equal(ended.body, unknown.body);
});

test("only GET with the exact address and host reaches the backend", async (t) => {
  let reached = 0;
  const pages = await inFrontOf(t, () => {
    reached++;
    return approved("page");
  });
  const query = `?token=${TOKEN}`;
  const targets = [
    "/",
    "/health",
    "/published/space",
    "/published/space?token=",
    `/published/space?token=${TOKEN.slice(1)}`,
    `/published/space?token=${TOKEN}0`,
    `/published/space?token=${TOKEN.toUpperCase()}`,
    `/published/space?token=%30${TOKEN.slice(1)}`,
    `/published/space${query}&x=1`,
    `/published/space?x=1&token=${TOKEN}`,
    `/published/space${query}&token=${TOKEN}`,
    `/published/space/${query}`,
    `//published/space${query}`,
    `/Published/space${query}`,
    `/published/%73pace${query}`,
    `/published%2Fspace${query}`,
    `/published/./space${query}`,
    `/x/../published/space${query}`,
    `/x/%2e%2e/published/space${query}`,
    `/published/space/../../history${query}`,
    `/spaces/shared${query}`,
    `${PAGES}${LINK}`,
    `http://127.0.0.1${LINK}`,
  ];
  const answers = new Set<string>();
  for (const target of targets) {
    const answer = await send(pages, PAGES, target);
    assert.equal(answer.status, 404, target);
    assert.equal(answer.headers["content-security-policy"], PUBLIC_POLICY, target);
    answers.add(answer.body);
  }
  for (const host of [
    "zorro.example.com",
    "pages.example.com.example.org",
    "pages.example.com:443",
    `127.0.0.1:${pages}`,
  ]) {
    const answer = await send(pages, PAGES, LINK, { headers: { host } });
    assert.equal(answer.status, 404, host);
    answers.add(answer.body);
  }
  const withBody = await send(pages, PAGES, LINK, { headers: { "content-length": "2" }, body: "{}" });
  assert.equal(withBody.status, 404);
  answers.add(withBody.body);
  assert.equal(answers.size, 1, "A visitor cannot tell why there is no page");

  for (const method of ["HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
    const answer = await send(pages, PAGES, LINK, { method });
    assert.equal(answer.status, 405, method);
    assert.equal(answer.headers.allow, "GET", method);
    assert.equal(answer.headers["cache-control"], "no-store", method);
  }

  // Two hosts, of which the first is right. An HTTP client would not send this.
  const socket = connect(pages, "127.0.0.1");
  const hosts = "Host: pages.example.com\r\nHost: zorro.example.com\r\n";
  socket.write(`GET ${LINK} HTTP/1.1\r\n${hosts}Connection: close\r\n\r\n`);
  assert.match(await text(socket), /^HTTP\/1\.1 4\d\d /);

  assert.equal(reached, 0);
  assert.equal((await send(pages, PAGES, LINK)).body, "page");
  assert.equal(reached, 1);
});

test("only the token crosses to the backend, and only the page comes back", async (t) => {
  const seen: Request[] = [];
  const pages = await inFrontOf(t, (request) => {
    seen.push(request);
    return approved("page", {
      "set-cookie": "backend=1",
      "cache-control": "public, max-age=3600",
      "access-control-allow-origin": "*",
      "x-internal": "secret",
    });
  });
  const answer = await send(pages, PAGES, LINK, {
    headers: {
      cookie: "a=visitor",
      authorization: "Bearer visitor",
      "user-agent": "visitor",
      "accept-language": "visitor",
      referer: "https://visitor.example/",
      origin: "https://visitor.example",
      "x-forwarded-for": "visitor",
      "x-forwarded-host": "visitor",
      "if-none-match": '"visitor"',
      range: "bytes=0-1",
    },
  });
  assert.equal(answer.status, 200);
  assert.equal(answer.body, "page");
  assert.equal(answer.headers["cache-control"], "no-store");
  assert.equal(answer.headers["referrer-policy"], "no-referrer");
  for (const name of ["set-cookie", "access-control-allow-origin", "x-internal"])
    assert.equal(answer.headers[name], undefined, name);

  assert.equal(seen.length, 1);
  const { method, url, headers } = seen[0]!;
  assert.equal(method, "GET");
  assert.ok(url.endsWith(LINK), url);
  assert.doesNotMatch(JSON.stringify([...headers]), /visitor/);
  assert.deepEqual([headers.get("range"), headers.get("cookie")], [null, null]);
});

test("whatever else the backend answers is not shown, and nothing is logged", async (t) => {
  const lines = listenToConsole(t);
  const secret = "the owner's history";
  const answers: [string, () => Response, number][] = [
    ["a private page", () => new Response(secret, { headers: { "content-type": "text/html" } }), 503],
    ["another policy", () => approved(secret, { "content-security-policy": "default-src *" }), 503],
    ["a redirect", () => new Response(secret, { status: 302, headers: { location: "/history" } }), 503],
    ["an error", () => new Response(secret, { status: 500 }), 503],
    ["too much", () => approved(secret.padEnd(1024 * 1024 + 1)), 503],
    ["no such route", () => new Response(secret, { status: 404 }), 404],
  ];
  let current: () => Response;
  const pages = await inFrontOf(t, () => current());
  for (const [name, answer, status] of answers) {
    current = answer;
    const shown = await send(pages, PAGES, LINK);
    assert.equal(shown.status, status, name);
    assert.ok(!shown.body.includes(secret), name);
    assert.equal(shown.headers["content-security-policy"], PUBLIC_POLICY, name);
    assert.equal(shown.headers.location, undefined, name);
  }
  current = () => approved("x".repeat(1024 * 1024));
  assert.equal((await send(pages, PAGES, LINK)).body.length, 1024 * 1024);

  const [away] = await freePorts(1);
  const alone = await until(t, servePages({ origin: PAGES, port: 0, backend: away! }));
  assert.equal((await send(alone, PAGES, LINK)).status, 503);
  assert.deepEqual(lines, []);
});

test("strangers can keep only a few requests waiting at the backend", { timeout: 20_000 }, async (t) => {
  const open = Promise.withResolvers<void>();
  const full = Promise.withResolvers<void>();
  let waiting = 0;
  const pages = await inFrontOf(t, async () => {
    if (++waiting === 16) full.resolve();
    await open.promise;
    return approved("page");
  });
  const first = Array.from({ length: 16 }, () => send(pages, PAGES, LINK));
  await full.promise;
  const refused = await send(pages, PAGES, LINK);
  assert.equal(refused.status, 503);
  assert.equal(refused.headers["retry-after"], "1");
  assert.equal(waiting, 16);
  open.resolve();
  for (const { status } of await Promise.all(first)) assert.equal(status, 200);
  assert.equal((await send(pages, PAGES, LINK)).status, 200);
});

test("stopping ends a request that is under way, also at the backend", { timeout: 20_000 }, async (t) => {
  const lines = listenToConsole(t);
  const started = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  const backend = await until(
    t,
    serve(0, (request) => {
      request.signal.addEventListener("abort", () => stopped.resolve());
      started.resolve();
      return new Promise(() => {});
    }),
  );
  const server = await servePages({ origin: PAGES, port: 0, backend });
  const closed = once(server, "close");
  const visit = assert.rejects(send(portOf(server), PAGES, LINK));
  await started.promise;
  stop(server);
  await Promise.all([visit, stopped.promise, closed]);
  assert.deepEqual(lines, []);
});

test("public pages are off without settings, and wrong settings are refused", () => {
  const app = { origin: APP, ports: [7802, 7800] };
  const read = (origin?: string, port?: string) =>
    pagesSettings({ ZORRO_PAGES_ORIGIN: origin, ZORRO_PAGES_PORT: port }, app);
  assert.equal(read(), undefined);
  assert.equal(read("", ""), undefined);
  assert.deepEqual(read(PAGES, "7803"), { origin: PAGES, port: 7803 });
  // The app can stay in local mode.
  assert.ok(pagesSettings({ ZORRO_PAGES_ORIGIN: PAGES, ZORRO_PAGES_PORT: "7803" }, { ports: [7802, 7800] }));

  assert.throws(() => read(PAGES), /need both/);
  assert.throws(() => read(undefined, "7803"), /need both/);
  assert.throws(() => read(APP, "7803"), /must differ/);
  for (const origin of [
    "http://pages.example.com",
    "pages.example.com",
    `${PAGES}/`,
    `${PAGES}/published`,
    `${PAGES}:443`,
    "https://PAGES.example.com",
    "https://user:hidden@pages.example.com",
    "https://",
  ])
    assert.throws(
      () => read(origin, "7803"),
      (error: Error) => /exact HTTPS origin/.test(error.message) && !error.message.includes("hidden"),
      origin,
    );
  for (const port of ["0", "65536", "-1", "7803.5", "0x1e7b", " 7803", "port"])
    assert.throws(() => read(PAGES, port), /Invalid ZORRO_PAGES_PORT/, port);
  for (const port of ["7800", "7802"]) assert.throws(() => read(PAGES, port), /port of their own/, port);
});

test("the app process serves both ports, says little and stops both", { timeout: 30_000 }, async (t) => {
  const home = temporary(t);
  const backend = await until(
    t,
    serve(0, (request) =>
      new URL(request.url).pathname === "/published/space" ? approved("page") : Response.json({ ok: true }),
    ),
  );
  const [front, pages] = (await freePorts(2)) as [number, number];
  const env = {
    HOME: home,
    ZORRO_HOME: home,
    ZORRO_ORIGIN: APP,
    ZORRO_ACCESS_KEY: KEY,
    ZORRO_APP_PORT: String(front),
    ZORRO_BACKEND_PORT: String(backend),
  };
  const run = (more: Record<string, string>) =>
    spawnSync(process.execPath, ["app/main.ts"], {
      cwd: ROOT,
      env: { ...env, ...more },
      encoding: "utf8",
      timeout: 10_000,
    });
  // Half of the settings, or the app's own origin: nothing starts, so nothing is served by mistake.
  const refused: Record<string, string>[] = [{}, { ZORRO_PAGES_ORIGIN: APP }];
  for (const settings of refused) {
    const { status, stdout, stderr } = run({ ZORRO_PAGES_PORT: String(pages), ...settings });
    assert.equal(status, 1, stderr);
    assert.equal(stdout, "");
    assert.match(stderr, /ZORRO_PAGES_ORIGIN/);
  }

  // Without Node's own warnings, so that the output is only what the app says.
  const child = spawn(process.execPath, ["--no-warnings", "app/main.ts"], {
    cwd: ROOT,
    env: { ...env, ZORRO_PAGES_ORIGIN: PAGES, ZORRO_PAGES_PORT: String(pages) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => child.kill("SIGKILL"));
  const ended = once(child, "close");
  let output = "";
  const ready = new Promise<void>((resolve) => {
    for (const stream of [child.stdout, child.stderr])
      stream.on("data", (chunk) => {
        output += chunk;
        if (output.includes("app listening")) resolve();
      });
  });
  await Promise.race([ready, ended.then(() => assert.fail(output))]);

  assert.equal((await send(pages, PAGES, LINK)).body, "page");
  assert.equal((await send(pages, PAGES, "/health")).status, 404);
  assert.equal((await send(front, APP, "/health")).status, 401);
  assert.equal((await send(front, APP, LINK)).status, 401);

  child.kill("SIGTERM");
  assert.deepEqual(await ended, [0, null], output);
  await assert.rejects(send(pages, PAGES, LINK));
  await assert.rejects(send(front, APP, "/"));
  assert.equal(
    output.trim(),
    `Zorro public pages on loopback port ${pages}\nZorro app listening on loopback port ${front}`,
  );
  assert.deepEqual(readdirSync(home), []);
});

test("the example proxy leads only to the public port and keeps no log", () => {
  const caddy = readFileSync(join(ROOT, "deploy/Caddyfile.pages.example"), "utf8").replace(/^\s*#.*$/gm, "");
  const guide = readFileSync(join(ROOT, "deploy/pages.md"), "utf8");
  const port = /^\s*ZORRO_PAGES_PORT=(\d+)$/m.exec(guide)?.[1];
  assert.deepEqual(
    Array.from(caddy.matchAll(/^\s*reverse_proxy (\S+)/gm), ([, target]) => target),
    [`127.0.0.1:${port}`],
  );
  assert.match(caddy, /@page \{\s*method GET\s*path \/published\/space\s*\}/);
  assert.match(caddy, /handle \{\s*respond 404\s*\}/);
  assert.match(caddy, /log default \{\s*exclude http\.log\.error\s*\}/);
  const site = caddy.slice(caddy.indexOf("pages.example.com {"));
  assert.match(site, /^\s*log_skip$/m);
  assert.doesNotMatch(site, /^\s*log\b(?!_)/m);
});
