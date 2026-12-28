import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { request, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { parse } from "yaml";
import { gateway } from "../app/gateway.ts";
import { appBind } from "../app/listen-settings.ts";
import { type DockerInit, prepareDocker } from "../scripts/docker-init.ts";
import { serve } from "../src/server.ts";

const origin = "https://zorro.example.test";
const key = `fixture-${"x".repeat(32)}`;
const dir = async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), "zorro-docker-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
};
const settings = (home: string): DockerInit => ({
  home,
  origin,
  modelUrl: "http://model.test:8000/v1",
  model: "test-model",
  owner: "Fixture Owner",
  timezone: "America/Indiana/Indianapolis",
  publishPort: 17802,
  uid: 1001,
  gid: 1001,
});
test("Docker setup creates a private fresh home and never replaces existing data or key", async (t) => {
  const root = await dir(t);
  const home = join(root, "with spaces");
  const result = await prepareDocker(settings(home));
  assert.equal(result.created, true);
  const configPath = join(home, "data", "config.yaml");
  const secretsPath = join(home, "data", "secrets.env");
  const envPath = join(home, "compose.env");
  const [config, secrets, environment] = await Promise.all(
    [configPath, secretsPath, envPath].map((p) => readFile(p, "utf8")),
  );
  assert.equal(parse(config!).providers.local.baseUrl, "http://model.test:8000/v1");
  assert.equal(parse(config!).port, 7800);
  assert.equal(parse(config!).plugins.proactive.settings.enabled, false);
  assert.match(secrets!, /ZORRO_MODEL_KEY=replace-me/);
  assert.match(environment!, /^ZORRO_ACCESS_KEY=[a-f0-9]{64}$/m);
  assert.match(environment!, /^ZORRO_PUBLISH_PORT=17802$/m);
  assert.match(environment!, /with spaces\/data'/);
  for (const file of [configPath, secretsPath, envPath]) assert.equal((await stat(file)).mode & 0o077, 0);
  assert.equal((await stat(home)).mode & 0o077, 0);
  await writeFile(secretsPath, "ZORRO_MODEL_KEY=fixture-kept\n");
  assert.equal((await prepareDocker({ ...settings(home), model: "another" })).created, false);
  assert.equal(await readFile(envPath, "utf8"), environment);
  assert.equal(await readFile(configPath, "utf8"), config);
  assert.match(await readFile(secretsPath, "utf8"), /fixture-kept/);
});
test("bootstrap CLI works from a fresh release with no installed dependencies", {
  skip: process.getuid?.() === 0,
}, async (t) => {
  const root = await dir(t);
  const source = join(root, "init.ts");
  await copyFile(new URL("../scripts/docker-init.ts", import.meta.url), source);
  const home = join(root, "install");
  const result = spawnSync(
    process.execPath,
    [
      source,
      "--home",
      home,
      "--origin",
      origin,
      "--model-url",
      "http://model.test:8000/v1",
      "--model",
      "fixture",
    ],
    { cwd: root, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Created private Docker setup/);
  assert.ok((await stat(join(home, "data", "config.yaml"))).isFile());
});
test("invalid setup arguments fail before creating a directory", async (t) => {
  const root = await dir(t);
  const home = join(root, "invalid");
  for (const bad of [
    { origin: "http://insecure.test" },
    { origin: "https://zorro.example.test/path" },
    { modelUrl: "http://name:secret@model.test/v1" },
    { timezone: "Not/A/Zone" },
    { uid: 0 },
    { publishPort: 22 },
  ]) {
    await assert.rejects(prepareDocker({ ...settings(home), ...bad }));
    await assert.rejects(stat(home), { code: "ENOENT" });
  }
});
test("only authenticated HTTPS app mode may listen on the container interface", async () => {
  assert.equal(appBind({}), "127.0.0.1");
  assert.equal(
    appBind({ ZORRO_APP_BIND: "0.0.0.0", ZORRO_ORIGIN: origin, ZORRO_ACCESS_KEY: key }),
    "0.0.0.0",
  );
  for (const other of [
    {},
    { ZORRO_ORIGIN: "http://bad.test", ZORRO_ACCESS_KEY: key },
    { ZORRO_ORIGIN: origin },
    { ZORRO_ORIGIN: origin, ZORRO_ACCESS_KEY: "short" },
    { ZORRO_ORIGIN: `${origin}/page`, ZORRO_ACCESS_KEY: key },
  ])
    assert.throws(() => appBind({ ZORRO_APP_BIND: "0.0.0.0", ...other }), /authenticated HTTPS/);
  assert.throws(() => appBind({ ZORRO_APP_BIND: "192.0.2.1" }), /must be/);
  assert.throws(() => serve(0, () => new Response(), undefined, {}, "0.0.0.0"), /HTTPS public origin/);
});
function port(server: Server) {
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return address.port;
}
async function stop(server: Server) {
  await new Promise<void>((done) => {
    server.close(() => done());
    server.closeAllConnections();
  });
}
test("the container-mode app guards the loopback backend with origin and cookie", async (t) => {
  let forwarded = 0;
  const backend = await serve(0, () => {
    forwarded++;
    return Response.json({ answer: "fixture" });
  });
  t.after(() => stop(backend));
  const app = await serve(0, gateway(port(backend), origin, key), origin, {}, "0.0.0.0");
  t.after(() => stop(app));
  const address = `http://127.0.0.1:${port(app)}`;
  const host = new URL(origin).host;
  // Fetch deliberately ignores a caller-supplied Host; emulate the documented reverse proxy with HTTP.
  const req = (
    path: string,
    init: { method?: string; headers?: Record<string, string>; body?: string } = {},
  ) =>
    new Promise<Response>((resolve, reject) => {
      const call = request(
        `${address}${path}`,
        { method: init.method, headers: { host, ...init.headers } },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (part: Buffer) => chunks.push(part));
          res.on("error", reject);
          res.on("end", () => {
            const headers = new Headers();
            for (const [name, value] of Object.entries(res.headers))
              if (value !== undefined)
                headers.set(name, typeof value === "string" ? value : value.join(", "));
            resolve(new Response(Buffer.concat(chunks), { status: res.statusCode, headers }));
          });
        },
      );
      call.on("error", reject);
      call.end(typeof init.body === "string" ? init.body : undefined);
    });
  assert.equal((await req("/health")).status, 401);
  assert.equal((await fetch(`${address}/health`)).status, 403);
  assert.equal(forwarded, 0);
  const login = await req("/session", { method: "POST", headers: { origin }, body: `key=${key}` });
  assert.equal(login.status, 303);
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  assert.deepEqual(await (await req("/health", { headers: { cookie } })).json(), { answer: "fixture" });
  assert.equal(forwarded, 1);
  assert.equal((backend.address() as { address: string }).address, "127.0.0.1");
});
test("Compose publishes only the authenticated gateway, separates private state, and does not grant host privileges", async () => {
  const compose = parse(await readFile(new URL("../deploy/compose.yaml", import.meta.url), "utf8"));
  const { core, app } = compose.services;
  assert.ok(core.ports.every((p: string) => p.startsWith("127.0.0.1:") && p.endsWith(":7802")));
  assert.equal(app.network_mode, "service:core");
  assert.equal(app.volumes, undefined);
  assert.equal(core.environment.ZORRO_ACCESS_KEY, undefined);
  assert.equal(core.volumes.length, 1);
  assert.equal(core.volumes[0].target, "/data");
  assert.equal(core.volumes[0].bind.create_host_path, false);
  assert.equal(app.environment.ZORRO_APP_BIND, "0.0.0.0");
  for (const svc of [core, app]) {
    assert.deepEqual(svc.cap_drop, ["ALL"]);
    assert.equal(svc.read_only, true);
    assert.ok(svc.security_opt.includes("no-new-privileges:true"));
    assert.equal(svc.privileged, undefined);
    assert.equal(svc.pid, undefined);
    assert.ok(!JSON.stringify(svc).includes("docker.sock"));
  }
});

test("optional Docker computer gets its own private workspace and authenticated socket, never core state", async (t) => {
  const root = await dir(t);
  const home = join(root, "computer");
  assert.equal((await prepareDocker({ ...settings(home), computer: true })).created, true);
  const config = parse(await readFile(join(home, "data", "config.yaml"), "utf8"));
  assert.equal(config.plugins.workspace.commands.isolation, "computer");
  const env = await readFile(join(home, "compose.env"), "utf8");
  assert.match(env, /^ZORRO_COMPUTER_KEY=[a-f0-9]{64}$/m);
  assert.notEqual(env.match(/^ZORRO_COMPUTER_KEY=(.*)$/m)?.[1], env.match(/^ZORRO_ACCESS_KEY=(.*)$/m)?.[1]);
  for (const folder of ["computer", "computer/work", "computer/rpc"]) {
    assert.equal((await stat(join(home, folder))).mode & 0o077, 0);
  }
  const overlay = parse(await readFile(new URL("../deploy/compose.computer.yaml", import.meta.url), "utf8"));
  const { core, computer } = overlay.services;
  assert.equal(core.volumes.length, 1);
  assert.equal(core.volumes[0].target, "/computer-rpc");
  assert.equal(core.volumes[0].read_only, true);
  assert.deepEqual(computer.volumes.map((v: { target: string }) => v.target).sort(), [
    "/computer-rpc",
    "/work",
  ]);
  assert.ok(computer.volumes.every((v: { bind: { create_host_path: boolean } }) => !v.bind.create_host_path));
  assert.equal(computer.network_mode, "none");
  assert.equal(computer.ports, undefined);
  assert.equal(computer.environment.ZORRO_ACCESS_KEY, undefined);
  assert.equal(computer.environment.ZORRO_MODEL_KEY, undefined);
  assert.equal(computer.read_only, true);
  assert.deepEqual(computer.cap_drop, ["ALL"]);
  assert.ok(computer.security_opt.includes("no-new-privileges:true"));
  assert.equal(computer.privileged, undefined);
  assert.equal(computer.pid, undefined);
  assert.equal(computer.pids_limit, 128);
  assert.equal(computer.mem_limit, "1g");
});
