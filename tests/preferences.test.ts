import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { Script } from "node:vm";
import {
  createModels,
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import chat from "../plugins/chat/index.ts";
import { instructionsFor, openProfile } from "../plugins/preferences/identity.ts";
import { createPreferences } from "../plugins/preferences/index.ts";
import { choicesOf } from "../plugins/preferences/models.ts";
import { readPreferences } from "../plugins/preferences/store.ts";
import specialists from "../plugins/specialists/index.ts";
import type { Config } from "../src/config.ts";
import { findPlugins, openZorro } from "../src/kernel.ts";
import { buildModels } from "../src/models.ts";
import type { Plugin } from "../src/plugin.ts";

type App = Awaited<ReturnType<typeof openZorro>>;
type State = {
  name: string;
  avatar: { side: number; version: string | null; warning?: string };
  persona: string;
  model: string;
  thinking: string;
  customized: boolean;
  warnings: string[];
  models: { id: string; levels: string[]; images: boolean; problem?: string }[];
  links: { href: string }[];
};

const PERSONA = "You are Zorro. Be brief.\n";
const MISSING_KEY = "ZORRO_PREFERENCES_TEST_KEY";

/** Zorro with three models at one provider: one that thinks, one that does not, and one that is too small. */
function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "zorro-preferences-"));
  writeFileSync(join(home, "persona.md"), PERSONA);
  const faux = fauxProvider({
    provider: "local",
    models: [
      { id: "plain", input: ["text"] },
      { id: "thinker", reasoning: true, input: ["text", "image"] },
      { id: "tiny", contextWindow: 8_192 },
    ],
  });
  const models = createModels();
  models.setProvider(faux.provider);
  const logs: string[] = [];
  const keep = (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  };
  t.mock.method(console, "log", keep);
  t.mock.method(console, "error", keep);
  const apps: App[] = [];
  t.after(async () => {
    for (const app of apps) await app.close();
    rmSync(home, { recursive: true, force: true });
  });
  /** Opens Zorro as a new process would, with the configuration as it is in the file. */
  const open = async (change: Partial<Config> = {}, others: Record<string, Plugin> = {}) => {
    const config: Config = {
      owner: "Owner",
      timezone: "UTC",
      port: 7800,
      model: "local/plain",
      thinking: "off",
      providers: {},
      plugins: {},
      ...change,
    };
    const app = await openZorro({
      config,
      home,
      models,
      persona: PERSONA,
      plugins: { ...others, chat, preferences: createPreferences(() => models), specialists },
    });
    apps.push(app);
    return app;
  };
  return { home, faux, logs, open, file: join(home, "preferences.json") };
}

const post = (app: App, body: unknown, type = "application/json") =>
  app.fetch(
    new Request("http://localhost/preferences", {
      method: "POST",
      headers: { "content-type": type },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
const save = async (app: App, body: object) => {
  const response = await post(app, body);
  const text = await response.text();
  assert.equal(response.status, 200, text);
  return JSON.parse(text) as State;
};
const refused = async (app: App, body: unknown, reason: RegExp, status = 400) => {
  const response = await post(app, body);
  assert.equal(response.status, status);
  assert.match(((await response.json()) as { error: string }).error, reason);
};
const view = async (app: App) =>
  (await (await app.fetch(new Request("http://localhost/preferences/state"))).json()) as State;
const agentOf = async ({ zorro }: App) => {
  const { model, thinkingLevel, instructions } = await zorro.main.agent(zorro.ctx);
  return { model: `${model?.provider}/${model?.modelId}`, thinkingLevel, instructions };
};

test("private avatars survive restart, reject stale changes and stay out of the prompt", async (t) => {
  const { open, home, logs } = fixture(t);
  const app = await open();
  const path = join(home, "avatar.rgba64");
  const endpoint = "http://localhost/identity/avatar";
  const picture = (service: App) => service.fetch(new Request(endpoint));
  const update = (service: App, version: string | null, pixels: string | null) =>
    service.fetch(
      new Request(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ version, pixels }),
      }),
    );
  const before = await agentOf(app);
  const { side, version } = (await view(app)).avatar;
  assert.equal(version, null);
  assert.equal((await picture(app)).status, 404);
  const pixels = Buffer.alloc(side * side * 4, 255).toString("base64");
  for (const bad of ["https://example.org/image", "<svg/>", pixels.slice(1), `${pixels} `]) {
    assert.equal((await update(app, null, bad)).status, 400);
  }
  assert.equal(existsSync(path), false);
  assert.equal((await update(app, null, pixels)).status, 200);
  const saved = (await view(app)).avatar;
  assert.ok(saved.version);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal((await update(app, null, null)).status, 409);
  const image = await picture(app);
  assert.equal(image.headers.get("content-type"), "image/png");
  assert.match(image.headers.get("cache-control")!, /no-store/);
  const png = Buffer.from(await image.arrayBuffer());
  assert.equal(png.readUInt32BE(16), side);
  assert.equal(png.readUInt32BE(20), side);
  assert.deepEqual(await agentOf(app), before);
  assert.ok(!JSON.stringify(await view(app)).includes(pixels));
  await app.close();
  const next = await open();
  assert.deepEqual((await view(next)).avatar, saved);
  assert.deepEqual(Buffer.from(await (await picture(next)).arrayBuffer()), png);
  assert.equal((await update(next, saved.version, null)).status, 200);
  assert.equal((await picture(next)).status, 404);
  assert.equal(existsSync(path), false);
  assert.equal((await view(next)).avatar.version, null);
  assert.ok(!logs.join("").includes(pixels));
});

test("choices reach the main agent, survive a restart and can be taken back", async (t) => {
  const { home, file, open } = fixture(t);
  const app = await open();
  const before = await view(app);
  assert.deepEqual(
    [before.name, before.persona, before.model, before.thinking, before.customized],
    ["Zorro", PERSONA.trim(), "local/plain", "off", false],
  );
  assert.equal(existsSync(file), false);
  assert.equal((await agentOf(app)).instructions, PERSONA.trim());

  const saved = await save(app, { name: " Nova ", model: "local/thinker", thinking: "high" });
  assert.deepEqual([saved.name, saved.model, saved.thinking], ["Nova", "local/thinker", "high"]);
  const agent = await agentOf(app);
  assert.deepEqual([agent.model, agent.thinkingLevel], ["local/thinker", "high"]);
  assert.match(agent.instructions!, /Your name is Nova\..*Be brief\./s);
  // What reads the configuration follows too.
  assert.equal(app.zorro.config.model, "local/thinker");

  // A field that is not sent stays as it is.
  await save(app, { persona: "Speak in rhyme.\r\nAlways." });
  const chosen = await agentOf(app);
  assert.match(chosen.instructions!, /Your name is Nova\..*Speak in rhyme\.\nAlways\.$/s);
  assert.doesNotMatch(chosen.instructions!, /Be brief/);
  await app.close();

  const next = await open();
  assert.deepEqual(await agentOf(next), chosen);
  assert.equal((await view(next)).name, "Nova");
  // main.ts starts with the same instructions.
  assert.equal(instructionsFor(await openProfile(home, "Owner")), chosen.instructions);

  const reset = await save(next, { name: null, persona: null, model: null, thinking: null });
  assert.equal(reset.customized, false);
  assert.deepEqual(await agentOf(next), {
    model: "local/plain",
    thinkingLevel: "off",
    instructions: PERSONA.trim(),
  });
});

test("only the preferences and the two pages are written, privately and as a whole", async (t) => {
  const { home, file, open } = fixture(t);
  const untouched = ["config.yaml", "secrets.env", "persona.md"].map((name) => join(home, name));
  for (const path of untouched) writeFileSync(path, `# ${path}\n`);
  const app = await open();
  await Promise.all([
    save(app, { name: "Nova" }),
    save(app, { persona: "Speak plainly." }),
    save(app, { model: "local/thinker" }),
  ]);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { model: "local/thinker" });
  const pages = ["IDENTITY.md", "SOUL.md"].map((name) => join(home, name));
  assert.match(readFileSync(pages[0]!, "utf8"), /^Name: Nova\n/);
  assert.equal(readFileSync(pages[1]!, "utf8"), "Speak plainly.\n");
  for (const path of [file, ...pages]) assert.equal(statSync(path).mode & 0o777, 0o600, path);
  assert.deepEqual(
    readdirSync(home).filter((name) => name.endsWith(".tmp")),
    [],
  );
  for (const path of untouched) assert.equal(readFileSync(path, "utf8"), `# ${path}\n`);
});

test("chat threads and specialists work with the chosen model", { timeout: 10_000 }, async (t) => {
  const { faux, open } = fixture(t);
  const app = await open();
  const { main, ctx, message, harness } = app.zorro;
  const created = await app.fetch(
    new Request("http://localhost/threads", { method: "POST", body: JSON.stringify({ title: "Side" }) }),
  );
  const { id } = (await created.json()) as { id: string };
  await save(app, { name: "Nova", model: "local/thinker", thinking: "low" });

  const seen: { model: string; reasoning: unknown; request: string }[] = [];
  const recorded =
    (reply: ReturnType<typeof fauxAssistantMessage>): FauxResponseFactory =>
    (context, options, _state, model) => {
      seen.push({ model: model.id, reasoning: options?.reasoning, request: JSON.stringify(context) });
      return reply;
    };
  faux.setResponses([
    recorded(
      fauxAssistantMessage(fauxToolCall("delegate", { role: "analysis", task: "Compare tides" }), {
        stopReason: "toolUse",
      }),
    ),
    recorded(fauxAssistantMessage("Tides differ.")),
    recorded(fauxAssistantMessage("Done.")),
    recorded(fauxAssistantMessage("Hello from the side.")),
  ]);
  const submission = await main.submit(message("Get help.", "owner"), ctx);
  assert.equal((await submission.wait(ctx)).status, "done");
  const sent = await app.fetch(
    new Request("http://localhost/send", {
      method: "POST",
      body: JSON.stringify({ text: "Hi", thread: id }),
    }),
  );
  assert.equal(sent.status, 200, await sent.text());
  const thread = await harness.conversation(Number(id) as typeof main.id, ctx);
  await thread!.waitForIdle(ctx);

  assert.deepEqual(
    seen.map(({ model, reasoning }) => [model, reasoning]),
    Array.from({ length: 4 }, () => ["thinker", "low"]),
  );
  // The specialist takes over the model, but neither the name nor the persona.
  assert.match(seen[1]!.request, /analysis specialist/);
  assert.doesNotMatch(seen[1]!.request, /Nova|Be brief/);
  assert.match(seen[2]!.request, /Tides differ\./);
  assert.match(seen[3]!.request, /Your name is Nova/);
});

test("a model or level that cannot work is refused with the reason, and nothing changes", async (t) => {
  const { file, open } = fixture(t);
  const app = await open();
  const before = await agentOf(app);
  await refused(app, { model: "local/unknown" }, /not configured/);
  await refused(app, { model: "local/tiny" }, /tiny.*8,192 tokens.*needs more than/);
  await refused(app, { thinking: "high" }, /plain does not support high.*Choose from: off/);
  await refused(app, { thinking: "medium" }, /Choose a thinking level/);
  await refused(app, { name: "" }, /Enter a name/);
  await refused(app, { name: "a\nb" }, /one line/);
  await refused(app, { name: "x".repeat(41) }, /under 40/);
  await refused(app, { persona: "x".repeat(20_001) }, /under 20,000/);
  await refused(app, { port: 1 }, /Unknown preference/);
  await refused(app, "{", /as JSON/);
  assert.equal((await post(app, { name: "Nova" }, "text/plain")).status, 400);
  assert.deepEqual(await agentOf(app), before);
  assert.equal(existsSync(file), false);

  // Moving to a model without the level that is in use has to name another one.
  await save(app, { model: "local/thinker", thinking: "high" });
  await refused(app, { model: "local/plain" }, /plain does not support high/);
  assert.equal((await save(app, { model: "local/plain", thinking: "off" })).model, "local/plain");
});

test("a model without a key is listed with what to do about it", async (t) => {
  const { open } = fixture(t);
  delete process.env[MISSING_KEY];
  const providers = { local: { baseUrl: "http://127.0.0.1:1/v1", key: MISSING_KEY, models: [] } };
  const app = await open({ providers });
  const thinker = (await view(app)).models.find((model) => model.id === "local/thinker");
  assert.match(thinker!.problem!, new RegExp(`Set ${MISSING_KEY} in secrets.env`));
  await refused(app, { model: "local/thinker" }, /There is no key for local/);
  // The rest can still be changed.
  assert.equal((await save(app, { name: "Nova" })).name, "Nova");
});

test("configured servers offer the levels their models take", (t) => {
  const { home } = fixture(t);
  const provider = { baseUrl: "http://127.0.0.1:1/v1", key: "K", models: [{ id: "a/b", context: 65_536 }] };
  const config = { providers: { box: provider } } as unknown as Config;
  assert.deepEqual(readPreferences(home), { saved: {}, unreadable: false });
  const choices = choicesOf(buildModels(config), config);
  assert.deepEqual(
    choices.map(({ id, levels }) => [id, levels]),
    [["box/a/b", ["off", "low", "high", "xhigh"]]],
  );
});

test("saved choices that no longer hold give way to the defaults with a warning", async (t) => {
  const { file, logs, open } = fixture(t);
  writeFileSync(file, JSON.stringify({ name: "Nova", model: "local/gone", thinking: "high" }));
  const app = await open();
  const state = await view(app);
  assert.deepEqual([state.name, state.model, state.thinking], ["Nova", "local/plain", "off"]);
  assert.match(state.warnings.join(" "), /no longer configured.*does not go with this model/);
  assert.equal((await agentOf(app)).model, "local/plain");
  await app.close();

  writeFileSync(file, "{ private words");
  const next = await open();
  const broken = await view(next);
  assert.match(broken.warnings.join(" "), /could not be read/);
  // The name was adopted at the first start, so it no longer depends on this file.
  assert.equal(broken.name, "Nova");
  assert.match((await agentOf(next)).instructions!, /^Your name is Nova\..*Be brief\.$/s);
  assert.equal(readFileSync(file, "utf8"), "{ private words");
  assert.doesNotMatch(logs.join("\n"), /private words/);
  assert.deepEqual((await save(next, { name: "Nova" })).warnings, []);
});

test("a failed save is reported, changes nothing and logs nothing personal", async (t) => {
  const { home, file, logs, open } = fixture(t);
  const app = await open();
  await save(app, { name: "Nova", persona: "Knows about the surprise party." });
  await refused(app, { name: "Secretname\nx" }, /one line/);
  const before = await agentOf(app);
  // A folder in its place makes the last step of saving fail, after both pages were written.
  mkdirSync(join(file, "blocked"), { recursive: true });
  const change = { name: "Secretname", persona: "Secret words.", model: "local/thinker" };
  await refused(app, change, /could not be saved/, 500);
  assert.deepEqual(await agentOf(app), before);
  assert.deepEqual([(await view(app)).name, (await view(app)).model], ["Nova", "local/plain"]);
  assert.match(readFileSync(join(home, "IDENTITY.md"), "utf8"), /^Name: Nova\n/);
  assert.equal(readFileSync(join(home, "SOUL.md"), "utf8"), "Knows about the surprise party.\n");
  assert.deepEqual(
    readdirSync(home).filter((name) => name.endsWith(".tmp")),
    [],
  );
  assert.match(logs.join("\n"), /preferences: could not save/);
  assert.doesNotMatch(logs.join("\n"), /Nova|Secret|surprise/);
  assert.equal(logs.join("\n").includes(home), false);
});

test("the page is self-contained", async (t) => {
  const { open } = fixture(t);
  const app = await open();
  const response = await app.fetch(new Request("http://localhost/preferences"));
  const page = await response.text();
  assert.match(response.headers.get("content-type")!, /text\/html/);
  assert.match(page, /name="viewport"/);
  for (const id of ["name", "persona", "model", "thinking"]) assert.match(page, new RegExp(`id="${id}"`));
  const script = page.match(/<script>(.*)<\/script>/s)![1]!;
  new Script(script);
  const hash = createHash("sha256").update(script).digest("base64");
  assert.ok(response.headers.get("content-security-policy")!.includes(`'sha256-${hash}'`));
});

test("every settings link opens a page, and plugins that are off have none", async (t) => {
  const { open } = fixture(t);
  // The real plugins with only their pages: nothing is started, so no browser, server or connection either.
  const pages: Record<string, Plugin> = {};
  for (const [name, plugin] of Object.entries(await findPlugins({ plugins: {} } as unknown as Config)))
    pages[name] = async (zorro, options) => ({ routes: (await plugin(zorro, options)).routes });
  const app = await open({}, pages);
  const get = (path: string) => app.fetch(new Request(new URL(path, "http://localhost")));

  const links = (await view(app)).links.map(({ href }) => href);
  assert.deepEqual(links, [
    "/desk#settings",
    "/feedback",
    "/desk#permissions",
    "/connections",
    "/channels",
    "/tasks",
    "/desk#watches",
    "/desk#reflections",
    "/knowledge",
    "/computer",
    "/workspace",
    "/files",
  ]);
  // The desk shows its feed for a section it does not know, so the names are compared with its own list.
  const [list = ""] = (await (await get("/desk.js")).text()).split("};");
  const sections = Array.from(list.matchAll(/^ {2}(\w+): \[/gm), ([, name]) => name);
  for (const href of ["/", ...links]) {
    const response = await get(href);
    assert.equal(response.status, 200, href);
    assert.match(response.headers.get("content-type")!, /text\/html/, href);
    const { hash } = new URL(href, "http://localhost");
    if (hash) assert.ok(sections.includes(hash.slice(1)), href);
  }
  await app.close();

  const fewer = await open({
    plugins: { connections: false, intelligence: false, memory: false, proactive: false },
  });
  const off = ["/connections", "/desk#reflections", "/knowledge", "/feedback"];
  assert.deepEqual(
    (await view(fewer)).links.map(({ href }) => href),
    links.filter((href) => !off.includes(href)),
  );
});
