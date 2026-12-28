/**
 * The line between the web client in app/ and the backend in src/ and plugins/. The backend runs without app/, and
 * the app and the combined service serve the same client.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { clientRoutes } from "../app/assets.ts";
import { gateway } from "../app/gateway.ts";
import chat from "../plugins/chat/index.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";
import { clientPages, serve } from "../src/server.ts";

const ROOT = join(import.meta.dirname, "..");

function portOf(server: Server) {
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return address.port;
}

async function close(server: Server) {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

const inherited = process.env.ZORRO_API_ONLY;

/** Sets ZORRO_API_ONLY until the test ends. */
function apiOnly(t: TestContext, on: boolean) {
  const apply = (value: string | undefined) => {
    if (value === undefined) delete process.env.ZORRO_API_ONLY;
    else process.env.ZORRO_API_ONLY = value;
  };
  t.after(() => apply(inherited));
  apply(on ? "1" : undefined);
}

/** Zorro in this process with the given plugins, and the routes the chat plugin registered. */
async function open(t: TestContext, others: Record<string, Plugin> = {}) {
  const home = mkdtempSync(join(tmpdir(), "zorro-boundary-"));
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const { provider, id } = faux.getModel();
  const config: Config = {
    owner: "Owner",
    timezone: "UTC",
    port: 7800,
    model: `${provider}/${id}`,
    thinking: "off",
    providers: {},
    plugins: {},
  };
  let chatRoutes: string[] = [];
  const recorded: Plugin = async (zorro, options) => {
    const parts = await chat(zorro, options);
    chatRoutes = Object.keys(parts.routes ?? {});
    return parts;
  };
  const app = await openZorro({
    config,
    home,
    models,
    persona: "test",
    plugins: { chat: recorded, ...others },
  });
  t.after(async () => {
    await app.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const ask = async (path: string, method = "GET") =>
    app.fetch(new Request(`http://localhost${path}`, { method }));
  return { app, ask, chatRoutes };
}

/** Starts `src/main.ts` from a copy of the project that has no app/ folder, on a home of its own. */
async function startWithoutApp(t: TestContext, env: Record<string, string>) {
  const folder = mkdtempSync(join(tmpdir(), "zorro-backend-"));
  for (const name of ["src", "plugins", "package.json"])
    cpSync(join(ROOT, name), join(folder, name), { recursive: true });
  symlinkSync(join(ROOT, "node_modules"), join(folder, "node_modules"), "dir");

  const reserved = await serve(0, () => new Response());
  const port = portOf(reserved);
  await close(reserved);
  const home = join(folder, "home");
  mkdirSync(home);
  // JSON is YAML too. No model is there to answer, and nothing asks it.
  const config = {
    owner: "Owner",
    timezone: "UTC",
    port,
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
  writeFileSync(join(home, "config.yaml"), JSON.stringify(config));

  const child = spawn(process.execPath, ["src/main.ts"], {
    cwd: folder,
    // Nothing is inherited, so no variable of this machine switches on a connector.
    env: { HOME: home, ZORRO_HOME: home, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  const ready = new Promise<boolean>((resolve) => {
    child.stdout.on("data", (chunk) => {
      output += chunk;
      if (output.includes("Zorro is at")) resolve(true);
    });
    child.stderr.on("data", (chunk) => {
      output += chunk;
    });
    child.once("close", () => resolve(false));
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }
    rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
  });
  return { child, port, ready: await ready, output: () => output };
}

test("the backend refers to app/ in one place, which only the combined service reaches", () => {
  const found: string[] = [];
  for (const folder of ["src", "plugins"])
    for (const name of readdirSync(join(ROOT, folder), { recursive: true, encoding: "utf8" })) {
      if (!name.endsWith(".ts")) continue;
      const source = readFileSync(join(ROOT, folder, name), "utf8");
      for (const [line] of source.matchAll(/.*["'`](?:\.\.\/)+app\/.*/g))
        found.push(`${folder}/${name}: ${line.trim()}`);
    }
  assert.equal(found.length, 1, found.join("\n"));
  assert.match(found[0]!, /^src\/kernel\.ts: .*await import\("\.\.\/app\/assets\.ts"\)/);
});

test("an API-only backend starts without app/ and works behind the app", { timeout: 60_000 }, async (t) => {
  const { port, ready, output } = await startWithoutApp(t, { ZORRO_API_ONLY: "1" });
  assert.ok(ready, output());
  const backend = `http://127.0.0.1:${port}`;

  assert.deepEqual(await (await fetch(`${backend}/health`)).json(), { ok: true });
  assert.deepEqual((await (await fetch(`${backend}/history`)).json()).messages, []);
  assert.equal((await fetch(`${backend}/threads`)).status, 200);
  // The pages of plugins belong to the plugins.
  const tasks = await fetch(`${backend}/tasks`);
  assert.equal(tasks.status, 200);
  assert.match(tasks.headers.get("content-type") ?? "", /^text\/html/);
  for (const route of Object.keys(clientRoutes())) {
    const path = route.slice("GET ".length);
    for (const method of ["GET", "HEAD"])
      assert.equal((await fetch(backend + path, { method })).status, 404, `${method} ${path}`);
  }

  const app = await serve(0, gateway(port));
  t.after(() => close(app));
  const front = `http://127.0.0.1:${portOf(app)}`;
  const home = await (await fetch(front)).text();
  assert.match(home, /<nav id="pages"/);
  assert.match(home, /href="\/tasks"/);
  const saved = await fetch(`${front}/goals`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "Learn to sail" }),
  });
  assert.equal(saved.status, 200);
  const { goals } = (await (await fetch(`${backend}/goals`)).json()) as { goals: { title: string }[] };
  assert.deepEqual(
    goals.map(({ title }) => title),
    ["Learn to sail"],
  );
});

test("the combined service says what is missing when app/ is not installed", {
  timeout: 60_000,
}, async (t) => {
  const { child, ready, output } = await startWithoutApp(t, {});
  assert.equal(ready, false);
  assert.equal(child.exitCode, 1);
  assert.match(output(), /Could not load the web client from app\/\. Set ZORRO_API_ONLY=1/);
});

test("the combined service and the app serve the same client", async (t) => {
  apiOnly(t, false);
  const page: Plugin = () => ({
    routes: { "GET /tasks": () => new Response("Tasks", { headers: { "content-type": "text/html" } }) },
  });
  const { app, ask } = await open(t, { page });
  const server = await serve(0, app.fetch);
  t.after(() => close(server));
  const front = gateway(portOf(server));

  for (const route of Object.keys(clientRoutes())) {
    const path = route.slice("GET ".length);
    const [combined, separate] = [await ask(path), await front(new Request(`http://localhost${path}`))];
    assert.equal(combined.status, 200, path);
    assert.equal(separate.status, 200, path);
    assert.deepEqual([...combined.headers], [...separate.headers], path);
    assert.equal(await combined.text(), await separate.text(), path);
    assert.equal((await ask(path, "HEAD")).status, 200, path);
    assert.equal((await ask(path, "POST")).status, 404, path);
  }
  // The menu is the live one: only one of these two pages is there.
  const html = await (await ask("/")).text();
  const menu = /<nav id="pages"[\s\S]*?<\/nav>/.exec(html)![0];
  assert.match(menu, /href="\/tasks"/);
  assert.doesNotMatch(menu, /href="\/channels"/);
});

test("the chat plugin has the same routes in both modes, and none of the client's", async (t) => {
  apiOnly(t, false);
  const combined = await open(t);
  apiOnly(t, true);
  const separate = await open(t);
  assert.deepEqual(separate.chatRoutes, combined.chatRoutes);
  assert.ok(separate.chatRoutes.includes("POST /send") && separate.chatRoutes.includes("GET /events"));
  const own = clientRoutes();
  assert.deepEqual(
    separate.chatRoutes.filter((route) => Object.hasOwn(own, route)),
    [],
  );
  assert.equal((await combined.ask("/")).status, 200);
  assert.equal((await separate.ask("/")).status, 404);
  assert.equal((await separate.ask("/health")).status, 200);
});

test("the client middleware answers only for its own files", async () => {
  let drawn = 0;
  const asked: string[] = [];
  const nav = '<nav id="pages"><a href="/">Chat</a><a href="/on#top">On</a><a href="/off">Off</a></nav>';
  const client = clientPages(
    {
      "GET /": () => {
        drawn++;
        return new Response(nav, { headers: { "content-type": "text/html" } });
      },
      "GET /nav.js": () => new Response(nav, { headers: { "content-type": "text/javascript" } }),
    },
    (path) => {
      asked.push(path);
      return path === "/on";
    },
  );
  const ask = (path: string, method = "GET") => client(new Request(`http://localhost${path}`, { method }));

  assert.equal(ask("/tasks"), undefined);
  assert.equal(ask("/tasks", "HEAD"), undefined);
  assert.equal(ask("/", "POST"), undefined);
  assert.equal((await ask("/", "HEAD"))!.status, 200);
  assert.equal(drawn, 0);
  assert.equal(
    await (await ask("/?thread=1"))!.text(),
    '<nav id="pages"><a href="/">Chat</a><a href="/on#top">On</a></nav>',
  );
  // Its own pages are there without asking.
  assert.deepEqual(asked, ["/on", "/off"]);
  assert.equal(await (await ask("/nav.js"))!.text(), nav);
});
