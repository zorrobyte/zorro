import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import chat from "../plugins/chat/index.ts";
import { loadConfig } from "../src/config.ts";
import { history } from "../src/history.ts";
import { openZorro } from "../src/kernel.ts";
import { buildModels } from "../src/models.ts";
import { serve } from "../src/server.ts";

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "zorro-runtime-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { config } = loadConfig(home);
  return {
    home,
    config,
    models: buildModels({ ...config, providers: {} }),
    persona: "test",
    plugins: { chat },
  };
}

test("concurrent requests share a named conversation and survive reopen", async (t) => {
  const options = fixture(t);
  const app = await openZorro(options);
  t.after(() => app.close());
  const ids = await Promise.all(
    Array.from({ length: 8 }, async () => (await app.zorro.conversation("worker")).id),
  );
  assert.equal(new Set(ids).size, 1);
  await app.close();
  const next = await openZorro(options);
  t.after(() => next.close());
  assert.equal((await next.zorro.conversation("worker")).id, ids[0]);
});

test("startup failure cleans up every started plugin even if one stop fails", async (t) => {
  t.mock.method(console, "error", () => {});
  const stopped: string[] = [];
  const options = fixture(t);
  await assert.rejects(
    openZorro({
      ...options,
      plugins: {
        first: () => ({
          stop() {
            stopped.push("first");
          },
        }),
        second: () => ({
          start() {
            throw Error("startup");
          },
          stop() {
            stopped.push("second");
            throw Error("cleanup");
          },
        }),
      },
    }),
    /startup/,
  );
  assert.deepEqual(stopped, ["second", "first"]);
  await (await openZorro(options)).close();
});

test("chat rejects malformed and cross-origin writes and closes an event stream", async (t) => {
  const app = await openZorro(fixture(t));
  const server = await serve(0, app.fetch);
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await app.close();
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}`;
  assert.equal((await fetch(`${url}/send`, { method: "POST", body: "{" })).status, 400);
  assert.equal(
    (await fetch(`${url}/stop`, { method: "POST", headers: { origin: "https://example.com" } })).status,
    403,
  );
  const events = await fetch(`${url}/events`);
  const reader = events.body!.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /"history"/);
  await reader.cancel();
});

test("a committed write survives SIGKILL and retry without duplication", async (t) => {
  const options = fixture(t);
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import {openZorro} from "./src/kernel.ts";
    import {loadConfig} from "./src/config.ts";
    import {buildModels} from "./src/models.ts";
    const {home,config}=loadConfig(process.argv[1]);
    const {zorro}=await openZorro({home,config,models:buildModels({...config,providers:{}}),persona:"test",plugins:{}});
    await (await zorro.main.submit({type:"write",requestId:"once",entry:{kind:"zorro.nudge",data:{text:"hello"}}},zorro.ctx)).wait(zorro.ctx);
    process.kill(process.pid,"SIGKILL");
  `,
      options.home,
    ],
    { timeout: 10000, encoding: "utf8" },
  );
  assert.equal(child.signal, "SIGKILL", child.stderr);
  const app = await openZorro(options);
  t.after(() => app.close());
  const { main, ctx } = app.zorro;
  await (
    await main.submit(
      { type: "write", requestId: "once", entry: { kind: "zorro.nudge", data: { text: "hello" } } },
      ctx,
    )
  ).wait(ctx);
  for (let i = 0; i < 10; i++)
    await (await main.submit({ type: "write", entry: { kind: "test.hidden", data: {} } }, ctx)).wait(ctx);
  assert.deepEqual(
    (await history(main, ctx, 1)).map((m) => m.text),
    ["hello"],
  );
  assert.equal((await history(main, ctx, 100)).length, 1);
});

test("configuration rejects an unknown model, invalid port or timezone before startup", (t) => {
  const { home } = fixture(t);
  for (const line of ["model: unknown/model", "port: 70000", "timezone: Nowhere/Here"]) {
    writeFileSync(join(home, "config.yaml"), line);
    assert.throws(() => loadConfig(home));
  }
});

test("a model request interrupted by SIGKILL resumes on reopen", { timeout: 20000 }, async (t) => {
  const options = fixture(t);
  const { createServer } = await import("node:http");
  const { spawn } = await import("node:child_process");
  const { once } = await import("node:events");
  let calls = 0;
  const server = createServer((req, res) => {
    req.resume();
    if (++calls === 1) {
      child.kill("SIGKILL");
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = {
      id: "mock",
      object: "chat.completion.chunk",
      created: 1,
      model: "mock",
      choices: [{ index: 0, delta: { role: "assistant", content: "recovered" }, finish_reason: "stop" }],
    };
    res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const config = {
    ...options.config,
    model: "mock/mock",
    providers: {
      mock: {
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        key: "ZORRO_TEST_KEY",
        models: [{ id: "mock", context: 65536 }],
      },
    },
  };
  writeFileSync(join(options.home, "config.yaml"), JSON.stringify(config));
  const previousKey = process.env.ZORRO_TEST_KEY;
  process.env.ZORRO_TEST_KEY = "mock";
  t.after(() => {
    if (previousKey === undefined) delete process.env.ZORRO_TEST_KEY;
    else process.env.ZORRO_TEST_KEY = previousKey;
  });
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import {openZorro} from "./src/kernel.ts";
    import {loadConfig} from "./src/config.ts";
    import {buildModels} from "./src/models.ts";
    const {home,config}=loadConfig(process.argv[1]);
    const {zorro}=await openZorro({home,config,models:buildModels(config),persona:"test",plugins:{}});
    await (await zorro.main.submit({...zorro.message("hello","owner"),requestId:"interrupted"},zorro.ctx)).wait(zorro.ctx);
  `,
      options.home,
    ],
    { env: { ...process.env, ZORRO_TEST_KEY: "mock" }, stdio: "inherit", timeout: 8000 },
  );
  const [, signal] = await once(child, "exit");
  assert.equal(signal, "SIGKILL");
  const app = await openZorro({ ...options, config, models: buildModels(config) });
  t.after(() => app.close());
  const { main, ctx, message } = app.zorro;
  const original = await main.submit({ ...message("hello", "owner"), requestId: "interrupted" }, ctx);
  const result = await original.wait(ctx);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(
    (await history(main, ctx, 10)).map((m) => m.text),
    ["hello", "recovered"],
  );
  assert.equal(calls, 2);
});

test("the bundled plugins work together and shutdown closes chat streams", {
  timeout: 20000,
}, async (t) => {
  const { findPlugins } = await import("../src/kernel.ts");
  const { Archive } = await import("../plugins/memory/archive.ts");
  const { createModels, fauxProvider, fauxAssistantMessage } = await import("@earendil-works/pi-ai");
  const options = fixture(t);
  // What an earlier run learned. The memory plugin has to find it in the home by itself.
  const archive = new Archive(options.home, options.config.timezone);
  await archive.open();
  await archive.append(
    "owner-boat-0001",
    [
      {
        text: "Owner's boat is moored in Hoorn",
        kind: "fact",
        salience: "normal",
        confidence: 1,
        quote: "My boat is moored in Hoorn",
        evidence: ["owner-boat-0001"],
      },
    ],
    Date.UTC(2026, 4, 3, 12),
  );
  await archive.close();
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  const config = {
    ...options.config,
    plugins: { proactive: { settings: { reviewTimes: [], afterChat: false } } },
    model: `${model.provider}/${model.id}`,
    thinking: "off" as const,
  };
  const plugins = await findPlugins(config);
  // Plugins may be added freely. Losing one of these is a mistake.
  const original = [
    "actions",
    "chat",
    "goals",
    "intelligence",
    "library",
    "memory",
    "notify",
    "proactive",
    "schedule",
    "specialists",
    "watches",
    "web",
  ];
  const added = ["channels", "computer", "connections", "workspace"];
  assert.deepEqual(
    [...original, ...added].filter((name) => !Object.hasOwn(plugins, name)),
    [],
    "Missing plugins",
  );
  for (const [name, plugin] of Object.entries(plugins))
    assert.equal(typeof plugin, "function", `plugins/${name} has no default export`);

  const app = await openZorro({ ...options, config, models, plugins });
  t.after(() => app.close());
  for (const name of [...added, "knowledge"]) {
    const page = await app.fetch(new Request(`http://localhost/${name}`));
    assert.equal(page.status, 200, name);
    assert.match(page.headers.get("content-type") ?? "", /^text\/html/, name);
  }
  // Memory may open its files in the background.
  while (!(await app.zorro.services.recall!("boat"))) await setTimeout(10);
  const events = await app.fetch(new Request("http://localhost/events"));
  const stream = events.text();
  const requests: string[] = [];
  faux.setResponses([
    (context) => {
      requests.push(JSON.stringify(context.messages));
      return fauxAssistantMessage("In Hoorn!");
    },
  ]);
  const text = "Where is my boat?";
  const send = () =>
    app.fetch(
      new Request("http://localhost/send", {
        method: "POST",
        body: JSON.stringify({ text, id: "repeat" }),
      }),
    );
  assert.ok((await send()).ok);
  assert.ok((await send()).ok);
  const { main, ctx, message } = app.zorro;
  const submission = await main.submit({ ...message(text, "owner"), requestId: "repeat" }, ctx);
  assert.equal((await submission.wait(ctx)).status, "done");
  assert.equal(requests.length, 1);
  assert.match(requests[0]!, /<memory>\\n- [^<]*boat is moored in Hoorn[^<]*<\/memory>/);
  // What memory added is for the model only.
  assert.deepEqual(
    (await history(main, ctx, 20)).map((m) => m.text),
    [text, "In Hoorn!"],
  );
  await app.close();
  const streamed = await stream;
  assert.match(streamed, /"text":"Where is my boat\?"/);
  assert.doesNotMatch(streamed, /moored/);
});
