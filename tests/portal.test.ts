/**
 * The app as it is deployed: the standalone gateway in front of an API-only backend with every shipped plugin. The
 * menus are also checked for the combined app, where the backend serves the pages itself.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { clientRoutes } from "../app/assets.ts";
import { gateway } from "../app/gateway.ts";
import { type ActionAdapter, localActions } from "../plugins/actions/local.ts";
import type { Config } from "../src/config.ts";
import { findPlugins, openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";
import { serve } from "../src/server.ts";

type App = Awaited<ReturnType<typeof openZorro>>;
type Reply = ReturnType<typeof fauxAssistantMessage>;
type ChatEvent = { type: string; busy?: boolean; message?: { role: string; text: string } };
type Client = ReturnType<typeof client>;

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

function temporary(t: TestContext) {
  const path = mkdtempSync(join(tmpdir(), "zorro-portal-"));
  t.after(() => rmSync(path, { recursive: true, force: true, maxRetries: 5 }));
  return path;
}

/** Sets variables for one test; undefined removes one. */
function environment(t: TestContext, values: Record<string, string | undefined>) {
  const apply = (entries: Record<string, string | undefined>) => {
    for (const [name, value] of Object.entries(entries))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  };
  const previous = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
  t.after(() => apply(previous));
  apply(values);
}

/**
 * Refuses requests to other machines and actions in local apps, and lists those along with every program that was
 * started. Call it before the backend starts, which is when the actions plugin takes its adapter.
 */
function watchOutside(t: TestContext) {
  const outside: string[] = [];
  const send = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === "127.0.0.1") return send(input, init);
    outside.push(`request to ${url.host}`);
    return Promise.reject(new Error("Tests stay on this machine."));
  });
  const refuse: ActionAdapter["execute"] = async ({ kind }) => {
    outside.push(`ran ${kind}`);
    return { status: "failed", error: "Tests do not touch local apps." };
  };
  t.mock.method(localActions, "execute", refuse);
  const started = () => {
    outside.push("started a program");
  };
  subscribe("child_process", started);
  t.after(() => unsubscribe("child_process", started));
  return outside;
}

/**
 * The backend on a temporary home, with a scripted model and the plugins found on disk, except those switched `off`
 * as config.yaml allows. Memory always is, because it runs a separate server. `combined` serves the app's pages too.
 */
function backend(
  t: TestContext,
  { off = [], combined = false }: { off?: string[]; combined?: boolean } = {},
) {
  // No variable of the machine running the tests may switch on a connector.
  environment(t, {
    ZORRO_API_ONLY: combined ? undefined : "1",
    ZORRO_ORIGIN: undefined,
    COMPOSIO_API_KEY: undefined,
  });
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
    plugins: {
      memory: false,
      // Every kind of local action is off until the owner lists it.
      actions: { local: ["calendar_create"] },
      // No reviews on its own. The plugin and its page are still there.
      proactive: { settings: { enabled: false } },
      ...Object.fromEntries(off.map((name) => [name, false as const])),
    },
  };

  const replies: Reply[] = [];
  faux.setResponses(
    Array.from({ length: 100 }, () => (context: unknown) => {
      // Background reviews share the model. They find nothing worth noting and leave the script alone.
      if (JSON.stringify(context).includes("Return JSON only")) return fauxAssistantMessage("[]");
      return replies.shift() ?? fauxAssistantMessage("Nothing more.");
    }),
  );

  let app: App | undefined;
  let server: Server | undefined;
  const stop = async () => {
    if (server) await close(server);
    server = undefined;
    await app?.close();
    app = undefined;
  };
  t.after(stop);
  const home = temporary(t);

  const start = async (port = 0) => {
    const found = await findPlugins(config);
    /** Every route, with the plugins that serve it. */
    const routes = new Map<string, string[]>();
    /** The routes whose handler ran. */
    const handled: string[] = [];
    const plugins: Record<string, Plugin> = {};
    for (const [name, plugin] of Object.entries(found))
      plugins[name] = async (zorro, options) => {
        const parts = await plugin(zorro, options);
        for (const [route, handle] of Object.entries(parts.routes ?? {})) {
          routes.set(route, [...(routes.get(route) ?? []), name]);
          parts.routes![route] = (request) => {
            handled.push(route);
            return handle(request);
          };
        }
        return parts;
      };
    app = await openZorro({ config, home, models, persona: "test", plugins });
    server = await serve(port, app.fetch);
    return { app, port: portOf(server), config, names: Object.keys(found), routes, handled };
  };
  return { replies, start, stop };
}

function client(url: string) {
  const get = (path: string) => fetch(url + path);
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(url + path, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  const read = async <T>(path: string): Promise<T> => {
    const response = await get(path);
    assert.equal(response.status, 200, `${path}: ${await response.clone().text()}`);
    return (await response.json()) as T;
  };
  return { url, get, post, read };
}

async function portal(t: TestContext, port: number) {
  const server = await serve(0, gateway(port));
  t.after(() => close(server));
  return client(`http://127.0.0.1:${portOf(server)}`);
}

const PAGES = ["/", "/desk"];
/** The addresses in a page's menu. */
const menu = (html: string) =>
  Array.from(
    /<nav id="pages"[\s\S]*?<\/nav>/.exec(html)![0].matchAll(/href="([^"]+)"/g),
    ([, href]) => href!,
  );
const pathOf = (href: string) => href.split("#")[0]!;
/** The menu as it is written in the page, with every link there can be. */
const fullMenu = async (page: string) => menu(await clientRoutes()[`GET ${page}`]!().text());
const shownMenu = async (app: Client, page: string) => menu(await (await app.get(page)).text());

async function* eventsOf(response: Response): AsyncGenerator<ChatEvent> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      buffered += decoder.decode(value, { stream: true });
      const blocks = buffered.split("\n\n");
      buffered = blocks.pop()!;
      for (const block of blocks) yield JSON.parse(block.replace(/^data: /, "")) as ChatEvent;
    }
  } finally {
    await reader.cancel();
  }
}

const texts = async (app: Client) =>
  (await app.read<{ messages: { text: string }[] }>("/history")).messages.map(({ text }) => text);

test("a request becomes goals, files, a task and an approval, and all of it survives a restart", {
  timeout: 60_000,
}, async (t) => {
  const outside = watchOutside(t);
  const zorro = backend(t);
  const first = await zorro.start();
  const app = await portal(t, first.port);
  const plan = "# Garden\n\n- [ ] Order seeds\n";
  const beds = "bed,crop\nnorth,beans\n";

  zorro.replies.push(
    fauxAssistantMessage(
      [
        fauxToolCall("goal_save", { title: "Grow vegetables", next: "Order seeds" }),
        fauxToolCall("library_save", { title: "Garden plan", type: "markdown", content: plan }),
        fauxToolCall("workspace_write", { path: "garden/beds.csv", content: beds }),
        fauxToolCall("schedule_add", { title: "Water", task: "Remind them to water", cron: "0 4 * * 1" }),
        fauxToolCall("calendar_create", {
          calendar: "Home",
          title: "Sow beans",
          start: "2099-04-01T09:00:00Z",
          end: "2099-04-01T10:00:00Z",
          why: "The plan starts with sowing.",
        }),
      ],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("The plan is ready."),
  );

  const events = eventsOf(await app.get("/events"));
  assert.equal((await events.next()).value?.type, "history");
  const request = { text: "Plan my garden", id: "plan-1" };
  assert.equal((await app.post("/send", request)).status, 200);
  // A phone that lost the answer sends the same message again.
  assert.equal((await app.post("/send", request)).status, 200);

  const messages: string[] = [];
  let busy = false;
  for await (const event of events) {
    if (event.type === "live" && event.busy) busy = true;
    if (event.type !== "message") continue;
    messages.push(event.message!.text);
    if (event.message!.text === "The plan is ready.") break;
  }
  assert.ok(busy, "The page was never told that Zorro was working");
  assert.deepEqual(messages, ["Plan my garden", "The plan is ready."]);
  await first.app.zorro.main.waitForIdle(first.app.zorro.ctx);
  assert.equal(zorro.replies.length, 0);

  const activity = await app.read<{ items: { outcome: string }[] }>("/tasks/activity");
  assert.deepEqual(activity.items.map(({ outcome }) => outcome).sort(), [
    "done",
    "done",
    "done",
    "done",
    "proposed",
  ]);

  /** What the owner finds on the pages of the plugins. */
  const check = async () => {
    const { goals } = await app.read<{ goals: { title: string; next?: string }[] }>("/goals");
    assert.deepEqual(
      goals.map(({ title, next }) => [title, next]),
      [["Grow vegetables", "Order seeds"]],
    );
    const { items } = await app.read<{ items: { id: string; title: string }[] }>("/library");
    assert.deepEqual(
      items.map(({ title }) => title),
      ["Garden plan"],
    );
    assert.equal(await (await app.get(`/library/file?id=${items[0]!.id}`)).text(), plan);
    assert.equal(await (await app.get("/workspace/file?path=garden/beds.csv")).text(), beds);
    const { tasks } = await app.read<{ tasks: { title: string; state: string }[] }>("/tasks/data");
    assert.deepEqual(
      tasks.map(({ title, state }) => [title, state]),
      [["Water", "scheduled"]],
    );
    assert.deepEqual(await texts(app), ["Plan my garden", "The plan is ready."]);
  };
  await check();

  type Actions = { actions: { id: string; kind: string; status: string }[] };
  const [asked, ...others] = (await app.read<Actions>("/actions")).actions;
  assert.equal(others.length, 0);
  assert.deepEqual([asked!.kind, asked!.status], ["calendar_create", "pending"]);
  const denial = { id: asked!.id, decision: "deny" };
  const foreign = await app.post("/actions/decide", denial, { origin: "https://example.com" });
  assert.equal(foreign.status, 403);
  assert.equal((await app.read<Actions>("/actions")).actions[0]!.status, "pending");
  assert.equal((await app.post("/actions/decide", denial)).status, 200);
  assert.equal((await app.post("/actions/decide", { ...denial, decision: "approve" })).status, 409);

  // The app stays up while the backend is away.
  await zorro.stop();
  // Nobody can say which pages there are, so the menu keeps them all.
  assert.deepEqual(await shownMenu(app, "/"), await fullMenu("/"));
  assert.equal((await app.get("/goals")).status, 503);
  const second = await zorro.start(first.port);
  assert.equal((await app.get("/health")).status, 200);
  await check();
  assert.equal((await app.read<Actions>("/actions")).actions[0]!.status, "denied");
  assert.equal((await app.post("/send", request)).status, 200);
  await second.app.zorro.main.waitForIdle(second.app.zorro.ctx);
  assert.deepEqual(await texts(app), ["Plan my garden", "The plan is ready."]);
  assert.deepEqual(outside, []);
});

test("every discovered plugin is reachable through the app, and looking changes nothing", {
  timeout: 60_000,
}, async (t) => {
  const outside = watchOutside(t);
  const { app: zorro, port, config, names, routes } = await backend(t).start();
  const app = await portal(t, port);

  // Whatever is in the folder ships, unless the config switches it off.
  const folder = join(ROOT, "plugins");
  const shipped = readdirSync(folder).filter((name) => existsSync(join(folder, name, "index.ts")));
  assert.deepEqual(names, shipped.filter((name) => config.plugins[name] !== false).sort());

  // The kernel lets a later plugin replace a route without a word, and the app answers its own pages itself.
  const shared = [...routes].filter(([, plugins]) => plugins.length > 1);
  assert.deepEqual(shared, [], "Two plugins serve the same route");
  const hidden = Object.keys(clientRoutes()).filter((route) => routes.has(route));
  assert.deepEqual(hidden, [], "The app hides these plugin routes");
  assert.deepEqual(routes.get("GET /feedback"), ["proactive"]);
  assert.deepEqual(routes.get("GET /preferences"), ["preferences"]);

  // Only the app has the pages; the backend is an API.
  assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 404);
  assert.match(await (await app.get("/")).text(), /Zorro/);

  const broken: string[] = [];
  for (const route of routes.keys()) {
    const [method, path] = route.split(" ") as [string, string];
    if (method !== "GET") continue;
    const response = await app.get(path);
    if (response.status >= 500) broken.push(`${route}: ${response.status}`);
    await response.body?.cancel();
  }
  // Mail is off until the owner turns it on, which this config does not. It is reachable, and says so.
  assert.deepEqual(broken, ["GET /mail/inbox: 503"]);
  const mail = await app.get("/mail/inbox");
  assert.equal(mail.status, 503);
  assert.deepEqual(await mail.json(), {
    messages: [],
    error: "Mail is off. Set plugins.mail.enabled to true in config.yaml and restart Zorro.",
    disabled: true,
  });
  assert.equal((await app.get("/no-such-page")).status, 404);
  assert.equal((await fetch(`${app.url}/goals`, { method: "DELETE" })).status, 405);

  await zorro.zorro.main.waitForIdle(zorro.zorro.ctx);
  assert.deepEqual(await texts(app), []);
  assert.deepEqual(await app.read("/goals"), { goals: [] });
  assert.deepEqual(await app.read("/library"), { items: [] });
  assert.deepEqual(await app.read("/workspace/list"), { entries: [], truncated: false });
  assert.deepEqual((await app.read<{ actions: unknown[] }>("/actions")).actions, []);
  assert.deepEqual(outside, []);
});

test("every link and script on the app's pages leads somewhere", { timeout: 60_000 }, async (t) => {
  const { port } = await backend(t).start();
  const app = await portal(t, port);
  const targets = new Set<string>();
  for (const page of PAGES) {
    const html = await (await app.get(page)).text();
    for (const [, path] of html.matchAll(/(?:href|src)="(\/[^"#]*)/g)) targets.add(path!);
  }
  assert.ok(targets.has("/desk.js") && targets.has("/tasks"));
  const dead: string[] = [];
  for (const path of targets) {
    const response = await app.get(path);
    if (response.status !== 200) dead.push(`${path}: ${response.status}`);
    await response.body?.cancel();
  }
  assert.deepEqual(dead, []);
});

test("the menus lack only the page of the plugin that is off", { timeout: 60_000 }, async (t) => {
  const { port } = await backend(t).start();
  const app = await portal(t, port);
  for (const page of PAGES) {
    const shown = await shownMenu(app, page);
    // Any other path here is a link to a page that no shipped plugin registers.
    const missing = (await fullMenu(page)).filter((href) => !shown.includes(href));
    assert.deepEqual(missing, ["/knowledge"], page);
  }
});

test("the feedback and preferences pages go away with their plugins", { timeout: 60_000 }, async (t) => {
  const { port } = await backend(t, { off: ["proactive", "preferences"] }).start();
  const app = await portal(t, port);
  const gone = ["/feedback", "/preferences"];
  const linked = await fullMenu("/");
  assert.ok(gone.every((path) => linked.includes(path)));
  for (const page of PAGES) {
    const expected = (await fullMenu(page)).filter((href) => ![...gone, "/knowledge"].includes(href));
    assert.deepEqual(await shownMenu(app, page), expected, page);
  }
  for (const path of gone) {
    assert.equal((await fetch(app.url + path, { method: "HEAD" })).status, 404, path);
    assert.equal((await app.get(path)).status, 404, path);
  }
});

for (const combined of [false, true])
  test(`the ${combined ? "combined" : "separate"} app links to the registered pages without loading them`, {
    timeout: 60_000,
  }, async (t) => {
    const { port, routes, handled } = await backend(t, { off: ["channels"], combined }).start();
    const app = combined ? client(`http://127.0.0.1:${port}`) : await portal(t, port);
    const own = clientRoutes();
    for (const page of PAGES) {
      const shown = await shownMenu(app, page);
      const registered = (await fullMenu(page)).filter((href) => {
        const route = `GET ${pathOf(href)}`;
        return route in own || routes.has(route);
      });
      assert.deepEqual(shown, registered, page);
      assert.ok(shown.includes("/tasks") && shown.includes("/workspace"), page);
      assert.ok(!shown.includes("/channels") && !shown.includes("/knowledge"), page);
    }

    // What nav.js asks when the menu opens.
    const head = async (path: string) => (await fetch(app.url + path, { method: "HEAD" })).status;
    assert.deepEqual(
      [await head("/desk"), await head("/tasks"), await head("/channels"), await head("/knowledge")],
      [200, 200, 404, 404],
    );
    assert.deepEqual(
      handled.filter((route) => !(route in own)),
      [],
      "Drawing the menu ran these handlers",
    );
    assert.equal((await app.get("/tasks")).status, 200);
    assert.deepEqual(handled.at(-1), "GET /tasks");
  });

test("a remote app tells only the signed-in owner which pages there are", { timeout: 60_000 }, async (t) => {
  const { port } = await backend(t).start();
  const origin = "https://zorro.example.com";
  const key = "test-access-key-".repeat(3);
  const app = gateway(port, origin, key);
  const call = (path: string, init?: RequestInit) => app(new Request(origin + path, init));

  for (const path of ["/desk", "/tasks", "/knowledge"])
    assert.equal((await call(path, { method: "HEAD" })).status, 401, path);
  assert.doesNotMatch(await (await call("/")).text(), /<nav/);
  assert.equal((await call("/goals", { method: "POST" })).status, 403);

  const login = await call("/session", { method: "POST", headers: { origin }, body: `key=${key}` });
  const headers = { cookie: login.headers.get("set-cookie")!.split(";")[0]! };
  assert.equal((await call("/tasks", { method: "HEAD", headers })).status, 200);
  assert.equal((await call("/knowledge", { method: "HEAD", headers })).status, 404);
  const shown = menu(await (await call("/", { headers })).text());
  assert.ok(shown.includes("/tasks") && !shown.includes("/knowledge"));
  assert.equal((await call("/goals", { method: "POST", headers })).status, 403);
});

test("the app runs as its own process, keeps no data and stops without the backend", {
  timeout: 30_000,
}, async (t) => {
  const { app: zorro, port } = await backend(t).start();
  const home = temporary(t);
  const reserved = await serve(0, () => new Response());
  const front = portOf(reserved);
  await close(reserved);

  const child = spawn(process.execPath, ["app/main.ts"], {
    cwd: ROOT,
    // Nothing is inherited: ZORRO_ORIGIN would switch on remote mode.
    env: { HOME: home, ZORRO_HOME: home, ZORRO_APP_PORT: String(front), ZORRO_BACKEND_PORT: String(port) },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = once(child, "exit");
  t.after(() => child.kill("SIGKILL"));
  await Promise.race([
    once(child.stdout, "data"),
    exited.then(([code]) => assert.fail(`The app ended with ${code} before it was ready`)),
  ]);

  const app = client(`http://127.0.0.1:${front}`);
  assert.match(await (await app.get("/")).text(), /Zorro/);
  assert.deepEqual(await app.read("/health"), { ok: true });
  assert.equal((await app.post("/goals", { title: "Learn to sail" })).status, 200);
  const goals = async () => {
    const response = await zorro.fetch(new Request("http://localhost/goals"));
    return ((await response.json()) as { goals: { title: string }[] }).goals.map(({ title }) => title);
  };
  assert.deepEqual(await goals(), ["Learn to sail"]);
  assert.deepEqual(readdirSync(home), []);

  child.kill("SIGTERM");
  assert.deepEqual(await exited, [0, null]);
  assert.deepEqual(await goals(), ["Learn to sail"]);
});
