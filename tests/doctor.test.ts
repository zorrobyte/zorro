import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { gateway } from "../app/gateway.ts";
import chat from "../plugins/chat/index.ts";
import { type Diagnosis, type DoctorOptions, diagnose, render } from "../scripts/doctor.ts";
import { loadConfig } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import { serve } from "../src/server.ts";

const KEY = "ZORRO_DOCTOR_TEST_KEY";
const SECRET = "secret-doctor-token";
const ACCESS_KEY = "access-key-0123456789-0123456789-abcdef";
const PRIVATE = "private words of the owner";
const ORIGIN = "https://zorro.doctor-test.example";
const PROJECT = join(import.meta.dirname, "..");
const DOCTOR = join(PROJECT, "scripts/doctor.ts");
/** What the memory plugin answers at GET /memory/status. */
const MEMORY = { ready: true, enabled: true, claims: 3, mode: "local" };

type Answer = (response: ServerResponse) => void;
type Seen = { route: string; authorization?: string; body: string };

const json =
  (value: unknown, status = 200): Answer =>
  (response) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(value));
  };
const silence: Answer = () => {};
const says =
  (content: string, finish = "stop", thinking?: string): Answer =>
  (response) => {
    const delta = { role: "assistant", content, ...(thinking ? { reasoning_content: thinking } : {}) };
    const chunk = {
      id: "mock",
      object: "chat.completion.chunk",
      created: 1,
      model: "mock",
      choices: [{ index: 0, delta, finish_reason: finish }],
    };
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
  };

/** A server on this machine that answers the given routes, and records everything it is asked. */
async function loopback(t: TestContext, routes: Record<string, Answer> = {}) {
  const seen: Seen[] = [];
  let connections = 0;
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const route = `${request.method} ${request.url}`;
    const { authorization } = request.headers;
    seen.push({ route, body, ...(authorization === undefined ? {} : { authorization }) });
    (routes[route] ?? json({ error: "Unexpected request" }, 404))(response);
  });
  server.on("connection", () => {
    connections++;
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
  const { port } = server.address() as AddressInfo;
  return { seen, routes, close, port, connections: () => connections };
}

/** Ports that nothing listens on. All are taken at once, so that they differ. */
async function freePorts(t: TestContext, count: number) {
  const servers = await Promise.all(Array.from({ length: count }, () => loopback(t)));
  await Promise.all(servers.map(({ close }) => close()));
  return servers.map(({ port }) => port);
}

/** Runs a doctor as a program. Not synchronous: the stand-ins for servers answer from this process. */
const command = (doctor: string, ...args: string[]) =>
  new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    execFile(process.execPath, [doctor, ...args], { encoding: "utf8" }, (error, stdout, stderr) =>
      resolve({ code: error ? Number(error.code) : 0, stdout, stderr }),
    );
  });

/** Every file below a folder with its content, permissions and time. */
function snapshot(folder: string): string[] {
  return readdirSync(folder, { recursive: true, encoding: "utf8" })
    .sort()
    .map((name) => {
      const path = join(folder, name);
      const stats = lstatSync(path);
      const content = stats.isFile() ? createHash("sha256").update(readFileSync(path)).digest("hex") : "";
      return `${name} ${stats.mode} ${stats.mtimeMs} ${content}`;
    });
}

interface Setup {
  config?: Record<string, unknown>;
  plugins?: Record<string, unknown>;
  secrets?: string;
  app?: string;
  backend?: string;
  programs?: string[];
}

/** A private home with valid settings, whose parts are not running and whose model server is a stand-in. */
async function fixture(t: TestContext, setup: Setup = {}) {
  const root = mkdtempSync(join(tmpdir(), "zorro-doctor-"));
  const environment = { ...process.env };
  t.after(() => {
    for (const name of Object.keys(process.env)) if (!(name in environment)) delete process.env[name];
    Object.assign(process.env, environment);
    rmSync(root, { recursive: true, force: true });
  });
  const bin = join(root, "bin");
  mkdirSync(bin);
  for (const name of setup.programs ?? ["node", "flock"])
    writeFileSync(join(bin, name), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  for (const name of Object.keys(process.env)) if (/^(ZORRO|COMPOSIO)_/.test(name)) delete process.env[name];
  Object.assign(process.env, { HOME: root, PATH: bin });

  const outside: string[] = [];
  const send = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => {
    const { hostname } = new URL(input instanceof Request ? input.url : input);
    if (hostname === "127.0.0.1") return send(input, init);
    outside.push(hostname);
    return Promise.reject(new Error("Tests stay on this machine."));
  });

  const model = await loopback(t, {
    "GET /v1/models": json({ data: [{ id: "brain" }, { id: "other" }] }),
    "POST /v1/chat/completions": says(PRIVATE),
  });
  const [backend, app] = (await freePorts(t, 2)) as [number, number];
  const ports = { backend, app };
  const home = join(root, "home");
  mkdirSync(home, { mode: 0o700 });
  const write = (name: string, content: string, mode = 0o600) => {
    writeFileSync(join(home, name), content);
    chmodSync(join(home, name), mode);
  };
  const configure = ({ config = {}, plugins = {} }: Setup = {}) =>
    // JSON is YAML too.
    write(
      "config.yaml",
      JSON.stringify({
        owner: PRIVATE,
        timezone: "UTC",
        port: ports.backend,
        model: "local/brain",
        thinking: "off",
        providers: {
          local: {
            baseUrl: `http://127.0.0.1:${model.port}/v1`,
            key: KEY,
            models: [
              { id: "brain", context: 131_072 },
              { id: "other", context: 131_072 },
            ],
          },
        },
        plugins: { memory: {}, ...plugins },
        ...config,
      }),
    );
  const environmentFiles = ({ app: more = "", backend: other = "" }: Setup = {}) => {
    write("app.env", `ZORRO_APP_PORT=${ports.app}\nZORRO_BACKEND_PORT=${ports.backend}\n${more}\n`);
    write("backend.env", `PATH=${bin}\n${other}\n`);
  };
  configure(setup);
  environmentFiles(setup);
  write("secrets.env", setup.secrets ?? `${KEY}=${SECRET}\n`);
  write("persona.md", PRIVATE);

  /** Runs the doctor, and proves each time that it kept its hands off the home and its mouth shut. */
  const run = async (options: Partial<DoctorOptions> = {}) => {
    const before = snapshot(home);
    const diagnosis = await diagnose({ home, timeout: 2_000, smokeTimeout: 5_000, ...options });
    assert.deepEqual(snapshot(home), before, "The home changed");
    assert.deepEqual(outside, [], "A request left this machine");
    const report = `${JSON.stringify(diagnosis)}\n${render(diagnosis)}`;
    for (const hidden of [SECRET, ACCESS_KEY, PRIVATE, ORIGIN, root, `:${model.port}`])
      assert.equal(report.includes(hidden), false, `The report holds ${hidden}`);
    const ids = diagnosis.checks.map(({ id }) => id);
    assert.equal(new Set(ids).size, ids.length, `An id is used twice: ${ids.join(", ")}`);
    return diagnosis;
  };
  return { root, home, bin, ports, model, write, configure, environmentFiles, run };
}

const find = (diagnosis: Diagnosis, id: string) => diagnosis.checks.find((each) => each.id === id);
const stateOf = (diagnosis: Diagnosis, id: string) => find(diagnosis, id)?.state;
const failures = (diagnosis: Diagnosis) =>
  diagnosis.checks.filter(({ state }) => state === "fail").map(({ id }) => id);

test("a home or configuration that is not there is reported and not created", async (t) => {
  const f = await fixture(t);
  const missing = join(f.root, "missing");
  const absent = await diagnose({ home: missing, checkModel: true });
  assert.equal(existsSync(missing), false);
  assert.equal(absent.state, "fail");
  assert.equal(stateOf(absent, "home"), "fail");
  assert.equal(stateOf(absent, "config"), "fail");
  assert.equal(stateOf(absent, "model"), "fail");
  assert.equal(absent.endpoints, undefined);

  rmSync(join(f.home, "config.yaml"));
  const empty = await f.run();
  assert.equal(stateOf(empty, "home"), "ok");
  assert.equal(stateOf(empty, "config"), "fail");
  assert.equal(existsSync(join(f.home, "config.yaml")), false);
});

test("a finished setup that is not running yet passes, and the model is not asked", async (t) => {
  const f = await fixture(t);
  const diagnosis = await f.run();
  assert.deepEqual(failures(diagnosis), []);
  for (const id of ["home", "config", "ports", "gateway"]) assert.equal(stateOf(diagnosis, id), "ok", id);
  assert.equal(stateOf(diagnosis, "memory-options"), undefined);
  assert.equal(stateOf(diagnosis, "backend"), "warn");
  assert.equal(stateOf(diagnosis, "memory"), "skip");
  assert.match(find(diagnosis, "memory")!.detail, /backend, which is not running/);
  assert.equal(stateOf(diagnosis, "app"), "skip");
  assert.equal(stateOf(diagnosis, "model"), "skip");
  assert.equal(stateOf(diagnosis, "model-answer"), undefined);
  assert.equal(diagnosis.mode, "local");
  assert.deepEqual(diagnosis.endpoints, {
    backend: `http://127.0.0.1:${f.ports.backend}`,
    app: `http://127.0.0.1:${f.ports.app}`,
  });
  assert.deepEqual(f.model.seen, []);
});

test("running parts are asked for their health, and nothing else", async (t) => {
  const f = await fixture(t);
  const backend = await loopback(t, {
    "GET /health": json({ ok: true }),
    "GET /memory/status": json(MEMORY),
  });
  const app = await loopback(t, { "GET /health": json({ ok: true }) });
  Object.assign(f.ports, { backend: backend.port, app: app.port });
  f.configure();
  f.environmentFiles();
  const running = await f.run();
  for (const id of ["backend", "app", "memory"]) assert.equal(stateOf(running, id), "ok", id);
  assert.deepEqual(
    backend.seen.toSorted((a, b) => a.route.localeCompare(b.route)),
    [
      { route: "GET /health", body: "" },
      { route: "GET /memory/status", body: "" },
    ],
  );
  assert.deepEqual(app.seen, [{ route: "GET /health", body: "" }]);

  backend.routes["GET /health"] = json({ hello: PRIVATE });
  app.routes["GET /health"] = silence;
  backend.routes["GET /memory/status"] = json({ ...MEMORY, ready: false, lastError: PRIVATE });
  const broken = await f.run({ timeout: 300 });
  assert.deepEqual(failures(broken), ["backend", "app", "memory"]);
  assert.match(find(broken, "backend")!.detail, /not like Zorro/);
  assert.match(find(broken, "app")!.detail, /in time/);
  assert.match(find(broken, "memory")!.detail, /not ready/);
});

test("memory is judged by what the backend says about it, without quoting that", async (t) => {
  const f = await fixture(t);
  const backend = await loopback(t, { "GET /health": json({ ok: true }) });
  f.ports.backend = backend.port;
  f.configure();
  f.environmentFiles();
  const cases: [string, Answer, string, RegExp][] = [
    ["ready", json({ ...MEMORY, lastCaptureAt: 1 }), "ok", /is ready\.$/],
    ["ready after an error", json({ ...MEMORY, lastError: PRIVATE }), "warn", /reports an error/],
    ["not ready", json({ ...MEMORY, ready: false }), "fail", /not ready/],
    ["switched off", json({ ...MEMORY, ready: false, enabled: false }), "skip", /switched off/],
    ["no such route", json({ error: PRIVATE }, 404), "fail", /HTTP 404/],
    ["another form", json({ status: PRIVATE }), "fail", /expected form/],
    ["words for flags", json({ ...MEMORY, ready: PRIVATE }), "fail", /expected form/],
    ["silence", silence, "fail", /in time/],
  ];
  for (const [name, answer, state, detail] of cases) {
    backend.routes["GET /memory/status"] = answer;
    const diagnosis = await f.run({ timeout: 300 });
    const memory = find(diagnosis, "memory");
    assert.ok(memory, name);
    assert.equal(memory.state, state, name);
    assert.match(memory.detail, detail, name);
    assert.equal(stateOf(diagnosis, "backend"), "ok", name);
  }

  backend.seen.length = 0;
  f.configure({ plugins: { memory: false } });
  assert.equal(stateOf(await f.run(), "memory"), "skip");
  assert.deepEqual(
    backend.seen.map(({ route }) => route),
    ["GET /health"],
  );
});

test("options of the earlier memory server are ignored with a warning", async (t) => {
  const f = await fixture(t);
  const earlier = await loopback(t);
  const cases: [string, Record<string, unknown>, RegExp][] = [
    ["a port", { port: earlier.port }, /plugins\.memory\.port\. /],
    ["the app's own port", { port: f.ports.app }, /plugins\.memory\.port\. /],
    ["not even a port", { port: PRIVATE }, /plugins\.memory\.port\. /],
    ["both", { port: earlier.port, external: true }, /\.port and plugins\.memory\.external\. /],
  ];
  for (const [name, memory, detail] of cases) {
    f.configure({ plugins: { memory } });
    const diagnosis = await f.run();
    assert.deepEqual(failures(diagnosis), [], name);
    assert.equal(stateOf(diagnosis, "ports"), "ok", name);
    assert.equal(stateOf(diagnosis, "memory-options"), "warn", name);
    assert.match(find(diagnosis, "memory-options")!.detail, detail, name);
  }
  assert.equal(earlier.connections(), 0);

  for (const memory of [{}, false]) {
    f.configure({ plugins: { memory } });
    assert.equal(stateOf(await f.run(), "memory-options"), undefined);
  }
});

test("a new home gets memory without any options", async (t) => {
  const f = await fixture(t);
  const { config } = loadConfig(join(f.root, "new"));
  assert.deepEqual(config.plugins.memory, {});
});

test("a release without installed packages can already be checked", async (t) => {
  const f = await fixture(t);
  const release = join(f.root, "release");
  for (const name of ["app", "plugins", "scripts", "src", "package.json"])
    cpSync(join(PROJECT, name), join(release, name), { recursive: true });
  // Proves that the doctor needs nothing from the memory plugin either.
  rmSync(join(release, "plugins/memory"), { recursive: true });
  const before = snapshot(f.home);

  const { code, stdout, stderr } = await command(
    join(release, "scripts/doctor.ts"),
    "--home",
    f.home,
    "--json",
  );
  assert.equal(code, 1, stdout + stderr);
  const report = JSON.parse(stdout) as Diagnosis;
  assert.deepEqual(failures(report), ["packages"]);
  assert.match(find(report, "packages")!.action!, /npm ci/);
  assert.equal(stateOf(report, "config"), "skip");
  assert.equal(stateOf(report, "home"), "ok");
  assert.equal(stateOf(report, "gateway"), "ok");
  assert.deepEqual(snapshot(f.home), before);
  for (const hidden of [SECRET, PRIVATE, f.root]) assert.equal(stdout.includes(hidden), false);
});

test("the real API-only backend and the real app in front of it are recognised", async (t) => {
  const f = await fixture(t);
  process.env.ZORRO_API_ONLY = "1";
  const home = mkdtempSync(join(tmpdir(), "zorro-doctor-backend-"));
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const { provider, id } = faux.getModel();
  const zorro = await openZorro({
    config: {
      owner: "Owner",
      timezone: "UTC",
      port: 7800,
      model: `${provider}/${id}`,
      thinking: "off",
      providers: {},
      plugins: {},
    },
    home,
    models,
    persona: "test",
    plugins: { chat, memory: () => ({ routes: { "GET /memory/status": () => Response.json(MEMORY) } }) },
  });
  const servers: Server[] = [];
  const listen = async (...options: Parameters<typeof serve>) => {
    const server = await serve(...options);
    servers.push(server);
    return { server, port: (server.address() as AddressInfo).port };
  };
  const stop = async (server: Server) => {
    if (!server.listening) return;
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  };
  t.after(async () => {
    await Promise.all(servers.map(stop));
    await zorro.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });

  const backend = await listen(0, zorro.fetch);
  const app = await listen(0, gateway(backend.port));
  Object.assign(f.ports, { backend: backend.port, app: app.port });
  f.configure();
  f.environmentFiles();
  const local = await f.run();
  for (const id of ["backend", "app", "memory"]) assert.equal(stateOf(local, id), "ok", id);

  // In remote mode the app refuses 127.0.0.1, which must not look like a fault.
  const remote = await listen(0, gateway(backend.port, ORIGIN, ACCESS_KEY), ORIGIN);
  f.ports.app = remote.port;
  f.environmentFiles({ app: `ZORRO_ORIGIN=${ORIGIN}\nZORRO_ACCESS_KEY=${ACCESS_KEY}` });
  const behind = await f.run();
  for (const id of ["backend", "app", "memory"]) assert.equal(stateOf(behind, id), "ok", id);

  await stop(backend.server);
  f.ports.app = app.port;
  f.environmentFiles();
  const alone = await f.run();
  assert.equal(stateOf(alone, "backend"), "warn");
  assert.equal(stateOf(alone, "memory"), "skip");
  assert.deepEqual(failures(alone), ["app"]);
  assert.match(find(alone, "app")!.detail, /HTTP 503/);
  assert.match(find(alone, "app")!.action!, /backend/);
});

test("--check-model asks for the list of models once", async (t) => {
  const f = await fixture(t);
  assert.equal(stateOf(await f.run({ checkModel: true }), "model"), "ok");
  assert.deepEqual(f.model.seen, [{ route: "GET /v1/models", body: "", authorization: `Bearer ${SECRET}` }]);

  const cases: [string, Answer, string, RegExp][] = [
    ["another model", json({ data: [{ id: PRIVATE }] }), "warn", /does not list/],
    ["a wrong key", json({ error: `${PRIVATE} ${SECRET}` }, 401), "fail", /HTTP 401/],
    ["no answer", silence, "fail", /in time/],
  ];
  for (const [name, answer, state, detail] of cases) {
    f.model.routes["GET /v1/models"] = answer;
    const model = find(await f.run({ checkModel: true, timeout: 300 }), "model");
    assert.ok(model, name);
    assert.equal(model.state, state, name);
    assert.match(model.detail, detail, name);
  }
  await f.model.close();
  assert.match(find(await f.run({ checkModel: true }), "model")!.detail, /could not be reached/);
});

test("--smoke-model sends one fixed sentence without tools or anything of the owner's", async (t) => {
  const f = await fixture(t);
  assert.equal(stateOf(await f.run({ smokeModel: true }), "model-answer"), "ok");
  assert.deepEqual(
    f.model.seen.map(({ route }) => route),
    ["POST /v1/chat/completions"],
  );
  const [{ body, authorization }] = f.model.seen as [Seen];
  assert.equal(authorization, `Bearer ${SECRET}`);
  assert.equal(body.includes(PRIVATE), false);
  const sent = JSON.parse(body) as Record<string, unknown>;
  assert.equal(sent.model, "brain");
  assert.equal(sent.tools, undefined);
  assert.ok((sent.max_tokens as number) <= 256);
  const messages = sent.messages as { role: string; content: unknown }[];
  assert.deepEqual(
    messages.map(({ role }) => role),
    ["user"],
  );
  assert.match(JSON.stringify(messages[0]!.content), /connection test/);
});

test("only visible text counts as an answer, and the model is asked once", { timeout: 30_000 }, async (t) => {
  const f = await fixture(t);
  const redirect: Answer = (response) => {
    response.writeHead(307, { location: "/elsewhere" }).end();
  };
  const cases: [string, Answer, string, RegExp][] = [
    ["text", says(PRIVATE), "ok", /visible text/],
    ["text after thinking", says(PRIVATE, "stop", PRIVATE), "ok", /visible text/],
    ["text that was cut off", says(PRIVATE, "length"), "ok", /visible text/],
    ["cut off while thinking", says("", "length", PRIVATE), "warn", /reached.* ran out/],
    ["cut off before anything", says("", "length"), "warn", /reached.* ran out/],
    ["only thinking", says("", "stop", PRIVATE), "warn", /reached.* no visible text/],
    ["only blanks", says(" \n"), "warn", /reached.* no visible text/],
    ["nothing said", says(""), "warn", /reached.* no visible text/],
    ["server error", json({ error: { message: `${PRIVATE} ${SECRET}` } }, 500), "fail", /HTTP 500/],
    ["wrong key", json({ error: { message: SECRET } }, 401), "fail", /refused the key/],
    ["redirect", redirect, "fail", /HTTP 307/],
    ["silence", silence, "fail", /in time/],
  ];
  for (const [name, answer, state, detail] of cases) {
    f.model.seen.length = 0;
    f.model.routes["POST /v1/chat/completions"] = answer;
    const diagnosis = await f.run({ smokeModel: true, smokeTimeout: 1_000 });
    assert.deepEqual(failures(diagnosis), state === "fail" ? ["model-answer"] : [], name);
    const found = find(diagnosis, "model-answer");
    assert.ok(found, name);
    assert.equal(found.state, state, name);
    assert.match(found.detail, detail, name);
    assert.deepEqual(
      f.model.seen.map(({ route }) => route),
      ["POST /v1/chat/completions"],
      name,
    );
  }
  await f.model.close();
  const away = find(await f.run({ smokeModel: true }), "model-answer");
  assert.ok(away);
  assert.equal(away.state, "fail");
  assert.match(away.detail, /could not be reached/);
});

test("the model chosen at /preferences is the one that is asked", async (t) => {
  const f = await fixture(t);
  f.write("preferences.json", JSON.stringify({ model: "local/other" }));
  const chosen = await f.run({ smokeModel: true });
  assert.equal(stateOf(chosen, "preferences"), undefined);
  assert.equal((JSON.parse(f.model.seen[0]!.body) as { model: string }).model, "other");

  f.write("preferences.json", JSON.stringify({ model: `local/${PRIVATE}` }));
  assert.equal(stateOf(await f.run(), "preferences"), "warn");
  f.write("preferences.json", `{"persona": "${PRIVATE}`);
  assert.match(find(await f.run(), "preferences")!.detail, /cannot be used/);
});

test("a configuration that cannot be used is explained without quoting it", async (t) => {
  const f = await fixture(t);
  f.write("config.yaml", `owner: [${SECRET}\n`);
  assert.match(find(await f.run(), "config")!.detail, /not valid YAML/);
  f.configure({ config: { timezone: PRIVATE } });
  assert.match(find(await f.run(), "config")!.detail, /timezone/);
  f.configure({ config: { model: `local/${PRIVATE}` } });
  assert.match(find(await f.run(), "config")!.detail, /configured model/);
});

test("a missing key is told by the name of its variable", async (t) => {
  const f = await fixture(t, { secrets: "" });
  const diagnosis = await f.run({ checkModel: true, smokeModel: true });
  assert.deepEqual(failures(diagnosis), ["model"]);
  assert.match(find(diagnosis, "model")!.detail, new RegExp(`Set ${KEY} in secrets.env`));
  assert.deepEqual(f.model.seen, []);
});

test("ports have to go together", async (t) => {
  const f = await fixture(t);
  const cases: [string, string, string][] = [
    ["another backend", `ZORRO_BACKEND_PORT=${f.ports.app}`, "fail"],
    ["the app on the backend's port", `ZORRO_APP_PORT=${f.ports.backend}`, "fail"],
    ["no port at all", "ZORRO_APP_PORT=none", "fail"],
    ["as they were", "", "ok"],
  ];
  for (const [name, app, state] of cases) {
    f.environmentFiles({ app });
    assert.equal(stateOf(await f.run(), "ports"), state, name);
  }
});

test("remote mode needs an exact HTTPS origin and a long key", async (t) => {
  const f = await fixture(t);
  const cases: [string, string, string, string][] = [
    ["valid", `ZORRO_ORIGIN=${ORIGIN}\nZORRO_ACCESS_KEY=${ACCESS_KEY}`, "remote", "ok"],
    ["no key", `ZORRO_ORIGIN=${ORIGIN}`, "remote", "fail"],
    ["a short key", `ZORRO_ORIGIN=${ORIGIN}\nZORRO_ACCESS_KEY=short`, "remote", "fail"],
    ["a slash", `ZORRO_ORIGIN=${ORIGIN}/\nZORRO_ACCESS_KEY=${ACCESS_KEY}`, "remote", "fail"],
    ["no TLS", `ZORRO_ORIGIN=http://zorro.example\nZORRO_ACCESS_KEY=${ACCESS_KEY}`, "remote", "fail"],
    ["no address", `ZORRO_ORIGIN=zorro\nZORRO_ACCESS_KEY=${ACCESS_KEY}`, "remote", "fail"],
    ["a key without an origin", `ZORRO_ACCESS_KEY=${ACCESS_KEY}`, "local", "warn"],
  ];
  for (const [name, app, mode, state] of cases) {
    f.environmentFiles({ app });
    const diagnosis = await f.run();
    assert.equal(diagnosis.mode, mode, name);
    assert.equal(stateOf(diagnosis, "gateway"), state, name);
  }

  // The app never reads secrets.env, so a key there does not help it.
  f.environmentFiles({ app: `ZORRO_ORIGIN=${ORIGIN}` });
  f.write("secrets.env", `${KEY}=${SECRET}\nZORRO_ACCESS_KEY=${ACCESS_KEY}\n`);
  assert.equal(stateOf(await f.run(), "gateway"), "fail");
});

test("in remote mode the app is only seen to listen", async (t) => {
  const f = await fixture(t);
  const remote = { app: `ZORRO_ORIGIN=${ORIGIN}\nZORRO_ACCESS_KEY=${ACCESS_KEY}` };
  f.environmentFiles(remote);
  assert.equal(stateOf(await f.run(), "app"), "warn");
  const app = await loopback(t);
  f.ports.app = app.port;
  f.environmentFiles(remote);
  assert.equal(stateOf(await f.run(), "app"), "ok");
  assert.deepEqual(app.seen, []);
});

test("settings that are unsafe together are pointed out", async (t) => {
  const f = await fixture(t, { secrets: `${KEY}=${SECRET}\nZORRO_DOCTOR_TEST_OTHER=${SECRET}\n` });
  const models = [{ id: "brain", context: 131_072 }];
  const providers = (baseUrl: string, key: string) => ({
    local: { baseUrl: `http://127.0.0.1:${f.model.port}/v1`, key: KEY, models },
    away: { baseUrl, key, models },
  });
  // loadConfig says it on the console too.
  t.mock.method(console, "warn", () => {});
  f.configure({ config: { providers: providers("https://192.0.2.10/v1", KEY) } });
  const shared = await f.run();
  assert.equal(stateOf(shared, "shared-keys"), "warn");
  assert.equal(stateOf(shared, "model-transport"), undefined);

  // A private address can be on a VPN, which the doctor cannot know. So it claims nothing about encryption.
  for (const host of ["192.0.2.10", "10.20.30.40"]) {
    f.configure({ config: { providers: providers(`http://${host}/v1`, "ZORRO_DOCTOR_TEST_OTHER") } });
    const open = await f.run();
    assert.equal(stateOf(open, "shared-keys"), undefined);
    const transport = find(open, "model-transport");
    assert.ok(transport);
    assert.equal(transport.state, "warn");
    assert.equal(transport.detail, "The model URL uses HTTP, so it relies on the network for privacy.");
    assert.match(transport.action ?? "", /VPN.*HTTPS/);
    assert.equal(JSON.stringify(open).includes(host), false);
  }

  f.configure({ plugins: { computer: { enabled: true } } });
  const app = `ZORRO_ORIGIN=${ORIGIN}\nZORRO_ACCESS_KEY=${ACCESS_KEY}`;
  f.environmentFiles({ app });
  assert.equal(stateOf(await f.run(), "browser"), "warn");
  f.environmentFiles({ app, backend: `ZORRO_ORIGIN=${ORIGIN}` });
  assert.equal(stateOf(await f.run(), "browser"), undefined);

  f.environmentFiles({ backend: `ZORRO_HOME=${join(f.root, "elsewhere")}` });
  assert.equal(stateOf(await f.run(), "other-home"), "warn");
});

test("files with keys that others can read are reported", async (t) => {
  const f = await fixture(t);
  chmodSync(join(f.home, "secrets.env"), 0o644);
  const behind = await f.run();
  assert.deepEqual([stateOf(behind, "home"), stateOf(behind, "secrets.env")], ["ok", "warn"]);

  chmodSync(f.home, 0o755);
  chmodSync(join(f.home, "persona.md"), 0o644);
  const open = await f.run();
  assert.equal(stateOf(open, "home"), "warn");
  assert.deepEqual(failures(open), ["secrets.env", "persona.md"]);
  assert.match(find(open, "secrets.env")!.action!, /chmod 600/);
  assert.equal(stateOf(open, "app.env"), undefined);
});

test("programs are looked for here and where the services look", async (t) => {
  const f = await fixture(t, { programs: ["node"] });
  const linux = await f.run({ platform: "linux" });
  assert.deepEqual(failures(linux), ["flock"]);
  const mac = await f.run({ platform: "darwin" });
  assert.deepEqual(failures(mac), []);
  assert.equal(stateOf(mac, "flock"), undefined);

  writeFileSync(join(f.bin, "flock"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  f.write("backend.env", `PATH=${join(f.root, "nowhere")}\n`);
  const elsewhere = await f.run({ platform: "linux" });
  assert.deepEqual([stateOf(elsewhere, "node"), stateOf(elsewhere, "flock")], ["warn", "warn"]);
});

test("Node 24 and 26 are right, older ones are not", async (t) => {
  const f = await fixture(t);
  const cases = { "22.22.0": "fail", "24.0.0": "ok", "25.1.0": "warn", "26.3.1": "ok", "27.0.0": "warn" };
  for (const [node, state] of Object.entries(cases))
    assert.equal(stateOf(await f.run({ node }), "runtime"), state, node);
  assert.equal(stateOf(await f.run({ platform: "win32" }), "system"), "fail");
});

test("Composio is judged by its settings alone", async (t) => {
  const f = await fixture(t);
  assert.equal(stateOf(await f.run(), "composio"), "skip");
  f.configure({ plugins: { connections: { userId: PRIVATE } } });
  assert.equal(stateOf(await f.run(), "composio"), "warn");
  f.write("secrets.env", `${KEY}=${SECRET}\nCOMPOSIO_API_KEY=${SECRET}\n`);
  assert.equal(stateOf(await f.run(), "composio"), "ok");
  f.configure({ plugins: { connections: false } });
  assert.equal(stateOf(await f.run(), "composio"), "skip");
});

test("the command prints a report and ends with a code that tells the result", async (t) => {
  const f = await fixture(t);
  const before = snapshot(f.home);

  const good = await command(DOCTOR, "--home", f.home, "--json", "--check-model");
  assert.equal(good.code, 0, good.stdout + good.stderr);
  const report = JSON.parse(good.stdout) as Diagnosis;
  assert.equal(report.format, "zorro-doctor");
  assert.equal(stateOf(report, "model"), "ok");
  const text = await command(DOCTOR, "--home", f.home);
  assert.equal(text.code, 0);
  assert.match(text.stdout, /^WARN +backend +It is not running\.$/m);
  assert.match(text.stdout, /> Start it with npm run backend/);

  const missing = join(f.root, "missing");
  const bad = await command(DOCTOR, "--home", missing, "--json");
  assert.equal(bad.code, 1);
  assert.equal((JSON.parse(bad.stdout) as Diagnosis).state, "fail");
  assert.equal(existsSync(missing), false);

  for (const args of [["--unknown"], ["--home"], ["--home", ""], ["extra"]]) {
    const wrong = await command(DOCTOR, ...args);
    assert.equal(wrong.code, 2, args.join(" "));
    assert.match(wrong.stderr, /^Usage:/m);
  }
  const help = await command(DOCTOR, "--help");
  assert.equal(help.code, 0);
  assert.match(help.stdout, /--smoke-model/);

  assert.deepEqual(snapshot(f.home), before);
  assert.deepEqual(
    f.model.seen.map(({ route }) => route),
    ["GET /v1/models"],
  );
  for (const { stdout, stderr } of [good, text, bad])
    for (const hidden of [SECRET, PRIVATE, f.root]) assert.equal((stdout + stderr).includes(hidden), false);
});
