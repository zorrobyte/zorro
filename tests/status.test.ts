import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { Script } from "node:vm";
import { gateway } from "../app/gateway.ts";
import chat from "../plugins/chat/index.ts";
import { type Component, createStatus, type Report, type StatusOptions } from "../plugins/status/index.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import { buildModels } from "../src/models.ts";
import type { Plugin } from "../src/plugin.ts";
import { serve } from "../src/server.ts";

const KEY = "ZORRO_STATUS_TEST_KEY";
const SECRET = "secret-status-token";
const PRIVATE = "private upstream words";

type Answer = (response: ServerResponse) => void;
const json =
  (value: unknown, status = 200): Answer =>
  (response) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(value));
  };
const text =
  (body: string, type: string, status = 200): Answer =>
  (response) => {
    response.writeHead(status, { "content-type": type });
    response.end(body);
  };
const silence: Answer = () => {};

/** A local server that stands in for the inference server, and records what it is asked. */
async function upstream(t: TestContext) {
  const seen: { route: string; authorization?: string }[] = [];
  const answers: Record<"model", Answer> = {
    model: json({ object: "list", data: [{ id: "other" }, { id: "org/brain" }] }),
  };
  const server = createServer((request, response) => {
    const route = `${request.method} ${request.url}`;
    const { authorization } = request.headers;
    seen.push({ route, ...(authorization === undefined ? {} : { authorization }) });
    if (route === "GET /v1/models") answers.model(response);
    else json({ error: "Unexpected request" }, 404)(response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const close = async () => {
    if (!server.listening) return;
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  };
  t.after(close);
  return { seen, answers, close, port: (server.address() as AddressInfo).port };
}

/** What the memory plugin answers at GET /memory/status. */
const MEMORY = { ready: true, enabled: true, claims: 3, mode: "local" };

/** A memory plugin that tells this state, and fails the test when it is asked to recall anything. */
const remembering =
  (status: () => Response | Promise<Response>): Plugin =>
  (zorro) => {
    zorro.services.recall = () => assert.fail("The status must not look into the memory");
    return { routes: { "GET /memory/status": status } };
  };

const ROOMY = async () => ({ bavail: 50 * 1024 ** 2, blocks: 100 * 1024 ** 2, bsize: 1024 });

async function fixture(
  t: TestContext,
  {
    key = SECRET,
    config: changes = {},
    plugins = {},
    ...options
  }: StatusOptions & {
    key?: string | null;
    config?: Partial<Config>;
    plugins?: Record<string, Plugin>;
  } = {},
) {
  const variables = { [KEY]: key ?? undefined, COMPOSIO_API_KEY: undefined };
  const previous = Object.keys(variables).map((name) => [name, process.env[name]] as const);
  const apply = (entries: Iterable<readonly [string, string | undefined]>) => {
    for (const [name, value] of entries)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  };
  t.after(() => apply(previous));
  apply(Object.entries(variables));

  const logs: string[] = [];
  t.mock.method(console, "log", (line: unknown) => {
    logs.push(String(line));
  });
  const outside: string[] = [];
  const send = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => {
    const { hostname } = new URL(input instanceof Request ? input.url : input);
    if (hostname === "127.0.0.1") return send(input, init);
    outside.push(hostname);
    return Promise.reject(new Error("Tests stay on this machine."));
  });

  const servers = await upstream(t);
  const config: Config = {
    owner: "Owner",
    timezone: "UTC",
    port: 7800,
    model: "local/org/brain",
    thinking: "off",
    providers: {
      local: {
        baseUrl: `http://127.0.0.1:${servers.port}/v1/`,
        key: KEY,
        models: [{ id: "org/brain", context: 65_536 }],
      },
    },
    plugins: { memory: {} },
    ...changes,
  };
  const home = mkdtempSync(join(tmpdir(), "zorro-status-"));
  const app = await openZorro({
    config,
    home,
    models: buildModels(config),
    persona: "test",
    plugins: {
      memory: remembering(() => Response.json(MEMORY)),
      ...plugins,
      status: createStatus({ space: ROOMY, ...options }),
    },
  });
  t.after(async () => {
    await app.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });

  const read = async (method: string, path: string) => {
    const response = await app.fetch(new Request(`http://localhost${path}`, { method }));
    assert.equal(response.status, 200);
    const body = await response.text();
    for (const hidden of [SECRET, PRIVATE, `127.0.0.1:${servers.port}`, home])
      assert.equal(body.includes(hidden), false, `The answer holds ${hidden}`);
    return JSON.parse(body) as Report;
  };
  return {
    app,
    config,
    home,
    logs,
    outside,
    servers,
    data: () => read("GET", "/status/data"),
    check: () => read("POST", "/status/check"),
  };
}

const part = (report: Report, id: Component["id"]) => {
  const found = report.components.find((component) => component.id === id);
  assert.ok(found, `No component ${id}`);
  return found;
};

test("looking tells what is set up, and how memory is, without asking any server", async (t) => {
  const f = await fixture(t, { plugins: { chat } });
  for (const method of ["GET", "HEAD"])
    assert.equal((await f.app.fetch(new Request("http://localhost/status", { method }))).status, 200);
  const report = await f.data();

  assert.equal(report.state, "unchecked");
  assert.deepEqual([part(report, "model").configured, part(report, "model").state], [true, "unchecked"]);
  assert.equal(part(report, "model").checkedAt, undefined);
  assert.deepEqual(part(report, "memory"), {
    id: "memory",
    name: "Memory",
    configured: true,
    state: "healthy",
    detail: "Memory is ready.",
  });
  assert.equal(part(report, "model").name, "Model local/org/brain");
  assert.equal(part(report, "storage").state, "healthy");
  assert.deepEqual(report.disk, { freeBytes: 50 * 1024 ** 3, totalBytes: 100 * 1024 ** 3 });
  assert.ok(Number.isInteger(report.process.uptimeSeconds) && report.process.uptimeSeconds >= 0);

  const health = await f.app.fetch(new Request("http://localhost/health"));
  assert.deepEqual(await health.json(), { ok: true });
  assert.deepEqual(f.servers.seen, []);
  assert.deepEqual(f.outside, []);
});

test("a check asks the model server once, with its key", async (t) => {
  let clock = Date.parse("2030-01-01T00:00:00Z");
  const f = await fixture(t, { now: () => clock });
  const [report, same] = await Promise.all([f.check(), f.check()]);
  assert.deepEqual(same.components, report.components);
  assert.deepEqual(f.servers.seen, [{ route: "GET /v1/models", authorization: `Bearer ${SECRET}` }]);
  assert.equal(report.state, "healthy");
  assert.equal(part(report, "model").state, "healthy");
  assert.equal(part(report, "model").checkedAt, "2030-01-01T00:00:00.000Z");
  assert.ok(part(report, "model").latencyMs! >= 0);

  // The answer stays for a while, and is not taken for news later.
  clock += 9 * 60_000;
  assert.equal((await f.data()).state, "healthy");
  clock += 60_000;
  assert.equal((await f.data()).state, "unchecked");
  assert.equal(f.servers.seen.length, 1);
  assert.deepEqual(f.outside, []);
  assert.equal(f.logs.join("\n").includes(SECRET), false);
});

test("a broken inference server is told apart from a working one", async (t) => {
  const f = await fixture(t);
  const cases: [string, Answer, Component["state"], RegExp][] = [
    ["server error", json({ error: PRIVATE }, 500), "unhealthy", /HTTP 500/],
    ["wrong key", json({ error: `${PRIVATE} ${SECRET}` }, 401), "unhealthy", /refused the key/],
    ["no such route", text(PRIVATE, "text/plain", 404), "unhealthy", /HTTP 404/],
    ["a web page", text(`<p>${PRIVATE}`, "text/html"), "unhealthy", /expected form/],
    ["broken JSON", text(`{"data": "${PRIVATE}`, "application/json"), "unhealthy", /expected form/],
    ["no list", json({ data: PRIVATE }), "unhealthy", /expected form/],
    ["odd entries", json({ data: [null, { id: 4 }] }), "unhealthy", /expected form/],
    ["too long", json({ data: [], more: "x".repeat(1024 * 1024) }), "unhealthy", /expected form/],
    ["other models", json({ data: [{ id: PRIVATE }] }), "degraded", /does not list/],
    ["the model again", json({ data: [{ id: "org/brain" }] }), "healthy", /lists the model/],
  ];
  for (const [name, answer, state, detail] of cases) {
    f.servers.answers.model = answer;
    const report = await f.check();
    assert.equal(part(report, "model").state, state, name);
    assert.match(part(report, "model").detail, detail, name);
    assert.equal(part(report, "model").configured, true, name);
    assert.equal(part(report, "memory").state, "healthy", name);
    assert.equal(report.state, state, name);
  }
  assert.doesNotMatch(f.logs.join("\n"), new RegExp(`${SECRET}|${PRIVATE}`));
});

test("memory counts as ready only when it says so, and its words are not passed on", async (t) => {
  let status: () => Response | Promise<Response> = () => Response.json(MEMORY);
  const f = await fixture(t, { plugins: { memory: remembering(() => status()) } });
  await f.check();
  const type = { "content-type": "application/json" };
  const cases: [string, typeof status, Component["state"], RegExp][] = [
    ["not ready", () => Response.json({ ...MEMORY, ready: false }), "unhealthy", /not ready/],
    ["an error", () => Response.json({ ...MEMORY, lastError: PRIVATE }), "degraded", /reports an error/],
    ["HTTP error", () => Response.json({ error: PRIVATE }, { status: 503 }), "unhealthy", /HTTP 503/],
    ["a web page", () => new Response(PRIVATE), "unhealthy", /expected form/],
    ["broken JSON", () => new Response("{", { headers: type }), "unhealthy", /expected form/],
    ["another form", () => Response.json({ status: PRIVATE }), "unhealthy", /expected form/],
    ["words for flags", () => Response.json({ ...MEMORY, ready: PRIVATE }), "unhealthy", /expected form/],
    ["throws", () => Promise.reject(new Error(PRIVATE)), "unhealthy", /could not tell/],
    ["well again", () => Response.json({ ...MEMORY, lastCaptureAt: 1 }), "healthy", /is ready/],
  ];
  for (const [name, answer, state, detail] of cases) {
    status = answer;
    // Without another check: a look is enough.
    const report = await f.data();
    assert.equal(part(report, "memory").state, state, name);
    assert.match(part(report, "memory").detail, detail, name);
    assert.equal(part(report, "memory").configured, true, name);
    assert.equal(part(report, "model").state, "healthy", name);
    assert.equal(report.state, state, name);
  }
  assert.equal(f.servers.seen.length, 1);
  assert.deepEqual(f.outside, []);
  assert.equal(f.logs.join("\n").includes(PRIVATE), false);
});

test("silent memory is reported within the time limit", { timeout: 20_000 }, async (t) => {
  const never = new Promise<Response>(() => {});
  const f = await fixture(t, { timeout: 300, plugins: { memory: remembering(() => never) } });
  const slow = part(await f.data(), "memory");
  assert.equal(slow.state, "unhealthy");
  assert.match(slow.detail, /in time/);
});

test("a memory plugin without a state is not taken for a working one", async (t) => {
  const recallOnly: Plugin = (zorro) => {
    zorro.services.recall = async () => "";
    return {};
  };
  const f = await fixture(t, { plugins: { memory: recallOnly } });
  const found = part(await f.data(), "memory");
  assert.equal(found.state, "unhealthy");
  assert.match(found.detail, /does not tell its state/);
});

test("a port from the earlier memory server is not asked", async (t) => {
  const earlier = await upstream(t);
  const f = await fixture(t, { config: { plugins: { memory: { port: earlier.port } } } });
  assert.equal(part(await f.check(), "memory").state, "healthy");
  assert.deepEqual(earlier.seen, []);
});

test("a redirect is not followed, so the key stays with its server", async (t) => {
  const f = await fixture(t);
  f.servers.answers.model = (response) => {
    response.writeHead(307, { location: "/elsewhere" }).end();
  };
  const report = await f.check();
  assert.equal(part(report, "model").state, "unhealthy");
  assert.match(part(report, "model").detail, /redirects/);
  assert.deepEqual(
    f.servers.seen.map(({ route }) => route),
    ["GET /v1/models"],
  );
});

test("a server that is away or silent is reported within the time limit", { timeout: 20_000 }, async (t) => {
  const f = await fixture(t, { timeout: 300 });
  // The start of an answer that never ends.
  const unfinished: Answer = (response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.write('{"data":');
  };
  for (const answer of [silence, unfinished]) {
    f.servers.answers.model = answer;
    const slow = part(await f.check(), "model");
    assert.equal(slow.state, "unhealthy");
    assert.match(slow.detail, /in time/);
  }

  await f.servers.close();
  const away = await f.check();
  assert.equal(part(away, "model").state, "unhealthy");
  assert.match(part(away, "model").detail, /could not be reached/);
  assert.equal(part(away, "memory").state, "healthy");
  assert.equal(away.state, "unhealthy");
});

test("what is off or not set up is not asked", async (t) => {
  const f = await fixture(t, { key: null, config: { plugins: { memory: false, web: false } } });
  const report = await f.check();
  assert.deepEqual([part(report, "model").configured, part(report, "model").state], [false, "unconfigured"]);
  assert.match(part(report, "model").detail, new RegExp(`Set ${KEY} in secrets.env`));
  assert.deepEqual([part(report, "memory").configured, part(report, "memory").state], [false, "disabled"]);
  assert.deepEqual([part(report, "apps").configured, part(report, "apps").state], [false, "disabled"]);
  assert.equal(report.state, "unhealthy");
  assert.deepEqual(f.servers.seen, []);

  const enabled = Object.fromEntries(report.capabilities.map((each) => [each.name, each.enabled]));
  assert.deepEqual([enabled.status, enabled.chat, enabled.memory, enabled.web], [true, true, false, false]);
});

test("the memory plugin being off does not count against the rest, and it is not asked", async (t) => {
  const memory = remembering(() => assert.fail("Memory is off"));
  const f = await fixture(t, { config: { plugins: { memory: false } }, plugins: { memory } });
  const report = await f.check();
  assert.equal(report.state, "healthy");
  assert.equal(part(report, "memory").state, "disabled");
  assert.match(part(report, "memory").detail, /plugin is off/);
});

test("memory that is switched off by itself does not count against the rest either", async (t) => {
  const off = () => Response.json({ ...MEMORY, ready: false, enabled: false });
  const f = await fixture(t, { plugins: { memory: remembering(off) } });
  const report = await f.check();
  assert.equal(report.state, "healthy");
  assert.deepEqual([part(report, "memory").configured, part(report, "memory").state], [false, "disabled"]);
  assert.match(part(report, "memory").detail, /switched off/);
});

test("a key or address that is not safe to send is refused without quoting it", async (t) => {
  const f = await fixture(t, { key: `${SECRET}\nx` });
  assert.equal(part(await f.check(), "model").state, "unconfigured");
  process.env[KEY] = SECRET;
  f.config.providers.local!.baseUrl = `http://owner:${SECRET}@127.0.0.1:${f.servers.port}/v1`;
  const report = await f.check();
  assert.equal(part(report, "model").state, "unconfigured");
  assert.match(part(report, "model").detail, /must not contain a name or password/);
  assert.equal(
    f.servers.seen.some(({ route }) => route.includes("models")),
    false,
  );
});

test("a changed model is not covered by the check of the one before", async (t) => {
  const f = await fixture(t);
  await f.check();
  // What the preferences plugin does when the owner picks another model.
  f.config.model = "local/other";
  assert.equal(part(await f.data(), "model").state, "unchecked");
  assert.equal(part(await f.check(), "model").state, "healthy");
});

test("little or unreadable disk space is reported", async (t) => {
  let space: StatusOptions["space"] = async () => ({ bavail: 10, blocks: 1000, bsize: 4096 });
  const f = await fixture(t, { space: (path) => space!(path) });
  const low = await f.check();
  assert.equal(part(low, "disk").state, "degraded");
  assert.equal(low.state, "degraded");
  space = () => Promise.reject(new Error(PRIVATE));
  const unknown = await f.data();
  assert.equal(part(unknown, "disk").state, "unhealthy");
  assert.equal(unknown.disk, undefined);
});

test("the real disk of the home is measured by default", async (t) => {
  const f = await fixture(t, { space: undefined });
  const { disk } = await f.data();
  assert.ok(disk && disk.totalBytes > 0 && disk.freeBytes >= 0 && disk.freeBytes <= disk.totalBytes);
});

test("status and checks work through the separate app", async (t) => {
  const f = await fixture(t);
  const server = await serve(0, f.app.fetch);
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const front = gateway((server.address() as AddressInfo).port);
  const page = await front(new Request("http://localhost/status"));
  assert.match(page.headers.get("content-type") ?? "", /^text\/html/);
  await page.body?.cancel();
  const checked = await front(new Request("http://localhost/status/check", { method: "POST" }));
  assert.equal(checked.status, 200);
  assert.equal(((await checked.json()) as Report).state, "healthy");
});

test("the page is self-contained", async (t) => {
  const f = await fixture(t);
  const response = await f.app.fetch(new Request("http://localhost/status"));
  const html = await response.text();
  assert.match(html, /<a href="\/">/);
  assert.match(html, /name="viewport"/);
  assert.doesNotMatch(html, /https?:\/\//);
  const script = /<script>([\s\S]*)<\/script>/.exec(html)?.[1] ?? "";
  assert.match(script, /\/status\/check/);
  assert.doesNotThrow(() => new Script(script));
  const hash = createHash("sha256").update(script).digest("base64");
  assert.ok(response.headers.get("content-security-policy")?.includes(`'sha256-${hash}'`));
});
