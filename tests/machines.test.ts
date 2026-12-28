import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { defineTask, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { createMachinesPlugin } from "../plugins/machines/index.ts";
import { operationFor, requestOf } from "../plugins/machines/requests.ts";
import { readSettings } from "../plugins/machines/settings.ts";
import { APPROVED_MS, PENDING_MS, type Requests, type Run, type State } from "../plugins/machines/state.ts";
import {
  type Outcome,
  prepareTarget,
  remoteCommand,
  sshArgs,
  systemTransport,
  type Transport,
} from "../plugins/machines/transport.ts";
import { loadConfig } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import { buildModels } from "../src/models.ts";
import type { Plugin, PluginParts } from "../src/plugin.ts";

type App = Awaited<ReturnType<typeof openZorro>>;
type Options = Parameters<typeof createMachinesPlugin>[0];
const statusCommand = {
  id: "status",
  label: "Print status",
  command: "printf 'synthetic status\\n'",
  consequences: "Prints a synthetic status line.",
};
const windowsCommand = {
  ...statusCommand,
  command: "Write-Output 'synthetic status'",
};

function machinesFor(knownHostsFile: string) {
  return [
    {
      id: "mac",
      label: "MacBook",
      platform: "macos",
      transport: "ssh",
      host: "mac.example.test",
      user: "demo",
      knownHostsFile,
      commands: [statusCommand],
    },
    {
      id: "win",
      label: "GPU tower",
      platform: "windows",
      transport: "ssh",
      host: "192.0.2.10",
      user: "DEMO\\operator",
      port: 2222,
      knownHostsFile,
      allowOneOff: true,
      commands: [windowsCommand],
    },
    {
      id: "linux",
      label: "Linux tower",
      platform: "linux",
      transport: "ssh",
      host: "2001:db8::90",
      user: "demo",
      knownHostsFile,
      allowScheduled: true,
      commands: [statusCommand],
    },
    {
      id: "nas",
      label: "Storage",
      platform: "linux",
      transport: "ssh",
      host: "nas.example.test",
      user: "demo",
      knownHostsFile,
      commands: [statusCommand],
    },
  ];
}

function fixture(t: TestContext, options: Options = {}) {
  const home = mkdtempSync(join(tmpdir(), "zorro-machines-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const knownHostsFile = join(home, "known_hosts");
  writeFileSync(knownHostsFile, "synthetic trust fixture\n");
  const { config } = loadConfig(home);
  config.plugins.machines = { enabled: true, machines: machinesFor(knownHostsFile) };
  let parts: PluginParts | undefined;
  const install = createMachinesPlugin(options);
  const machines: Plugin = async (...args) => {
    parts = await install(...args);
    return parts;
  };
  return {
    home,
    knownHostsFile,
    config,
    parts: () => parts,
    models: buildModels({ ...config, providers: {} }),
    persona: "test",
    plugins: { machines },
  };
}

const simulate = (calls: string[]): Transport => ({
  prepare: prepareTarget,
  async execute(machine, _target, command) {
    calls.push(`${machine.id}:${command}`);
    return { status: "succeeded", exitCode: 0, output: "synthetic private stdout" };
  },
});

async function route(app: App, path: string, body?: unknown) {
  return app.fetch(
    new Request(
      `http://localhost${path}`,
      body === undefined
        ? {}
        : {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          },
    ),
  );
}

async function state(app: App): Promise<State> {
  const result = await route(app, "/machines/state");
  assert.equal(result.status, 200);
  return result.json();
}

async function ask(
  app: App,
  machineId: string,
  fields: { commandId: string; requestId?: string } | { command: string; consequences: string } = {
    commandId: "status",
  },
): Promise<Run> {
  const response = await route(app, "/machines/request", { machineId, ...fields });
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()).run;
}

async function decide(app: App, id: string, decision: "approve" | "deny" = "approve") {
  return route(app, "/machines/decide", { id, decision });
}

async function status(app: App, id: string, expected: Run["status"]): Promise<Run> {
  const end = Date.now() + 3_000;
  while (Date.now() < end) {
    const run = (await state(app)).runs.find((item) => item.id === id);
    if (run?.status === expected) return run;
    await delay(10);
  }
  assert.fail(`Operation ${id} did not reach ${expected}: ${JSON.stringify(await state(app))}`);
}

test("the plugin is off by default and offers no tools", async (t) => {
  const effects: string[] = [];
  const sample = fixture(t, { transport: simulate(effects) });
  delete sample.config.plugins.machines;
  const app = await openZorro(sample);
  try {
    assert.deepEqual(await state(app), { enabled: false, machines: [], runs: [] });
    assert.equal(sample.parts()?.extension, undefined);
    assert.equal(
      (await route(app, "/machines/request", { machineId: "mac", commandId: "status" })).status,
      409,
    );
    assert.deepEqual(effects, []);
  } finally {
    await app.close();
  }
});

test("each approved command binds its exact machine, text and consequences", async (t) => {
  const effects: string[] = [];
  const sample = fixture(t, { transport: simulate(effects) });
  const app = await openZorro(sample);
  try {
    const inventory = await state(app);
    assert.equal(inventory.machines.length, 4);
    assert.equal(inventory.machines.find(({ id }) => id === "linux")?.target, "demo@[2001:db8::90]:22");
    assert.equal(inventory.machines.find(({ id }) => id === "win")?.status, "unchecked");
    assert.ok(
      inventory.machines.every((entry) => !("knownHostsFile" in entry) && !("identityFile" in entry)),
    );
    const command = "Write-Output 'test';\nWrite-Output '日本語'";
    const consequences = "Prints two synthetic lines.";
    const proposed = await ask(app, "win", { command, consequences });
    assert.equal(proposed.status, "pending");
    assert.equal(proposed.target, "DEMO\\operator@192.0.2.10:2222");
    assert.equal(proposed.command, command);
    assert.equal(proposed.consequences, consequences);
    assert.ok(proposed.expiresAt);
    assert.equal("targetKey" in proposed, false);
    assert.equal("policyKey" in proposed, false);
    assert.deepEqual(effects, []);
    const reviewResponse = await route(app, "/machines/requests");
    assert.equal(reviewResponse.headers.get("cache-control"), "no-store");
    const review: Requests = await reviewResponse.json();
    assert.equal(review.runs[0]?.command, command);
    assert.equal(review.runs[0]?.target, proposed.target);
    assert.equal(review.runs[0]?.consequences, consequences);
    const standing = await route(app, "/machines/decide", {
      id: proposed.id,
      decision: "approve",
      standing: true,
    });
    assert.equal(standing.status, 400);
    assert.deepEqual(effects, []);
    assert.equal((await decide(app, proposed.id)).status, 200);
    const run = await status(app, proposed.id, "succeeded");
    assert.equal(run.output, "synthetic private stdout");
    assert.equal(run.exitCode, 0);
    assert.ok(run.decidedAt && run.startedAt && run.endedAt);
    assert.equal(typeof run.durationMs, "number");
    const activity: Requests = await (await route(app, "/machines/requests")).json();
    assert.equal(activity.runs[0]?.exitCode, 0);
    assert.equal(activity.runs[0]?.startedAt, run.startedAt);
    for (const key of [
      "command",
      "commandLabel",
      "target",
      "consequences",
      "output",
      "error",
      "targetKey",
      "policyKey",
    ])
      assert.ok(activity.runs[0] && !(key in activity.runs[0]), key);
    assert.deepEqual(effects, [`win:${command}`]);
    assert.equal((await decide(app, proposed.id)).status, 409);
    assert.equal((await state(app)).machines.find(({ id }) => id === "win")?.status, "reachable");
    const denied = await ask(app, "mac");
    assert.equal((await decide(app, denied.id, "deny")).status, 200);
    await status(app, denied.id, "denied");
    assert.deepEqual(effects, [`win:${command}`]);
  } finally {
    await app.close();
  }
});

test("requests enforce host and policy constraints, plus durable client idempotency", async (t) => {
  const effects: string[] = [];
  const sample = fixture(t, { transport: simulate(effects) });
  const app = await openZorro(sample);
  const candidate = { commandId: "status", requestId: "valid-idempotency-token" };
  let operation: Run;
  try {
    const invalid = [
      [{ machineId: "-h", commandId: "status" }, 400],
      [{ machineId: "unknown", commandId: "status" }, 404],
      [{ machineId: "mac", host: "new.example.test", commandId: "status" }, 400],
      [{ machineId: "mac", commandId: "status", command: "echo a" }, 400],
      [{ machineId: "mac", command: "echo a", consequences: "Prints." }, 403],
      [{ machineId: "win", command: "echo a\u202E", consequences: "Prints." }, 400],
      [{ machineId: "win", command: "🌲".repeat(2_050), consequences: "Prints." }, 400],
      [{ machineId: "win", command: "echo a", consequences: "x".repeat(2_001) }, 400],
    ] as const;
    for (const [body, expected] of invalid)
      assert.equal((await route(app, "/machines/request", body)).status, expected);
    assert.deepEqual((await state(app)).runs, []);
    const pair = await Promise.all([ask(app, "mac", candidate), ask(app, "mac", candidate)]);
    assert.equal(pair[0].id, pair[1].id);
    operation = pair[0];
    assert.equal((await route(app, "/machines/request", { machineId: "linux", ...candidate })).status, 409);
  } finally {
    await app.close();
  }
  const reopened = await openZorro(sample);
  try {
    assert.equal((await ask(reopened, "mac", candidate)).id, operation.id);
    assert.equal((await state(reopened)).runs.length, 1);
    assert.deepEqual(effects, []);
    assert.equal((await decide(reopened, operation.id)).status, 200);
    await status(reopened, operation.id, "succeeded");
    assert.equal((await ask(reopened, "mac", candidate)).status, "succeeded");
    assert.equal(effects.length, 1);
  } finally {
    await reopened.close();
  }
});

test("devices run independently while each device processes one operation at a time", async (t) => {
  const effects: string[] = [];
  const hold = Promise.withResolvers<Outcome>();
  const transport = simulate(effects);
  const execute = transport.execute;
  transport.execute = (machine, target, command, options) => {
    if (machine.id === "win" && command === "Write-Output hold") {
      effects.push("win:held");
      return hold.promise;
    }
    return execute(machine, target, command, options);
  };
  const sample = fixture(t, { transport });
  const app = await openZorro(sample);
  try {
    const first = await ask(app, "win", { command: "Write-Output hold", consequences: "Prints hold." });
    assert.equal((await decide(app, first.id)).status, 200);
    await status(app, first.id, "running");
    const next = await ask(app, "win");
    assert.equal((await decide(app, next.id)).status, 200);
    const elsewhere = await ask(app, "nas");
    assert.equal((await decide(app, elsewhere.id)).status, 200);
    await status(app, elsewhere.id, "succeeded");
    await status(app, next.id, "approved");
    hold.resolve({ status: "succeeded", exitCode: 0 });
    await status(app, next.id, "succeeded");
    assert.deepEqual(effects, ["win:held", `nas:${statusCommand.command}`, `win:${windowsCommand.command}`]);
  } finally {
    hold.resolve({ status: "succeeded" });
    await app.close();
  }
});

test("changed configuration or known host pins invalidate prior requests", async (t) => {
  const effects: string[] = [];
  const sample = fixture(t, { transport: simulate(effects) });
  const app = await openZorro(sample);
  let pending: Run;
  try {
    const invalid = await ask(app, "mac");
    writeFileSync(sample.knownHostsFile, "changed synthetic keys\n");
    assert.equal((await decide(app, invalid.id)).status, 409);
    const blocked = await status(app, invalid.id, "blocked");
    assert.match(blocked.error ?? "", /identity changed/);
    pending = await ask(app, "linux");
  } finally {
    await app.close();
  }
  const edited = machinesFor(sample.knownHostsFile).map((entry) =>
    entry.id === "linux" ? { ...entry, host: "192.0.2.50" } : entry,
  );
  sample.config.plugins.machines = { enabled: true, machines: edited };
  const reopened = await openZorro(sample);
  try {
    await status(reopened, pending.id, "blocked");
    assert.equal((await decide(reopened, pending.id)).status, 409);
    assert.deepEqual(effects, []);
  } finally {
    await reopened.close();
  }
});

test("worker checks trusted host pins again after an approval and before dispatch", async (t) => {
  const effects: string[] = [];
  const hold = Promise.withResolvers<Outcome>();
  const transport = simulate(effects);
  const execute = transport.execute;
  transport.execute = (machine, target, command, options) => {
    if (command === "Write-Output hold") {
      effects.push("win:held");
      return hold.promise;
    }
    return execute(machine, target, command, options);
  };
  const sample = fixture(t, { transport });
  const app = await openZorro(sample);
  try {
    const first = await ask(app, "win", { command: "Write-Output hold", consequences: "Prints hold." });
    assert.equal((await decide(app, first.id)).status, 200);
    await status(app, first.id, "running");
    const behind = await ask(app, "win");
    assert.equal((await decide(app, behind.id)).status, 200);
    writeFileSync(sample.knownHostsFile, "changed synthetic keys\n");
    hold.resolve({ status: "succeeded", exitCode: 0 });
    await status(app, behind.id, "blocked");
    assert.deepEqual(effects, ["win:held"]);
  } finally {
    hold.resolve({ status: "succeeded" });
    await app.close();
  }
});

test("requests and unused approvals expire without execution", async (t) => {
  const effects: string[] = [];
  const hold = Promise.withResolvers<Outcome>();
  const transport = simulate(effects);
  const execute = transport.execute;
  transport.execute = (machine, target, command, options) => {
    if (command === "Write-Output hold") {
      effects.push("win:held");
      return hold.promise;
    }
    return execute(machine, target, command, options);
  };
  let now = Date.now();
  const sample = fixture(t, { transport, clock: () => now });
  const app = await openZorro(sample);
  try {
    const overdue = await ask(app, "linux");
    now += PENDING_MS;
    assert.equal((await decide(app, overdue.id)).status, 409);
    await status(app, overdue.id, "expired");
    const running = await ask(app, "win", { command: "Write-Output hold", consequences: "Prints hold." });
    assert.equal((await decide(app, running.id)).status, 200);
    await status(app, running.id, "running");
    const behind = await ask(app, "win");
    assert.equal((await decide(app, behind.id)).status, 200);
    now += APPROVED_MS;
    hold.resolve({ status: "succeeded", exitCode: 0 });
    await status(app, behind.id, "expired");
    assert.deepEqual(effects, ["win:held"]);
  } finally {
    hold.resolve({ status: "succeeded" });
    await app.close();
  }
});

const placeholder = defineTask({
  name: "test.machine-operation",
  version: 1,
  initial: () => ({ phase: "start" as const }),
  phases: { start: async () => {} },
  abort: async () => {},
});

test("the model proposes once per tool task and receives no command output", async (t) => {
  const effects: string[] = [];
  const sample = fixture(t, { transport: simulate(effects) });
  const app = await openZorro(sample);
  try {
    const tools = sample.parts()?.extension?.tools;
    assert.ok(tools);
    const request = tools.find(({ name }) => name === "machine_request");
    const check = tools.find(({ name }) => name === "machine_status");
    const list = tools.find(({ name }) => name === "machines_list");
    assert.ok(request && check && list);
    const { main, ctx } = app.zorro;
    const taskId = await main.commit(
      (tx) => tx.createTask(placeholder, null, { ownership: { kind: "conversation" } }),
      ctx,
    );
    const api = { taskId, commit: main.commit.bind(main) } as ToolExecutionApi;
    const inventory = JSON.stringify(await list.execute({}, api, ctx));
    assert.match(inventory, /GPU tower/);
    assert.doesNotMatch(inventory, /192\.0\.2\.10/);
    const args = { machineId: "mac", commandId: "status" };
    const proposal = await request.execute(args, api, ctx);
    assert.deepEqual(await request.execute(args, api, ctx), proposal);
    const current = (await state(app)).runs;
    assert.equal(current.length, 1);
    assert.match(
      JSON.stringify(proposal),
      /Operation [a-f0-9-]+ waits for the owner's approval at \/machines\./,
    );
    const run = current[0]!;
    assert.equal(run.source, "assistant");
    assert.deepEqual(effects, []);
    assert.equal((await decide(app, run.id)).status, 200);
    await status(app, run.id, "succeeded");
    const report = JSON.stringify(await check.execute({ id: run.id }, api, ctx));
    assert.match(report, /is succeeded/);
    assert.doesNotMatch(report, /private stdout|printf|demo@/);
    const ownerless = await app.zorro.conversation("ownerless");
    const foreignTask = await ownerless.commit(
      (tx) => tx.createTask(placeholder, null, { ownership: { kind: "conversation" } }),
      ctx,
    );
    const foreignApi = { taskId: foreignTask, commit: ownerless.commit.bind(ownerless) } as ToolExecutionApi;
    const refused = await request.execute(args, foreignApi, ctx);
    assert.equal(refused.isError, true);
    assert.match(JSON.stringify(refused), /Machine operation refused\./);
    const policy = await request.execute(
      { machineId: "mac", command: "echo synthetic", consequences: "Prints a line." },
      {
        ...api,
        taskId: await main.commit(
          (tx) => tx.createTask(placeholder, null, { ownership: { kind: "conversation" } }),
          ctx,
        ),
      },
      ctx,
    );
    assert.equal(policy.isError, true);
    assert.match(JSON.stringify(policy), /Machine operation refused\./);
    assert.equal((await state(app)).runs.length, 1);
  } finally {
    await app.close();
  }
});

test("SSH arguments freeze the target and use strict noninteractive pinned transport", () => {
  const configured = readSettings({ enabled: true, machines: machinesFor("/synthetic/host pins") });
  const windows = configured.machines.find(({ id }) => id === "win");
  assert.ok(windows?.transport === "ssh");
  const command = "Write-Output 'A&B; $literal'\nWrite-Output '日'";
  const args = sshArgs(windows, "/synthetic/host pins", command);
  assert.deepEqual(args.slice(-3, -1), ["--", "192.0.2.10"]);
  assert.deepEqual(args.slice(0, 4), ["-F", "/dev/null", "-n", "-T"]);
  for (const flag of [
    "BatchMode=yes",
    "StrictHostKeyChecking=yes",
    'UserKnownHostsFile="/synthetic/host pins"',
    "PasswordAuthentication=no",
    "KbdInteractiveAuthentication=no",
    "ClearAllForwardings=yes",
    "ForwardAgent=no",
    "ControlPath=none",
    "ProxyCommand=none",
    "UpdateHostKeys=no",
  ])
    assert.ok(args.includes(flag), flag);
  const actual = args.at(-1);
  assert.match(
    actual ?? "",
    /^powershell\.exe -NoLogo -NoProfile -NonInteractive -OutputFormat Text -EncodedCommand /,
  );
  assert.equal(Buffer.from(actual?.split(" ").at(-1) ?? "", "base64").toString("utf16le"), command);

  const literal = "printf '%s\\n' \"a'\\$HOME & ; \\\\ end\"\nprintf '%s' 'second line'";
  const local = spawnSync("/bin/sh", ["-c", remoteCommand("linux", literal)], { encoding: "utf8" });
  assert.equal(local.status, 0, local.stderr);
  assert.equal(local.stdout, "a'$HOME & ; \\ end\nsecond line");

  const linux = configured.machines.find(({ id }) => id === "linux");
  assert.ok(linux?.allowScheduled);
  assert.equal(
    operationFor(requestOf({ machineId: "linux", commandId: "status" }, false), linux, true).command,
    statusCommand.command,
  );
  assert.throws(() =>
    operationFor(
      requestOf({ machineId: "linux", command: "echo a", consequences: "Prints" }, false),
      linux,
      true,
    ),
  );
});

test("a local profile can run only on its declared backend platform", () => {
  const local = (platform: string) => ({
    enabled: true,
    machines: [{ id: "backend", label: "My backend", transport: "local", platform }],
  });
  assert.equal(readSettings(local("linux"), "linux").enabled, true);
  assert.equal(readSettings(local("macos"), "darwin").enabled, true);
  assert.equal(readSettings(local("linux"), "darwin").enabled, false);
  assert.equal(readSettings(local("macos"), "linux").enabled, false);
  assert.equal(readSettings(local("windows"), "win32").enabled, false);
});

test("local synthetic operations preserve exact shell text and bound output and duration", async (t) => {
  const { home } = fixture(t);
  const configured = readSettings(
    {
      enabled: true,
      machines: [
        {
          id: "local",
          label: "Synthetic Mac",
          platform: "macos",
          transport: "local",
          maxOutputBytes: 128,
        },
      ],
    },
    "darwin",
  );
  const machine = configured.machines[0];
  assert.ok(machine?.transport === "local");
  const target = await prepareTarget(machine, home);
  const options = { home, timeoutMs: 2_000, signal: new AbortController().signal };
  const output = await systemTransport.execute(machine, target, `printf '%s' '${"é".repeat(100)}'`, options);
  assert.equal(output.status, "succeeded");
  assert.equal(output.truncated, true);
  assert.equal(output.output, "é".repeat(64));
  const failure = await systemTransport.execute(machine, target, "printf synthetic >&2; exit 12", options);
  assert.equal(failure.status, "failed");
  assert.equal(failure.exitCode, 12);
  assert.equal(failure.output, "synthetic");
  const timeout = await systemTransport.execute(machine, target, "sleep 10", { ...options, timeoutMs: 120 });
  assert.equal(timeout.status, "uncertain");
  assert.match(timeout.error ?? "", /timed out after 120 ms/);
});

test("after a process crash, claimed work becomes uncertain and approved work resumes once", async (t) => {
  const effects: string[] = [];
  const sample = fixture(t, { transport: simulate(effects) });
  const childSource = `
    import { setTimeout } from "node:timers/promises";
    import { createMachinesPlugin } from "./plugins/machines/index.ts";
    import { prepareTarget } from "./plugins/machines/transport.ts";
    import { loadConfig } from "./src/config.ts";
    import { openZorro } from "./src/kernel.ts";
    import { buildModels } from "./src/models.ts";

    const { config, home } = loadConfig(process.argv[1]);
    config.plugins.machines = JSON.parse(process.argv[2]);
    const machines = createMachinesPlugin({ transport: {
      prepare: prepareTarget,
      execute: async () => new Promise(() => {}),
    } });
    const app = await openZorro({ config, home, models: buildModels({ ...config, providers: {} }),
      persona: "test", plugins: { machines } });
    for (const requestId of ["crash-claimed", "crash-unclaimed"]) {
      const handle = (endpoint, body) => app.fetch(new Request("http://localhost/machines/" + endpoint, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      }));
      const response = await handle("request", { machineId: "mac", commandId: "status", requestId });
      if (!response.ok) throw new Error(await response.text());
      const { run } = await response.json();
      const decision = await handle("decide", { id: run.id, decision: "approve" });
      if (!decision.ok) throw new Error(await decision.text());
    }
    for (let index = 0; index < 300; index++) {
      const result = await app.fetch(new Request("http://localhost/machines/state"));
      const { runs } = await result.json();
      if (runs.some((run) => run.status === "running") && runs.some((run) => run.status === "approved"))
        process.kill(process.pid, "SIGKILL");
      await setTimeout(10);
    }
    throw new Error("Did not see running and approved operations");
  `;
  const child = spawn(
    process.execPath,
    ["--input-type=module", "-e", childSource, sample.home, JSON.stringify(sample.config.plugins.machines)],
    { cwd: join(import.meta.dirname, ".."), stdio: ["ignore", "ignore", "pipe"] },
  );
  const stderr: Buffer[] = [];
  child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
  const guard = setTimeout(() => child.kill("SIGKILL"), 5_000);
  const [code, signal] = await once(child, "close");
  clearTimeout(guard);
  assert.equal(code, null, Buffer.concat(stderr).toString());
  assert.equal(signal, "SIGKILL");
  const reopened = await openZorro(sample);
  try {
    const claimed = await ask(reopened, "mac", { commandId: "status", requestId: "crash-claimed" });
    assert.equal(claimed.status, "uncertain");
    const queued = await ask(reopened, "mac", { commandId: "status", requestId: "crash-unclaimed" });
    await status(reopened, queued.id, "succeeded");
    assert.deepEqual(effects, [`mac:${statusCommand.command}`]);
    assert.equal((await decide(reopened, claimed.id)).status, 409);
  } finally {
    await reopened.close();
  }
});
