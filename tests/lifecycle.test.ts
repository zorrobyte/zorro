/** Starting and stopping: one Zorro per home, nothing left open after a failed start, and an end that always comes. */
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { clientRoutes } from "../app/assets.ts";
import { loadConfig } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import { acquireLease } from "../src/lease.ts";
import { createTeardown, listen, within } from "../src/lifecycle.ts";
import { buildModels } from "../src/models.ts";
import type { Plugin, Zorro } from "../src/plugin.ts";
import { serve } from "../src/server.ts";

const ROOT = join(import.meta.dirname, "..");

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "zorro-lifecycle-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const home = join(root, "home");
  const { config } = loadConfig(home);
  const open = (plugins: Record<string, Plugin> = {}, at = home) =>
    openZorro({
      home: at,
      config,
      models: buildModels({ ...config, providers: {} }),
      persona: "test",
      plugins,
    });
  return { root, home, config, open };
}

/** Opens this test's apps without the web client, or with it. */
function setApiOnly(t: TestContext, on: boolean) {
  const inherited = process.env.ZORRO_API_ONLY;
  t.after(() => {
    if (inherited === undefined) delete process.env.ZORRO_API_ONLY;
    else process.env.ZORRO_API_ONLY = inherited;
  });
  if (on) process.env.ZORRO_API_ONLY = "1";
  else delete process.env.ZORRO_API_ONLY;
}

/** What the scripts below start with. The home is their only argument. */
const PRELUDE = `
  import { loadConfig } from "./src/config.ts";
  import { openZorro } from "./src/kernel.ts";
  import { listen, run } from "./src/lifecycle.ts";
  import { buildModels } from "./src/models.ts";
  const { home, config } = loadConfig(process.argv[1]);
  const open = (plugins) => openZorro({ home, config, models: buildModels({ ...config, providers: {} }),
    persona: "test", plugins });
  const start = async (plugins) => {
    const service = await listen(await open(plugins), 0);
    console.log("port=" + service.server.address().port + ";");
    return service;
  };
`;

function watch(t: TestContext, child: ChildProcess) {
  let output = "";
  let ended = false;
  for (const stream of [child.stdout!, child.stderr!])
    stream.on("data", (chunk) => {
      output += chunk;
    });
  const end = once(child, "close").then(([code, signal]) => {
    ended = true;
    return { code: code as number | null, signal: signal as string | null };
  });
  t.after(async () => {
    child.kill("SIGKILL");
    await end;
  });
  /** Waits until the process has printed a text. */
  const saw = async (pattern: RegExp) => {
    for (;;) {
      const match = pattern.exec(output);
      if (match) return match;
      if (ended) assert.fail(`The process ended without printing ${pattern}:\n${output}`);
      await setTimeout(10);
    }
  };
  return { child, end, saw, output: () => output };
}

const script = (t: TestContext, home: string, source: string) =>
  watch(
    t,
    spawn(process.execPath, ["--input-type=module", "-e", PRELUDE + source, home], {
      cwd: ROOT,
      env: { ...process.env, ZORRO_API_ONLY: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );

const HOLD = `
  await open({});
  console.log("holding");
  setInterval(() => {}, 1000);
`;

test("a second start in the same process is refused before any plugin runs", async (t) => {
  const { home, root, open } = fixture(t);
  const alias = join(root, "alias");
  symlinkSync(home, alias);
  const app = await open();
  t.after(() => app.close());
  let made = 0;
  const counting: Plugin = () => {
    made++;
    return {};
  };
  for (const path of [home, alias])
    await assert.rejects(
      open({ counting }, path),
      new RegExp(`already running on .*\\(process ${process.pid}\\)`),
    );
  assert.equal(made, 0);
  // The refusals did not disturb the first one.
  assert.ok((await app.zorro.conversation("still here")).id);

  await app.close();
  await (await open({ counting })).close();
  assert.equal(made, 1);
});

test("another process keeps the home until it crashes, and then nothing has to be cleaned up", {
  timeout: 30_000,
}, async (t) => {
  const { home, open } = fixture(t);
  const other = script(
    t,
    home,
    `
    const { zorro } = await open({});
    console.log("conversation=" + (await zorro.conversation("kept")).id + ";");
    setInterval(() => {}, 1000);
  `,
  );
  const [, id] = await other.saw(/conversation=(.+);/);
  const file = join(home, "zorro.lock");
  const before = statSync(file).ino;
  let made = 0;
  const counting: Plugin = () => {
    made++;
    return {};
  };
  await assert.rejects(open({ counting }), new RegExp(`already running.*\\(process ${other.child.pid}\\)`));
  assert.equal(made, 0);

  other.child.kill("SIGKILL");
  assert.equal((await other.end).signal, "SIGKILL");
  const app = await open({ counting });
  t.after(() => app.close());
  assert.equal(made, 1);
  assert.equal(String((await app.zorro.conversation("kept")).id), id);
  assert.equal(statSync(file).ino, before, "The lock file was replaced");
  assert.equal(readFileSync(file, "utf8"), `${process.pid}\n`);
});

test("of several processes that start at once, exactly one gets the home", { timeout: 60_000 }, async (t) => {
  const { home } = fixture(t);
  const others = Array.from({ length: 4 }, () => script(t, home, HOLD));
  const results = await Promise.all(others.map(async ({ saw }) => (await saw(/holding|already running/))[0]));
  assert.deepEqual(results.sort(), [...Array(3).fill("already running"), "holding"]);
});

test("a lease can be released twice without freeing the next one", (t) => {
  const { home } = fixture(t);
  const release = acquireLease(home);
  release();
  const next = acquireLease(home);
  release();
  assert.throws(() => acquireLease(home), /already running/);
  next();
  assert.throws(() => acquireLease(join(home, "missing")), /Could not lock .*missing/);
});

test("a plugin that cannot be loaded or started is named, and all plugins made so far are stopped", async (t) => {
  const { open } = fixture(t);
  const events: string[] = [];
  const plugin =
    (name: string, failing?: "load" | "start"): Plugin =>
    () => {
      events.push(`load ${name}`);
      if (failing === "load") throw new Error("no key");
      return {
        start() {
          events.push(`start ${name}`);
          if (failing === "start") throw new Error("no key");
        },
        stop() {
          events.push(`stop ${name}`);
        },
      };
    };

  await assert.rejects(
    open({ a: plugin("a"), b: plugin("b"), c: plugin("c", "load"), d: plugin("d") }),
    (error: Error) => {
      assert.equal(error.message, "no key (while loading plugin c)");
      assert.equal((error.cause as Error).message, "no key");
      return true;
    },
  );
  assert.deepEqual(events.splice(0), ["load a", "load b", "load c", "stop b", "stop a"]);

  await assert.rejects(
    open({ a: plugin("a"), b: plugin("b", "start"), c: plugin("c") }),
    /^Error: no key \(while starting plugin b\)$/,
  );
  assert.deepEqual(events.splice(0), [
    "load a",
    "load b",
    "load c",
    "start a",
    "start b",
    "stop c",
    "stop b",
    "stop a",
  ]);

  // Neither attempt kept the home.
  await (await open({ a: plugin("a") })).close();
  assert.deepEqual(events, ["load a", "start a", "stop a"]);
});

test("a broken database stops the start, and the home is free again", async (t) => {
  const { home, open } = fixture(t);
  const database = join(home, "zorro.sqlite");
  writeFileSync(database, "this is not a database ".repeat(100));
  let stopped = 0;
  const plugin: Plugin = () => ({
    stop() {
      stopped++;
    },
  });
  await assert.rejects(open({ plugin }), /\(while opening zorro\.sqlite\)/);
  assert.equal(stopped, 1);
  for (const suffix of ["", "-wal", "-shm", "-journal"]) rmSync(database + suffix, { force: true });
  await (await open({ plugin })).close();
  assert.equal(stopped, 2);
});

test("two plugins on one route are refused by name, before the harness opens", async (t) => {
  const { home, open } = fixture(t);
  const events: string[] = [];
  const serving =
    (name: string, ...routes: string[]): Plugin =>
    () => ({
      routes: Object.fromEntries(routes.map((route) => [route, () => new Response(name)])),
      start() {
        events.push(`start ${name}`);
      },
      stop() {
        events.push(`stop ${name}`);
      },
    });
  await assert.rejects(
    open({
      one: serving("one", "GET /same", "POST /same"),
      two: serving("two", "GET /same", "GET /two"),
      three: serving("three", "POST /same"),
    }),
    /the same route: GET \/same \(one and two\), POST \/same \(one and three\)$/,
  );
  assert.deepEqual(events, ["stop three", "stop two", "stop one"]);
  assert.throws(() => statSync(join(home, "zorro.sqlite")), /ENOENT/);

  // Another method on the same path is another route.
  const app = await open({ one: serving("one", "GET /same"), two: serving("two", "POST /same") });
  t.after(() => app.close());
  const ask = async (method: string) =>
    (await app.fetch(new Request("http://localhost/same", { method }))).text();
  assert.deepEqual([await ask("GET"), await ask("POST")], ["one", "two"]);
});

test("a plugin that takes a page of the web client is logged by name", async (t) => {
  setApiOnly(t, false);
  const log = t.mock.method(console, "log", () => {});
  const { open } = fixture(t);
  const route = Object.keys(clientRoutes())[0]!;
  const app = await open({ front: () => ({ routes: { [route]: () => new Response("mine") } }) });
  t.after(() => app.close());
  const page = new Request(`http://localhost${route.replace("GET ", "")}`);
  assert.equal(await (await app.fetch(page)).text(), "mine");
  const lines = log.mock.calls.map((call) => String(call.arguments[0]));
  const expected = `${route} comes from plugin front instead of the web client`;
  assert.ok(lines.some((line) => line.endsWith(expected)));
});

for (const apiOnly of [true, false])
  test(`plugins read each other's GET routes, ${apiOnly ? "API-only" : "with the client"}`, async (t) => {
    setApiOnly(t, apiOnly);
    const network = t.mock.method(globalThis, "fetch", async () => new Response("from outside"));
    const { open } = fixture(t);
    const seen: Request[] = [];
    let posts = 0;
    const post = () => {
      posts++;
      return new Response();
    };
    const source: Plugin = () => ({
      routes: {
        "GET /waiting": (request) => {
          seen.push(request);
          return Response.json({ waiting: 1 });
        },
        "POST /waiting": post,
        "POST /only": post,
        "GET /moved": () => Response.redirect("http://localhost/waiting"),
      },
    });
    const early = (zorro: Zorro) => assert.throws(() => zorro.get!("/waiting"), /not running/);
    const phases: string[] = [];
    const reader: Plugin = (zorro) => {
      early(zorro);
      return {
        start() {
          early(zorro);
          phases.push("start");
        },
        stop() {
          early(zorro);
          phases.push("stop");
        },
      };
    };
    const app = await open({ source, reader });
    t.after(() => app.close());
    const get = app.zorro.get!;

    assert.deepEqual(await (await get("/waiting"))!.json(), { waiting: 1 });
    assert.equal(seen[0]!.method, "GET");
    assert.equal(seen[0]!.url, "http://localhost/waiting");
    // A redirect is an answer like any other. Nobody follows it.
    assert.equal((await get("/moved"))!.status, 302);

    const clientPaths = Object.keys(clientRoutes()).map((route) => route.replace("GET ", ""));
    for (const path of [
      "/only",
      "/absent",
      "",
      "waiting",
      "/waiting/",
      "/waiting?all=1",
      "/moved/../waiting",
      "//example.com/waiting",
      "http://localhost/waiting",
      "https://example.com/",
      ...clientPaths,
    ])
      assert.equal(get(path), undefined, path);
    assert.equal(seen.length, 1);
    assert.equal(posts, 0);
    assert.equal(network.mock.callCount(), 0);

    await app.close();
    early(app.zorro);
    assert.deepEqual(phases, ["start", "stop"]);
  });

test("a lock file that is a link to another file is refused, and that file stays as it was", (t) => {
  const { root, home } = fixture(t);
  const file = join(home, "zorro.lock");
  const other = join(root, "other");
  writeFileSync(other, "precious");
  for (const link of [linkSync, symlinkSync]) {
    link(other, file);
    assert.throws(() => acquireLease(home), /Could not lock .*zorro\.lock/);
    assert.equal(readFileSync(other, "utf8"), "precious");
    rmSync(file);
  }
  const nowhere = join(root, "nowhere");
  symlinkSync(nowhere, file);
  assert.throws(() => acquireLease(home), /Could not lock .*zorro\.lock/);
  assert.equal(existsSync(nowhere), false);
  rmSync(file);

  acquireLease(home)();
});

test("a taken port closes the app again and says which port it was", async (t) => {
  const { open } = fixture(t);
  const taken = await serve(0, () => new Response());
  t.after(() => taken.close());
  const address = taken.address();
  assert.ok(address && typeof address === "object");
  let stopped = 0;
  const plugin: Plugin = () => ({
    stop() {
      stopped++;
    },
  });
  await assert.rejects(
    listen(await open({ plugin }), address.port),
    new RegExp(`EADDRINUSE.*\\(while opening port ${address.port}\\)`),
  );
  assert.equal(stopped, 1);
  await (await open()).close();
});

test("a teardown runs every step once, last first, and waiting for it has a limit", async () => {
  const steps: string[] = [];
  const teardown = createTeardown();
  teardown.add(() => steps.push("first"));
  teardown.add(async () => {
    steps.push("second");
    throw new Error("stuck");
  });
  teardown.add(() => steps.push("third"));
  const failed = (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(
      error.errors.map((each: Error) => each.message),
      ["stuck"],
    );
    return true;
  };
  await Promise.all([assert.rejects(teardown.run(), failed), assert.rejects(teardown.run(), failed)]);
  assert.deepEqual(steps, ["third", "second", "first"]);
  await within(Promise.resolve(), 1_000);
  await assert.rejects(within(new Promise(() => {}), 20), /longer than 0\.02 seconds/);
});

test("signals stop Zorro cleanly although a request never ends", { timeout: 30_000 }, async (t) => {
  const { home, open } = fixture(t);
  const zorro = script(
    t,
    home,
    `
    await run(() => start({ busy: () => ({
      routes: { "GET /forever": () => {
        console.log("in flight");
        // Keeps the event loop busy after everything else has ended.
        setInterval(() => {}, 1000);
        return new Promise(() => {});
      } },
      async stop() {
        console.log("stopping");
        await new Promise((resolve) => setTimeout(resolve, 300));
        console.log("stopped");
      },
    }) }));
  `,
  );
  const [, port] = await zorro.saw(/port=(\d+);/);
  const request = assert.rejects(fetch(`http://127.0.0.1:${port}/forever`));
  await zorro.saw(/in flight/);
  zorro.child.kill("SIGTERM");
  await zorro.saw(/stopping/);
  // Repeated signals, as npm and impatient owners send them, do not cut the cleanup short.
  zorro.child.kill("SIGTERM");
  zorro.child.kill("SIGINT");
  assert.deepEqual(await zorro.end, { code: 0, signal: null }, zorro.output());
  assert.equal(zorro.output().match(/stopping/g)?.length, 1);
  assert.match(zorro.output(), /stopped/);
  await request;
  await (await open()).close();
});

test("an error in the background ends Zorro in order and with a failure", { timeout: 30_000 }, async (t) => {
  const { home, open } = fixture(t);
  const zorro = script(
    t,
    home,
    `
    await run(() => start({ careless: () => ({
      start() { setTimeout(() => void Promise.reject(new Error("forgotten")), 50); },
      async stop() {
        // One more on the way down.
        setTimeout(() => { throw new Error("late"); }, 10);
        await new Promise((resolve) => setTimeout(resolve, 200));
        console.log("stopped");
      },
    }) }));
  `,
  );
  assert.deepEqual(await zorro.end, { code: 1, signal: null }, zorro.output());
  assert.match(zorro.output(), /Background error: Error: forgotten/);
  assert.match(zorro.output(), /Background error: Error: late/);
  assert.match(zorro.output(), /stopped/);
  await (await open()).close();
});

test("a plugin that never stops cannot hold up the end, and the home is free after it", {
  timeout: 30_000,
}, async (t) => {
  const { home, open } = fixture(t);
  const zorro = script(
    t,
    home,
    `await run(() => start({ stuck: () => ({ stop: () => new Promise(() => {}) }) }), 200);`,
  );
  await zorro.saw(/port=/);
  zorro.child.kill("SIGTERM");
  assert.deepEqual(await zorro.end, { code: 1, signal: null }, zorro.output());
  assert.match(zorro.output(), /Shutdown failed: Error: Stopping took longer than 0\.2 seconds/);
  await (await open()).close();
});

test("a signal during the start still stops what the start opens", { timeout: 30_000 }, async (t) => {
  const { home, open } = fixture(t);
  const zorro = script(
    t,
    home,
    `
    await run(() => start({ slow: () => ({
      async start() {
        console.log("starting");
        await new Promise((resolve) => setTimeout(resolve, 300));
      },
      stop() { console.log("stopped"); },
    }) }));
  `,
  );
  await zorro.saw(/starting/);
  zorro.child.kill("SIGTERM");
  assert.deepEqual(await zorro.end, { code: 0, signal: null }, zorro.output());
  assert.match(zorro.output(), /stopped/);
  await (await open()).close();
});

test("main.ts refuses a home in use, stops on SIGTERM and starts again after a crash", {
  timeout: 90_000,
}, async (t) => {
  const { root, home, config } = fixture(t);
  const reserved = await serve(0, () => new Response());
  const address = reserved.address();
  assert.ok(address && typeof address === "object");
  await new Promise((resolve) => reserved.close(resolve));
  // JSON is YAML too. No model is there to answer, and nothing asks it.
  const settings = {
    ...config,
    port: address.port,
    model: "none/none",
    providers: {
      none: {
        baseUrl: "http://127.0.0.1:9/v1",
        key: "ZORRO_TEST_KEY",
        models: [{ id: "none", context: 65536 }],
      },
    },
    // Memory runs a server of its own, and proactive would review on its own.
    plugins: { memory: false, proactive: { settings: { enabled: false } } },
  };
  writeFileSync(join(home, "config.yaml"), JSON.stringify(settings));
  const main = () =>
    watch(
      t,
      spawn(process.execPath, ["src/main.ts"], {
        cwd: ROOT,
        // Nothing else is inherited, so no variable of this machine switches on a connector.
        env: { HOME: home, ZORRO_HOME: home, ZORRO_API_ONLY: "1", PATH: process.env.PATH },
        stdio: ["ignore", "pipe", "pipe"],
      }),
    );
  const health = async () => (await fetch(`http://127.0.0.1:${address.port}/health`)).json();

  const first = main();
  await first.saw(/Zorro is at/);
  const second = main();
  assert.deepEqual(await second.end, { code: 1, signal: null });
  assert.match(second.output(), new RegExp(`already running on .*\\(process ${first.child.pid}\\)`));
  assert.deepEqual(await health(), { ok: true });

  first.child.kill("SIGKILL");
  await first.end;
  const third = main();
  await third.saw(/Zorro is at/);
  assert.deepEqual(await health(), { ok: true });
  third.child.kill("SIGTERM");
  assert.deepEqual(await third.end, { code: 0, signal: null }, third.output());

  // A standing file is not written through a link that leads nowhere, and the other one stays as the owner left it.
  const nowhere = join(root, "nowhere");
  for (const [linked, kept] of [
    ["IDENTITY.md", "SOUL.md"],
    ["SOUL.md", "IDENTITY.md"],
  ] as const) {
    const link = join(home, linked);
    const before = readFileSync(link, "utf8");
    const edited = `Name: Nova\n\nKept while ${linked} is a link.\n`;
    writeFileSync(join(home, kept), edited);
    rmSync(link);
    symlinkSync(nowhere, link);

    const refused = main();
    assert.deepEqual(await refused.end, { code: 1, signal: null }, refused.output());
    assert.match(
      refused.output(),
      new RegExp(`Zorro could not start:.*${linked.replace(".", "\\.")} is a link`),
    );
    assert.doesNotMatch(refused.output(), /Zorro is at/);
    assert.equal(existsSync(nowhere), false);
    assert.equal(readlinkSync(link), nowhere);
    assert.equal(readFileSync(join(home, kept), "utf8"), edited);

    rmSync(link);
    writeFileSync(link, before);
  }
});
