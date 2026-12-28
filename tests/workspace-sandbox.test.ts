import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { runCommand } from "../plugins/workspace/commands.ts";
import workspace from "../plugins/workspace/index.ts";
import { BWRAP, commandIsolation, sandboxed } from "../plugins/workspace/sandbox.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";

type App = Awaited<ReturnType<typeof openZorro>>;

/**
 * Stands in for bubblewrap: it records how it was called and runs the command in the folder that would be bound. It
 * isolates nothing. With a file named "broken" beside it, it fails the way the real one does.
 */
const FAKE = `#!/bin/sh
here=\${0%/*}
echo call >> "$here/calls"
printf '%s\\n' "$@" > "$here/args"
env > "$here/env"
if [ -e "$here/broken" ]; then
  echo "bwrap: setting up uid map: Permission denied" >&2
  exit 1
fi
while [ "$1" != "--" ]; do
  if [ "$1" = "--bind" ]; then root=$2; fi
  shift
done
shift
cd "$root" && exec "$@"
`;

const BOXED = { enabled: true, isolation: "bubblewrap", timeoutSeconds: 10 };
const RAW = { enabled: true, isolation: "none", timeoutSeconds: 10 };

function fixture(t: TestContext) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "zorro-sandbox-")));
  const home = join(base, "home");
  const fake = join(base, "fake");
  mkdirSync(home);
  mkdirSync(fake);
  const bwrap = join(fake, "bwrap");
  writeFileSync(bwrap, FAKE, { mode: 0o755 });
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  let app: App | undefined;
  t.after(async () => {
    await app?.close();
    rmSync(base, { recursive: true, force: true });
  });
  const running = () => {
    assert.ok(app);
    return app;
  };
  const request = async (path: string, init?: RequestInit) =>
    running().fetch(new Request(`http://localhost/workspace${path && `/${path}`}`, init));
  const post = (path: string, body: unknown) =>
    request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const commands = async () => (await (await request("activity")).json()).commands;
  return {
    base,
    home,
    bwrap,
    root: join(home, "workspace"),
    broken: join(fake, "broken"),
    recorded: (name: "calls" | "args" | "env") => readFileSync(join(fake, name), "utf8"),
    request,
    post,
    commands,
    async open(setting: object, program = bwrap) {
      await app?.close();
      app = undefined;
      const config: Config = {
        owner: "Owner",
        timezone: "UTC",
        port: 7800,
        model: `${model.provider}/${model.id}`,
        thinking: "off",
        providers: {},
        plugins: { workspace: { commands: setting } },
      };
      app = await openZorro({
        config,
        home,
        models,
        persona: "test",
        plugins: { workspace: (zorro, options) => workspace(zorro, options, program) },
      });
    },
    /** Has the model propose a command. Returns the tool's answer and the newest request. */
    async propose(command: string) {
      let answer = "";
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall("workspace_run", { command, reason: "Fixture" }), {
          stopReason: "toolUse",
        }),
        (context: { messages: readonly { content?: unknown }[] }) => {
          answer = JSON.stringify(context.messages.at(-1)?.content);
          return fauxAssistantMessage("Asked.");
        },
      ]);
      const { main, ctx, message } = running().zorro;
      const submission = await main.submit(message("Run it.", "owner"), ctx);
      assert.equal((await submission.wait(ctx)).status, "done");
      return { answer, run: (await commands()).runs[0] };
    },
    decide: async (id: string, decision = "approve") =>
      (await post("commands/decide", { id, decision })).status,
    async reaches(id: string, status: string) {
      for (const end = Date.now() + 8_000; Date.now() < end; await delay(20)) {
        const run = (await commands()).runs.find((entry: { id: string }) => entry.id === id);
        if (run?.status === status) return run;
      }
      return assert.fail(`The command did not reach ${status}`);
    },
  };
}

const shell = { skip: process.platform === "win32" || process.getuid?.() === 0, timeout: 30_000 };

test("isolation is chosen by name, and a misspelt setting is refused", () => {
  assert.equal(commandIsolation({ enabled: true }), "none");
  assert.equal(commandIsolation(RAW), "none");
  assert.equal(commandIsolation(BOXED), "bubblewrap");
  assert.equal(commandIsolation({ enabled: true, isolation: "computer" }), "computer");
  for (const bad of [
    { enabled: true, isolation: "bwrap" },
    { enabled: true, isolation: true },
    { enabled: true, isolation: null },
    { enabled: true, isolaton: "bubblewrap" },
  ])
    assert.throws(() => commandIsolation(bad), /workspace\.commands/);
});

test("the sandbox binds the workspace, a read-only system and nothing else", async () => {
  const root = "/home/someone/.zorro/workspace";
  const { file, args, cwd, env } = await sandboxed("/fixture/bwrap", root, "echo hello");
  assert.equal(file, "/fixture/bwrap");
  assert.equal(cwd, "/");
  assert.deepEqual(args.slice(args.indexOf("--")), ["--", "/bin/sh", "-c", "echo hello"]);
  const flags = args.slice(0, args.indexOf("--"));
  for (const flag of ["--unshare-user", "--unshare-all", "--die-with-parent"])
    assert.ok(flags.includes(flag));
  assert.ok(!flags.includes("--share-net"));

  // One writable bind, and every other source is part of the system.
  const sources = (kind: string) => flags.flatMap((flag, i) => (flag === kind ? [flags[i + 1]!] : []));
  assert.deepEqual(sources("--bind"), [root]);
  assert.deepEqual(sources("--dev-bind"), []);
  for (const source of [...sources("--ro-bind"), ...sources("--ro-bind-try")])
    assert.match(source, /^\/(usr|bin|sbin|lib|lib32|lib64|etc\/(alternatives|ld\.so\.cache|localtime))$/);

  // The reserved folder is covered after the workspace is bound, or the cover would be below it.
  const cover = flags.lastIndexOf("--tmpfs");
  assert.equal(flags[cover + 1], "/workspace/.zorro");
  assert.ok(cover > flags.indexOf("--bind"));
  assert.ok(flags.indexOf("--remount-ro") > cover);
  assert.doesNotMatch(JSON.stringify(env), /someone/);
  assert.deepEqual(Object.keys(env).sort(), ["HOME", "LANG", "PATH", "TERM", "TMPDIR"]);

  await assert.rejects(sandboxed(BWRAP, "/usr/local/zorro/workspace", "true"), /under \/usr/);
});

test("an approved command runs once, through bubblewrap, with a clean environment", shell, async (t) => {
  const { open, propose, decide, reaches, commands, recorded, root } = fixture(t);
  process.env.ZORRO_FIXTURE_SECRET = "do-not-pass-on";
  t.after(() => {
    delete process.env.ZORRO_FIXTURE_SECRET;
  });
  await open(BOXED);
  const { enabled, isolation, unavailable } = await commands();
  assert.deepEqual([enabled, isolation, unavailable], [true, "bubblewrap", null]);

  const { run } = await propose("echo ran >> count.txt");
  assert.equal(run.isolation, "bubblewrap");
  // The same request again is the same request.
  assert.match((await propose("echo ran >> count.txt")).answer, new RegExp(run.id));
  assert.equal((await commands()).runs.length, 1);

  const answers = await Promise.all([decide(run.id), decide(run.id), decide(run.id)]);
  assert.deepEqual(answers.sort(), [200, 409, 409]);
  await reaches(run.id, "succeeded");
  assert.equal(await decide(run.id), 409);
  assert.equal(readFileSync(join(root, "count.txt"), "utf8"), "ran\n");
  assert.ok(recorded("args").includes(`--bind\n${root}\n/workspace\n`));
  assert.match(recorded("env"), /^HOME=\/workspace$/m);
  assert.doesNotMatch(recorded("env"), /do-not-pass-on|ZORRO_/);
});

test("nothing runs while the sandbox does not work, and requests keep waiting", shell, async (t) => {
  const { open, propose, decide, reaches, commands, broken, root, base } = fixture(t);
  await open(BOXED);
  const { run } = await propose("echo ran >> count.txt");

  writeFileSync(broken, "");
  assert.equal(await decide(run.id), 503);
  let view = await commands();
  assert.equal(view.runs[0].status, "pending");
  assert.match(view.unavailable, /nothing runs/);
  assert.doesNotMatch(JSON.stringify(view), /uid map/);
  assert.match((await propose("echo more")).answer, /nothing runs/);
  assert.equal((await commands()).runs.length, 1);

  // The same at start, and without the program at all. A request can still be denied.
  await open(BOXED, join(base, "missing", "bwrap"));
  view = await commands();
  assert.match(view.unavailable, /nothing runs/);
  assert.equal(await decide(run.id), 503);
  assert.equal(existsSync(join(root, "count.txt")), false);
  rmSync(broken);
  await open(BOXED);
  const { run: unwanted } = await propose("echo unwanted > count.txt");
  await open(BOXED, join(base, "missing", "bwrap"));
  assert.equal(await decide(unwanted.id, "deny"), 200);

  await open(BOXED);
  assert.equal(await decide(run.id), 200);
  await reaches(run.id, "succeeded");
  assert.equal(readFileSync(join(root, "count.txt"), "utf8"), "ran\n");
  assert.equal((await commands()).unavailable, null);
});

test("a request does not carry over to another isolation", shell, async (t) => {
  const { open, propose, decide, reaches, recorded, root } = fixture(t);
  await open(BOXED);
  const { run } = await propose("echo ran >> count.txt");
  await open(RAW);
  assert.match((await reaches(run.id, "interrupted")).error, /isolation/);
  assert.equal(await decide(run.id), 409);
  assert.equal(existsSync(join(root, "count.txt")), false);

  // Without isolation the record says so, and bubblewrap is not involved.
  const before = recorded("calls");
  const raw = await propose("echo raw >> count.txt");
  assert.equal(raw.run.isolation, "none");
  await open(RAW);
  assert.equal(await decide(raw.run.id), 200);
  await reaches(raw.run.id, "succeeded");
  assert.equal(recorded("calls"), before);
  assert.equal(readFileSync(join(root, "count.txt"), "utf8"), "raw\n");
});

test("files are out of reach while a sandboxed command runs", shell, async (t) => {
  const { open, propose, decide, reaches, request, post, base, root } = fixture(t);
  await open(BOXED);
  const outside = join(base, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "private.txt"), "outside");
  const upload = async (path: string) =>
    (await request(`upload?path=${path}`, { method: "POST", body: "mine" })).status;
  assert.equal(await upload("notes/private.txt"), 200);

  const { run } = await propose("touch started; while [ ! -e go ]; do sleep 0.1; done");
  assert.equal(await decide(run.id), 200);
  for (const end = Date.now() + 8_000; !existsSync(join(root, "started")); await delay(20))
    assert.ok(Date.now() < end, "The command did not start");

  // What a hostile command would do between a check and its use.
  rmSync(join(root, "notes"), { recursive: true });
  symlinkSync(outside, join(root, "notes"));
  assert.equal(await upload("notes/private.txt"), 409);
  assert.equal((await request("list")).status, 409);
  assert.equal((await request("file?path=notes/private.txt")).status, 409);
  assert.equal((await post("trash", { path: "started" })).status, 409);
  assert.equal((await post("move", { from: "started", to: "moved" })).status, 409);

  writeFileSync(join(root, "go"), "");
  await reaches(run.id, "succeeded");
  // The link is still there, and is now found and refused like any other.
  assert.equal(await upload("notes/private.txt"), 409);
  assert.equal(readFileSync(join(outside, "private.txt"), "utf8"), "outside");
  assert.equal(await upload("other.txt"), 200);
  assert.equal((await post("trash", { path: "started" })).status, 200);
});

test("the time limit and stopping end the whole process tree", shell, async (t) => {
  const { open, propose, decide, reaches, post, request, bwrap, root } = fixture(t);
  await open(BOXED);
  const options = { cwd: root, tmp: join(root, ".zorro/tmp"), signal: new AbortController().signal, bwrap };
  const slow = await runCommand("(sleep 2; echo late > late.txt) & sleep 20", { ...options, seconds: 1 });
  assert.equal(slow.ended, "timeout");
  await delay(1_500);
  assert.equal(existsSync(join(root, "late.txt")), false);

  const { run } = await propose("sleep 30");
  assert.equal(await decide(run.id), 200);
  await reaches(run.id, "running");
  assert.equal((await post("commands/stop", { id: run.id })).status, 200);
  await reaches(run.id, "stopped");
  assert.equal((await request("list")).status, 200);
});

test("the page tells the three modes apart", async (t) => {
  const { open, request } = fixture(t);
  await open({ enabled: false });
  const response = await request("");
  assert.equal(response.status, 200);
  const page = await response.text();
  // Until the page knows the mode, it shows the warning.
  assert.match(page, /id="raw" class="warn"><strong>This is not a sandbox/);
  assert.match(page, /id="boxed" hidden>/);
  assert.match(page, /id="computer" hidden>/);
  assert.match(
    page,
    /boxed \? "Run once in the sandbox" : computer \? "Run once in the dedicated computer" : "Run once as my user"/,
  );
});

/** Whether this computer lets bubblewrap make its namespaces. */
function works() {
  const flags = "--unshare-user --unshare-all --ro-bind / / --proc /proc".split(" ");
  return process.platform === "linux" && spawnSync(BWRAP, [...flags, "true"]).status === 0;
}

test("the real bubblewrap keeps a command in", { ...shell, skip: shell.skip || !works() }, async (t) => {
  const { open, home, root } = fixture(t);
  await open(BOXED, BWRAP);
  writeFileSync(join(home, "secrets.env"), "KEY=do-not-read");
  writeFileSync(join(root, ".zorro/trash/kept"), "do-not-read");
  const run = (command: string) =>
    runCommand(command, {
      cwd: root,
      tmp: join(root, ".zorro/tmp"),
      seconds: 5,
      signal: new AbortController().signal,
      bwrap: BWRAP,
    });

  const inside = await run("pwd; echo made > made.txt; cat made.txt");
  assert.deepEqual([inside.exitCode, inside.output], [0, "/workspace\nmade\n"]);
  assert.equal(readFileSync(join(root, "made.txt"), "utf8"), "made\n");

  const blocked = await run(`cat '${home}/secrets.env'; ls -A .zorro; ls /home /root`);
  assert.notEqual(blocked.exitCode, 0);
  assert.doesNotMatch(blocked.output, /do-not-read|trash/);
  assert.notEqual((await run("touch .zorro/planted")).exitCode, 0);
  assert.notEqual((await run("touch /usr/planted")).exitCode, 0);
  assert.equal(readFileSync(join(root, ".zorro/trash/kept"), "utf8"), "do-not-read");

  // Loopback is the only network device.
  assert.match((await run("tail -n +3 /proc/net/dev")).output, /^\s*lo:[^\n]*\n$/);

  // A process in a session of its own ends too.
  const left = await run("setsid sh -c 'sleep 1; echo late > late.txt' >/dev/null 2>&1 & echo started");
  assert.equal(left.ended, "exit");
  await delay(1_800);
  assert.equal(existsSync(join(root, "late.txt")), false);
});

test(
  "computer mode uses a separate workspace, exact approval, and never falls back when unavailable",
  shell,
  async (t) => {
    const f = fixture(t);
    const { serveComputer } = await import("../plugins/workspace/computer-server.ts");
    const { randomBytes } = await import("node:crypto");
    const computerRoot = mkdtempSync("/tmp/zorro-c-");
    const computer = join(computerRoot, "work");
    const socket = join(computerRoot, "rpc");
    const tmp = join(computerRoot, "tmp");
    mkdirSync(computer);
    mkdirSync(tmp);
    const key = randomBytes(32).toString("hex");
    const previous = [process.env.ZORRO_COMPUTER_SOCKET, process.env.ZORRO_COMPUTER_KEY];
    process.env.ZORRO_COMPUTER_SOCKET = socket;
    process.env.ZORRO_COMPUTER_KEY = key;
    let worker = await serveComputer({ socket, key, workspace: computer, tmp });
    t.after(async () => {
      await worker.close();
      rmSync(computerRoot, { recursive: true, force: true });
      for (const [i, name] of ["ZORRO_COMPUTER_SOCKET", "ZORRO_COMPUTER_KEY"].entries()) {
        if (previous[i] === undefined) delete process.env[name];
        else process.env[name] = previous[i];
      }
    });
    const setting = { enabled: true, isolation: "computer", timeoutSeconds: 5 };
    await f.open(setting);
    assert.equal((await f.commands()).isolation, "computer");
    const first = await f.propose("printf approved > marker; cat marker");
    assert.equal(first.run.isolation, "computer");
    assert.equal(first.run.status, "pending");
    assert.ok(!existsSync(join(computer, "marker")));
    assert.equal(await f.decide(first.run.id), 200);
    assert.equal((await f.reaches(first.run.id, "succeeded")).output, "approved");
    assert.equal(readFileSync(join(computer, "marker"), "utf8"), "approved");
    assert.ok(!existsSync(join(f.root, "marker")));
    assert.equal(await f.decide(first.run.id), 409);
    const interrupted = await f.propose("touch started; sleep 2; touch too-late");
    assert.equal(await f.decide(interrupted.run.id), 200);
    await f.reaches(interrupted.run.id, "running");
    for (const end = Date.now() + 1000; !existsSync(join(computer, "started")) && Date.now() < end; )
      await delay(20);
    assert.ok(existsSync(join(computer, "started")));
    assert.equal((await f.post("commands/stop", { id: interrupted.run.id })).status, 200);
    const uncertain = await f.reaches(interrupted.run.id, "interrupted");
    assert.match(uncertain.error, /completion was not confirmed/);
    const pending = await f.propose("touch cannot-fallback");
    await worker.close();
    assert.equal(await f.decide(pending.run.id), 503);
    assert.ok(!existsSync(join(f.root, "cannot-fallback")));
    assert.equal((await f.commands()).runs[0].status, "pending");
    // A new installation identity makes old pending requests unusable, even though the mode is unchanged.
    const newKey = randomBytes(32).toString("hex");
    process.env.ZORRO_COMPUTER_KEY = newKey;
    worker = await serveComputer({ socket, key: newKey, workspace: computer, tmp });
    await f.open(setting);
    assert.equal((await f.commands()).runs[0].status, "interrupted");
    assert.equal(await f.decide(pending.run.id), 409);
    assert.ok(!existsSync(join(computer, "cannot-fallback")));
  },
);
