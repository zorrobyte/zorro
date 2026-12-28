import assert from "node:assert/strict";
import { ChildProcess, execFile } from "node:child_process";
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
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import { type AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { gateway } from "../app/gateway.ts";
import chat from "../plugins/chat/index.ts";
import { createSpeech } from "../plugins/speech/index.ts";
import { checkSpeech, type Diagnosis, type DoctorOptions, diagnose, render } from "../scripts/doctor.ts";
import { loadConfig } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import { serve } from "../src/server.ts";

const KEY = "ZORRO_DOCTOR_TEST_KEY";
const SECRET = "secret-doctor-token";
const ACCESS_KEY = "access-key-0123456789-0123456789-abcdef";
const PRIVATE = "private words of the owner";
const ORIGIN = "https://zorro.doctor-test.example";
const PAGES = "https://pages.doctor-test.example";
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

/** Does the work, and tells where this process connected to meanwhile and how many programs it started. */
async function watched<T>(t: TestContext, work: () => Promise<T>) {
  // Below fetch and every function that starts a program without waiting for it, so nothing gets around it.
  const connect = t.mock.method(Socket.prototype, "connect");
  const start = t.mock.method(ChildProcess.prototype as unknown as { spawn(): unknown }, "spawn");
  try {
    const result = await work();
    const places = connect.mock.calls.map((call) => {
      // Node passes on a list whose first entry holds the options.
      const [first] = call.arguments as unknown[];
      const { host, port } = (Array.isArray(first) ? first[0] : first) as { host?: string; port?: unknown };
      return `${host}:${port}`;
    });
    return { result, places, started: start.mock.callCount() };
  } finally {
    connect.mock.restore();
    start.mock.restore();
  }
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
    const asked = model.seen.length;
    const work = () => diagnose({ home, timeout: 2_000, smokeTimeout: 5_000, ...options });
    const { result: diagnosis, places, started } = await watched(t, work);
    assert.equal(started, 0, "A program was started");
    const wantsModel = options.checkModel || options.smokeModel;
    const allowed = [ports.backend, ports.app, ...(wantsModel ? [model.port] : [])];
    for (const place of places)
      assert.ok(allowed.map((port) => `127.0.0.1:${port}`).includes(place), `Connected to ${place}`);
    if (!wantsModel) assert.equal(model.seen.length, asked, "The model was asked without a flag");
    assert.deepEqual(snapshot(home), before, "The home changed");
    assert.deepEqual(outside, [], "A request left this machine");
    const report = `${JSON.stringify(diagnosis)}\n${render(diagnosis)}`;
    for (const hidden of [SECRET, ACCESS_KEY, PRIVATE, ORIGIN, PAGES, root, `:${model.port}`])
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
  const f = await fixture(t, { programs: ["node"] });
  // This backend really locks its home, which on Linux takes the real flock and not a stand-in.
  if (process.platform === "linux") symlinkSync("/usr/bin/flock", join(f.bin, "flock"));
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

/** A program that leaves a mark when anyone starts it, and a way to prove that nobody did. */
function trap(root: string, name: string) {
  const mark = join(root, `${name}-was-started`);
  const program = join(root, name);
  writeFileSync(program, `#!/bin/sh\n: > '${mark}'\n`, { mode: 0o755 });
  return { program, untouched: () => assert.equal(existsSync(mark), false, `${name} was started`) };
}

type OptionCase = [string, Record<string, unknown> | false, string, RegExp];

test("speech on a Mac is told apart as off, half set up, without a model and ready to try", async (t) => {
  const f = await fixture(t);
  const python = trap(f.root, "python");
  const model = join(f.root, "whisper");
  const mac = { engine: "mac", enabled: true, python: python.program, model };
  const look = async (speech: Record<string, unknown> | false, platform = "darwin") => {
    f.configure({ plugins: { speech } });
    const diagnosis = await f.run({ platform });
    const found = find(diagnosis, "speech");
    assert.ok(found);
    assert.deepEqual(failures(diagnosis), found.state === "fail" ? ["speech"] : []);
    return found;
  };
  const cases: OptionCase[] = [
    ["the plugin is off", false, "skip", /plugin is off/],
    ["never set up", {}, "skip", /not set up/],
    ["not turned on", { ...mac, enabled: undefined }, "skip", /Set speech\.enabled to true/],
    ["switched off", { ...mac, enabled: false }, "skip", /switched off/],
    ["no paths", { engine: "mac", enabled: true }, "warn", /both speech\.python and speech\.model/],
    ["no Python", { ...mac, python: join(f.root, "none") }, "warn", /speech\.python is missing/],
    ["a folder for Python", { ...mac, python: f.root }, "warn", /speech\.python is missing/],
    ["no model", mac, "warn", /speech\.model is missing/],
    ["another engine", { ...mac, engine: PRIVATE }, "fail", /engine must be friday or mac/],
    ["the name of a model", { ...mac, model: PRIVATE }, "fail", /speech\.model must be an absolute path/],
  ];
  for (const [name, options, state, detail] of cases) {
    const found = await look(options);
    assert.equal(found.state, state, name);
    assert.match(found.detail, detail, name);
  }

  mkdirSync(model);
  assert.equal((await look(mac)).state, "warn", "An empty folder is no model");
  writeFileSync(join(model, "config.json"), "{}");
  const ready = await look(mac);
  assert.equal(ready.state, "ok");
  assert.match(ready.detail, /Neither was tried/);
  const linux = await look(mac, "linux");
  assert.equal(linux.state, "warn");
  assert.match(linux.detail, /needs macOS/);
  python.untouched();
});

test("the Friday voice service is judged by its settings and never contacted", async (t) => {
  const f = await fixture(t);
  const friday = await loopback(t);
  const url = `http://127.0.0.1:${friday.port}`;
  const tokenEnv = "ZORRO_DOCTOR_TEST_SPEECH";
  const cases: OptionCase[] = [
    ["half set up", { url }, "warn", /both speech\.url and speech\.tokenEnv/],
    ["without its token", { url, tokenEnv }, "warn", /Set ZORRO_DOCTOR_TEST_SPEECH/],
    ["switched off", { url, tokenEnv, enabled: false }, "skip", /switched off/],
    ["without TLS", { url: "http://192.0.2.10", tokenEnv }, "fail", /must use HTTPS/],
  ];
  for (const [name, speech, state, detail] of cases) {
    f.configure({ plugins: { speech } });
    const found = find(await f.run(), "speech");
    assert.equal(found?.state, state, name);
    assert.match(found?.detail ?? "", detail, name);
  }
  f.write("secrets.env", `${KEY}=${SECRET}\n${tokenEnv}=${SECRET}\n`);
  f.configure({ plugins: { speech: { url, tokenEnv } } });
  assert.equal(stateOf(await f.run(), "speech"), "ok");
  assert.equal(friday.connections(), 0);
});

test("a speech plugin that does not tell its state is not taken for one that is off or ready", async (t) => {
  const f = await fixture(t);
  f.configure();
  const { config } = loadConfig(f.home);
  const status = (answer: () => Response) => ({ routes: { "GET /speech/status": answer } });
  const cases: [string, ReturnType<typeof createSpeech>][] = [
    ["no routes", {}],
    ["another route", { routes: {} }],
    ["an error", status(() => Response.json({ enabled: false, detail: PRIVATE }, { status: 500 }))],
    ["no JSON", status(() => new Response(PRIVATE))],
    ["no reason", status(() => Response.json({ enabled: false }))],
    ["not off", status(() => Response.json({ enabled: true, ready: true, detail: PRIVATE }))],
    [
      "a fault",
      status(() => {
        throw new Error(PRIVATE);
      }),
    ],
  ];
  for (const [name, parts] of cases) {
    const found = await checkSpeech(config, "darwin", () => parts);
    assert.equal(found.state, "warn", name);
    assert.match(found.detail, /was not checked/, name);
    assert.equal(JSON.stringify(found).includes(PRIVATE), false, name);
  }
});

test("asking why speech is off cannot wake an engine that is there", async (t) => {
  const f = await fixture(t);
  const friday = await loopback(t);
  const python = trap(f.root, "python");
  const model = join(f.root, "whisper");
  mkdirSync(model);
  // Complete by the rules of the plugin, so that only the stopped request keeps Python from being started.
  const turbo = { n_mels: 128, n_vocab: 51_866, n_audio_layer: 32, n_text_layer: 4 };
  writeFileSync(join(model, "config.json"), JSON.stringify(turbo));
  writeFileSync(join(model, "weights.safetensors"), "weights");
  const tokenEnv = "ZORRO_DOCTOR_TEST_SPEECH";
  process.env[tokenEnv] = SECRET;
  const engines = {
    friday: { url: `http://127.0.0.1:${friday.port}`, tokenEnv },
    mac: { engine: "mac", enabled: true, python: python.program, model },
  };
  for (const [name, speech] of Object.entries(engines)) {
    f.configure({ plugins: { speech } });
    const { config } = loadConfig(f.home);
    // The real plugin without its tool, which is how the doctor would mistake a working engine for none.
    const { result, places, started } = await watched(t, () =>
      checkSpeech(config, "darwin", (...options) => ({ routes: createSpeech(...options).routes })),
    );
    assert.equal(result.state, "warn", name);
    assert.match(result.detail, /was not checked/, name);
    assert.deepEqual({ places, started }, { places: [], started: 0 }, name);
  }
  assert.equal(friday.connections(), 0);
  python.untouched();
});

test("ffmpeg for clips is looked for but not started", async (t) => {
  const f = await fixture(t);
  const ffmpeg = trap(f.root, "ffmpeg");
  const on = { enabled: true, ffmpeg: ffmpeg.program };
  const cases: OptionCase[] = [
    ["the plugin is off", false, "skip", /plugin is off/],
    ["never set up", {}, "skip", /switched off/],
    ["a path that is not used", { ffmpeg: join(f.root, "none") }, "skip", /switched off/],
    ["no path", { enabled: true }, "warn", /must be the absolute path/],
    ["only a name", { enabled: true, ffmpeg: "ffmpeg" }, "warn", /must be the absolute path/],
    ["not there", { enabled: true, ffmpeg: join(f.root, "none") }, "warn", /missing or cannot be run/],
    ["a wrong time", { ...on, timeoutSeconds: 0 }, "warn", /timeoutSeconds/],
    ["there", on, "ok", /was not started/],
  ];
  for (const [name, clips, state, detail] of cases) {
    f.configure({ plugins: { clips } });
    const diagnosis = await f.run();
    const found = find(diagnosis, "clips");
    assert.equal(found?.state, state, name);
    assert.match(found?.detail ?? "", detail, name);
    assert.deepEqual(failures(diagnosis), [], name);
  }

  chmodSync(ffmpeg.program, 0o644);
  assert.match(find(await f.run(), "clips")?.action ?? "", /^Install an ffmpeg/);
  writeFileSync(join(f.bin, "ffmpeg"), "", { mode: 0o755 });
  assert.match(find(await f.run(), "clips")?.action ?? "", /command -v ffmpeg/);
  ffmpeg.untouched();
});

test("public pages need the same origin in the app and the backend", async (t) => {
  const f = await fixture(t);
  // The port is only compared, never opened. This one is not handed out to the stand-ins.
  const app = (origin: string, digits: string | number = 7803) =>
    `ZORRO_PAGES_ORIGIN=${origin}\nZORRO_PAGES_PORT=${digits}`;
  const cases: [string, string, string | undefined, string, RegExp][] = [
    ["not set up", "", undefined, "skip", /Not set up/],
    ["both", app(PAGES), PAGES, "ok", /same public origin/],
    ["only the app", app(PAGES), undefined, "warn", /backend makes no links/],
    ["only the backend", "", PAGES, "warn", /app does not answer/],
    ["two origins", app(PAGES), "https://other.doctor-test.example", "warn", /different public origins/],
    ["no port", `ZORRO_PAGES_ORIGIN=${PAGES}`, PAGES, "fail", /app will not start: .*need both/],
    ["a slash", app(`${PAGES}/`), PAGES, "fail", /app will not start: .*exact HTTPS origin/],
    ["the app's port", app(PAGES, f.ports.app), PAGES, "fail", /port of their own/],
    ["a wrong link", app(PAGES), `${PAGES}/`, "fail", /backend will not start: plugins\.spaces\./],
  ];
  for (const [name, env, publicOrigin, state, detail] of cases) {
    f.environmentFiles({ app: env });
    f.configure({ plugins: { spaces: { publicOrigin } } });
    const diagnosis = await f.run();
    const found = find(diagnosis, "pages");
    assert.equal(found?.state, state, name);
    assert.match(found?.detail ?? "", detail, name);
    assert.deepEqual(failures(diagnosis), state === "fail" ? ["pages"] : [], name);
  }

  f.environmentFiles({
    app: `ZORRO_ORIGIN=${ORIGIN}\nZORRO_ACCESS_KEY=${ACCESS_KEY}\n${app(ORIGIN)}`,
  });
  assert.match(find(await f.run(), "pages")?.detail ?? "", /must differ from ZORRO_ORIGIN/);

  // The app's half does not need config.yaml.
  rmSync(join(f.home, "config.yaml"));
  f.environmentFiles({ app: app(PAGES, "none") });
  assert.deepEqual(failures(await f.run()), ["config", "pages"]);
  f.environmentFiles({ app: app(PAGES) });
  assert.equal(stateOf(await f.run(), "pages"), "skip");

  // The app never reads secrets.env.
  f.configure();
  f.environmentFiles();
  f.write("secrets.env", `${KEY}=${SECRET}\n${app(PAGES)}\n`);
  assert.equal(stateOf(await f.run(), "pages"), "skip");
});

test("installed launch agents have to find node and this copy of Zorro", async (t) => {
  const f = await fixture(t);
  const agents = join(f.root, "Library/LaunchAgents");
  const run = () => f.run({ platform: "darwin" });
  assert.equal(stateOf(await run(), "launch-backend"), undefined);

  mkdirSync(agents, { recursive: true });
  const string = (value: string) => `<string>${value.replaceAll("&", "&amp;")}</string>`;
  const install = (name: string, script: string, folder: string, path?: string, program?: string) => {
    const args = [...(program ? [program] : ["/usr/bin/env", "node"]), "--env-file-if-exists=x.env", script];
    writeFileSync(
      join(agents, `zorro.${name}.plist`),
      `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <!-- <key>WorkingDirectory</key><string>/nowhere</string> -->
  <key>Label</key><string>zorro.${name}</string>
  <key>WorkingDirectory</key>${string(folder)}
  <key>ProgramArguments</key>
  <array>${args.map(string).join("\n")}</array>
  ${path ? `<key>EnvironmentVariables</key><dict><key>PATH</key>${string(path)}</dict>` : ""}
</dict></plist>
`,
    );
  };
  const backend = (folder: string, path?: string, program?: string) =>
    install("backend", "src/main.ts", folder, path, program);

  // A name with a character that XML escapes, and a link to the project as releases have it.
  const tools = join(f.root, "R&D");
  mkdirSync(tools);
  writeFileSync(join(tools, "node"), "", { mode: 0o755 });
  const link = join(f.root, "zorro");
  symlinkSync(PROJECT, link, "dir");
  const nowhere = join(f.root, "nowhere");
  const copy = join(f.root, "copy");
  mkdirSync(join(copy, "src"), { recursive: true });
  writeFileSync(join(copy, "src/main.ts"), "");

  install("app", "app/main.ts", PROJECT, f.bin);
  const cases: [string, Parameters<typeof backend>, string, RegExp][] = [
    ["as in the guide", [PROJECT, tools], "ok", /finds its program/],
    ["through a link", [link, tools], "ok", /finds its program/],
    ["node by its path", [PROJECT, nowhere, join(tools, "node")], "ok", /finds its program/],
    ["node elsewhere", [PROJECT, nowhere], "warn", /does not find the program/],
    ["a path that is gone", [PROJECT, tools, join(nowhere, "node")], "warn", /does not find the program/],
    ["no project", [nowhere, tools], "warn", /folder without Zorro/],
    ["another copy", [copy, tools], "warn", /another copy/],
  ];
  for (const [name, agent, state, detail] of cases) {
    backend(...agent);
    const diagnosis = await run();
    const found = find(diagnosis, "launch-backend");
    assert.equal(found?.state, state, name);
    assert.match(found?.detail ?? "", detail, name);
    assert.equal(stateOf(diagnosis, "launch-app"), "ok", name);
    assert.deepEqual(failures(diagnosis), [], name);
  }

  // The PATH of the agent counts, not the one in backend.env.
  backend(PROJECT, tools);
  f.write("backend.env", `PATH=${nowhere}\n`);
  assert.equal(stateOf(await run(), "node"), "ok");
  backend(PROJECT, nowhere);
  f.environmentFiles();
  assert.equal(stateOf(await run(), "node"), "warn");

  writeFileSync(join(agents, "zorro.backend.plist"), "bplist00");
  assert.match(find(await run(), "launch-backend")?.detail ?? "", /cannot be read as XML/);
  const linux = await f.run({ platform: "linux" });
  for (const id of ["launch-backend", "launch-app"]) assert.equal(stateOf(linux, id), undefined);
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
