import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { serveComputer } from "../plugins/workspace/computer-server.ts";
import { ComputerTransport, computerTarget } from "../plugins/workspace/computer-transport.ts";

const unix = { skip: process.platform === "win32" || process.getuid?.() === 0, timeout: 15000 };
async function fixture(t: TestContext) {
  // UNIX socket paths have short platform limits.
  const root = await mkdtemp("/tmp/zorro-c-");
  const workspace = join(root, "work");
  const tmp = join(root, "tmp");
  const socket = join(root, "rpc");
  await mkdir(workspace);
  await mkdir(tmp);
  const key = randomBytes(32).toString("hex");
  const env = { ZORRO_COMPUTER_SOCKET: socket, ZORRO_COMPUTER_KEY: key };
  const target = computerTarget(env)!;
  let worker: Awaited<ReturnType<typeof serveComputer>> | undefined;
  t.after(async () => {
    await worker?.close();
    await rm(root, { recursive: true, force: true });
  });
  return {
    root,
    workspace,
    socket,
    env,
    target,
    client: new ComputerTransport(target),
    async start() {
      worker = await serveComputer({ socket, key, workspace, tmp });
    },
    async stop() {
      await worker?.close();
      worker = undefined;
    },
  };
}
const signal = () => new AbortController().signal;

test("computer target requires an absolute socket and installation-specific key", () => {
  assert.equal(computerTarget({}), undefined);
  assert.equal(
    computerTarget({ ZORRO_COMPUTER_SOCKET: "relative", ZORRO_COMPUTER_KEY: "a".repeat(64) }),
    undefined,
  );
  assert.equal(computerTarget({ ZORRO_COMPUTER_SOCKET: "/socket", ZORRO_COMPUTER_KEY: "short" }), undefined);
  const a = computerTarget({ ZORRO_COMPUTER_SOCKET: "/socket", ZORRO_COMPUTER_KEY: "a".repeat(64) })!;
  const b = computerTarget({ ZORRO_COMPUTER_SOCKET: "/socket", ZORRO_COMPUTER_KEY: "b".repeat(64) })!;
  assert.notEqual(a.identity, b.identity);
  assert.notEqual(a.identity, a.key);
});

test(
  "worker rejects unauthorized calls, retains files and refuses duplicate claims across restarts",
  unix,
  async (t) => {
    const f = await fixture(t);
    await f.start();
    assert.equal((await stat(f.socket)).mode & 0o777, 0o600);
    assert.equal(await f.client.health(signal()), true);
    const other = new ComputerTransport({ ...f.target, key: randomBytes(32).toString("hex") });
    assert.equal(await other.health(signal()), false);
    await assert.rejects(other.run(randomUUID(), "printf wrong >> result", 2, signal()));
    await assert.rejects(stat(join(f.workspace, "result")), { code: "ENOENT" });
    const id = randomUUID();
    const result = await f.client.run(id, "printf correct >> result; cat result", 2, signal());
    assert.deepEqual(result, { ended: "exit", exitCode: 0, output: "correct", truncated: false });
    await assert.rejects(f.client.run(id, "printf duplicate >> result", 2, signal()));
    await f.stop();
    assert.equal(await f.client.health(signal()), false);
    await f.start();
    await assert.rejects(f.client.run(id, "printf duplicate >> result", 2, signal()));
    assert.equal(await readFile(join(f.workspace, "result"), "utf8"), "correct");
    assert.equal((await f.client.run(randomUUID(), "cat result", 2, signal())).output, "correct");
  },
);

test("malformed, unsigned or wrong-identity worker replies never count as success", unix, async (t) => {
  const f = await fixture(t);
  const fake = createServer((_req, res) => {
    res.end(JSON.stringify({ protocol: 1, ended: "exit", exitCode: 0, output: "forged", truncated: false }));
  });
  await new Promise<void>((resolve) => fake.listen(f.socket, resolve));
  t.after(() => new Promise<void>((resolve) => fake.close(() => resolve())));
  assert.equal(await f.client.health(signal()), false);
  await assert.rejects(f.client.run(randomUUID(), "true", 2, signal()), /not authenticated/);
});

test("worker refuses non-socket paths and an already listening instance", unix, async (t) => {
  const f = await fixture(t);
  await writeFile(f.socket, "keep");
  await assert.rejects(f.start(), /non-socket/);
  assert.equal(await readFile(f.socket, "utf8"), "keep");
  await rm(f.socket);
  await f.start();
  const duplicate = serveComputer({
    socket: f.socket,
    key: f.target.key,
    workspace: f.workspace,
    tmp: join(f.root, "tmp"),
  });
  await assert.rejects(duplicate, /already listening/);
  assert.equal(await f.client.health(signal()), true);
});

test(
  "worker limits output and time; abort disconnects without retry or delayed file write",
  unix,
  async (t) => {
    const f = await fixture(t);
    await f.start();
    const output = await f.client.run(randomUUID(), "yes x | head -c 40000", 2, signal());
    assert.equal(output.truncated, true);
    assert.equal(output.output.length, 16 * 1024);
    const timed = await f.client.run(randomUUID(), "sleep 3; touch timed", 1, signal());
    assert.equal(timed.ended, "timeout");
    const controller = new AbortController();
    const id = randomUUID();
    const pending = f.client.run(id, "touch started; sleep 3; touch aborted", 5, controller.signal);
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !(await stat(join(f.workspace, "started")).catch(() => undefined)))
      await delay(20);
    assert.ok(await stat(join(f.workspace, "started")));
    controller.abort();
    await assert.rejects(pending);
    await delay(3300);
    await assert.rejects(stat(join(f.workspace, "timed")), { code: "ENOENT" });
    await assert.rejects(stat(join(f.workspace, "aborted")), { code: "ENOENT" });
    await assert.rejects(f.client.run(id, "touch replayed", 2, signal()));
    await assert.rejects(stat(join(f.workspace, "replayed")), { code: "ENOENT" });
  },
);

test("worker never accepts an unauthenticated raw request", unix, async (t) => {
  const f = await fixture(t);
  await f.start();
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const call = request({ socketPath: f.socket, path: "/run", method: "POST" }, (res) => {
      res.resume();
      res.once("end", () => resolve(res.statusCode));
    });
    call.once("error", reject);
    call.end(JSON.stringify({ id: randomUUID(), command: "touch bypass", seconds: 1, protocol: 1 }));
  });
  assert.equal(status, 401);
  await assert.rejects(stat(join(f.workspace, "bypass")), { code: "ENOENT" });
});
