import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  getSupportedThinkingLevels,
} from "@earendil-works/pi-ai";
import chat from "../plugins/chat/index.ts";
import specialists from "../plugins/specialists/index.ts";
import usage, { type diagnose } from "../plugins/usage/index.ts";
import {
  type Amount,
  activityOf,
  allTime,
  groupBy,
  periods,
  type Spent,
  sum,
  type UsageRecord,
} from "../plugins/usage/ledger.ts";
import { pricesOf, type readUsage } from "../plugins/usage/read.ts";
import { type Config, loadConfig, sharedKeys } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import { buildModels } from "../src/models.ts";

type App = Awaited<ReturnType<typeof openZorro>>;
type Data = Awaited<ReturnType<typeof readUsage>>["report"] & { model: ReturnType<typeof diagnose> };
type Summary = { periods: (Amount & { id: string })[]; allTime: Amount };

function temporaryHome(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "zorro-usage-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  return home;
}

/** Loads a config file with this content. JSON is YAML too. */
function load(t: TestContext, content: unknown) {
  const home = temporaryHome(t);
  writeFileSync(join(home, "config.yaml"), typeof content === "string" ? content : JSON.stringify(content));
  return loadConfig(home).config;
}

function setKey(t: TestContext, name: string, value: string) {
  const previous = process.env[name];
  process.env[name] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  });
}

const provider = (model: object = {}, changes: object = {}) => ({
  baseUrl: "http://127.0.0.1:9/v1",
  key: "ZORRO_USAGE_TEST_KEY",
  models: [{ id: "small", context: 65_536, ...model }],
  ...changes,
});
const withModel = (model: object) => ({ model: "box/small", providers: { box: provider(model) } });

const spent = (input: number, output: number, cost = 0, cacheRead = 0): Spent => ({
  input,
  output,
  cacheRead,
  cacheWrite: 0,
  totalTokens: input + output + cacheRead,
  cost: { total: cost },
});
const record = (entry: number, at: string, changes: Partial<UsageRecord> = {}): UsageRecord => ({
  entry,
  source: "main",
  at: Date.parse(at),
  model: "box/small",
  spent: spent(10, 5),
  stopReason: "stop",
  ...changes,
});
const unknown = () => undefined;
const free = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

test("the first config is neutral and points at this machine", (t) => {
  const home = temporaryHome(t);
  const { config } = loadConfig(home);
  assert.deepEqual([config.owner, config.model, config.thinking], ["Owner", "local/your-model-id", "low"]);
  assert.deepEqual(Object.keys(config.providers), ["local"]);
  assert.equal(new URL(config.providers.local!.baseUrl).hostname, "127.0.0.1");
  assert.equal(config.providers.local!.key, "ZORRO_MODEL_KEY");

  const written = readFileSync(join(home, "config.yaml"), "utf8");
  const addresses = written.match(/\d+\.\d+\.\d+\.\d+/g) ?? [];
  assert.deepEqual([...new Set(addresses)], ["127.0.0.1"]);
  assert.doesNotMatch(written, /qwen/i);
  // The file it wrote loads to the same settings.
  assert.deepEqual(loadConfig(home).config, config);
});

test("an explicit config stays as it is", (t) => {
  const explicit = {
    owner: "Someone",
    timezone: "UTC",
    port: 7900,
    model: "far/org/large",
    thinking: "high",
    providers: {
      far: {
        baseUrl: "http://model.example.com:8082/v1",
        key: "FAR_KEY",
        models: [{ id: "org/large", context: 262_144, images: true }],
      },
    },
    plugins: { memory: false },
  };
  assert.deepEqual(load(t, explicit), explicit);
});

test("a config with providers but no model finds the one that is meant", (t) => {
  const earlier = provider({ id: "qwen4-stock" });
  assert.equal(load(t, { providers: { qwen: earlier } }).model, "qwen/qwen4-stock");
  const more = { ...earlier, models: [{ id: "other", context: 65_536 }, ...earlier.models] };
  assert.equal(load(t, { providers: { qwen: more } }).model, "qwen/qwen4-stock");
  assert.equal(load(t, { providers: { box: provider() } }).model, "box/small");
  assert.throws(() => load(t, { providers: { a: provider(), b: provider() } }), /Set model in config\.yaml/);
  assert.throws(() => load(t, { providers: {} }), /Set model in config\.yaml/);
});

test("model settings reach Pi, and without them everything is as before", (t) => {
  const modelOf = (settings: object) => {
    const config = load(t, withModel(settings));
    return { config, model: buildModels(config).getModel("box", "small")! };
  };
  const plain = modelOf({});
  assert.deepEqual(getSupportedThinkingLevels(plain.model), ["off", "low", "high", "xhigh"]);
  assert.deepEqual(
    [plain.model.reasoning, plain.model.maxTokens, plain.model.contextWindow, plain.config.thinking],
    [true, 32_768, 65_536, "low"],
  );
  assert.deepEqual(plain.model.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.equal(pricesOf(plain.config)("box/small"), undefined);

  const priced = modelOf({
    maxOutput: 4_096,
    thinkingLevels: ["low", "high"],
    cost: { input: 1, output: 2, cacheRead: 0.1 },
    tags: ["local"],
  });
  assert.equal(priced.model.maxTokens, 4_096);
  assert.deepEqual(getSupportedThinkingLevels(priced.model), ["low", "high"]);
  assert.deepEqual(priced.model.cost, { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 });

  // The inherited level gives way to one the model has.
  const simple = modelOf({ reasoning: false });
  assert.equal(simple.config.thinking, "off");
  assert.equal(simple.model.reasoning, false);
  assert.deepEqual(getSupportedThinkingLevels(simple.model), ["off"]);
  assert.throws(
    () => load(t, { ...withModel({ reasoning: false }), thinking: "high" }),
    /does not support this thinking level.*off/,
  );
});

test("wrong provider and model settings are refused without quoting them", (t) => {
  const secret = "hunter2-secret";
  const cases: [string, object, RegExp][] = [
    ["password", provider({}, { baseUrl: `http://me:${secret}@127.0.0.1/v1` }), /baseUrl/],
    ["user name", provider({}, { baseUrl: `http://${secret}@127.0.0.1/v1` }), /baseUrl/],
    ["query", provider({}, { baseUrl: `http://127.0.0.1/v1?key=${secret}` }), /baseUrl/],
    ["fragment", provider({}, { baseUrl: `http://127.0.0.1/v1#${secret}` }), /baseUrl/],
    ["scheme", provider({}, { baseUrl: `file:///${secret}` }), /baseUrl/],
    ["no address", provider({}, { baseUrl: 5 }), /baseUrl/],
    ["the key itself", provider({}, { key: `sk-${secret}` }), /key must be the name of a variable/],
    ["no key", provider({}, { key: "" }), /key must be/],
    ["no models", provider({}, { models: secret }), /models must be a list/],
    ["no id", provider({ id: " " }), /model 1: needs an id/],
    ["context", provider({ context: 0 }), /context/],
    ["images", provider({ images: secret }), /images/],
    ["reasoning", provider({ reasoning: secret }), /reasoning/],
    ["output of zero", provider({ maxOutput: 0 }), /maxOutput/],
    ["output above the context", provider({ maxOutput: 65_537 }), /maxOutput/],
    ["unknown level", provider({ thinkingLevels: [secret] }), /thinkingLevels/],
    ["no level", provider({ thinkingLevels: [] }), /thinkingLevels/],
    ["levels without thinking", provider({ reasoning: false, thinkingLevels: ["low"] }), /reasoning: false/],
    ["negative price", provider({ cost: { input: -1, output: 1 } }), /cost/],
    ["half a price", provider({ cost: { input: 1 } }), /cost/],
    ["price in words", provider({ cost: { input: secret, output: 1 } }), /cost/],
    ["unknown price", provider({ cost: { input: 1, output: 1, [secret]: 1 } }), /cost/],
    ["tags", provider({ tags: [secret, 5] }), /tags/],
  ];
  for (const [name, box, reason] of cases)
    assert.throws(
      () => load(t, { model: "box/small", providers: { box } }),
      (error: Error) => {
        assert.match(error.message, /^Invalid provider settings for box: /, name);
        assert.match(error.message, reason, name);
        assert.equal(error.message.includes(secret), false, name);
        return true;
      },
    );
  assert.throws(
    () => load(t, `owner: Someone\nproviders: { box: { key: "${secret}`),
    (error: Error) => {
      assert.match(error.message, /not valid YAML/);
      assert.equal(`${error.stack} ${error.cause}`.includes(secret), false);
      return true;
    },
  );
});

test("one key for two servers gives a warning, and for one server none", (t) => {
  const warnings: string[] = [];
  t.mock.method(console, "warn", (line: unknown) => {
    warnings.push(String(line));
  });
  const other = (baseUrl: string) => ({
    model: "box/small",
    providers: { box: provider(), other: provider({}, { baseUrl }) },
  });
  assert.deepEqual(sharedKeys(load(t, other("http://127.0.0.1:9/other"))), []);
  assert.deepEqual(warnings, []);
  const config = load(t, other("https://model.example.com/v1"));
  assert.deepEqual(sharedKeys(config), [{ key: "ZORRO_USAGE_TEST_KEY", providers: ["box", "other"] }]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /box and other are different servers/);
  assert.doesNotMatch(warnings[0]!, /example\.com/);
});

test("an unknown cost is not the same as none", () => {
  const items = (...amounts: Spent[]) => amounts.map((each) => ({ model: "box/small", spent: each }));
  const dear = () => ({ input: 1, output: 2, cacheRead: 1, cacheWrite: 1 });
  assert.deepEqual(sum([], unknown), { input: 0, output: 0, tokens: 0, cost: 0, unpricedTokens: 0 });
  assert.deepEqual(sum(items(spent(10, 5, 0, 3)), unknown), {
    input: 13,
    output: 5,
    tokens: 18,
    cost: null,
    unpricedTokens: 18,
  });
  assert.deepEqual(sum(items(spent(10, 5)), free), {
    input: 10,
    output: 5,
    tokens: 15,
    cost: 0,
    unpricedTokens: 0,
  });
  // Pi recorded no cost for the first answer, as the price was only set after it.
  const mixed = sum(items(spent(10, 5), spent(100, 50, 0.25)), dear);
  assert.deepEqual([mixed.cost, mixed.unpricedTokens], [0.25, 15]);
  // A recorded cost holds even when the model has left the configuration.
  assert.equal(sum(items(spent(1, 1, 0.5)), unknown).cost, 0.5);
  // An answer that failed before it used anything does not make the unpriced one free.
  const failed = sum(items(spent(0, 0), spent(10, 5)), dear);
  assert.deepEqual([failed.cost, failed.unpricedTokens], [null, 15]);
});

test("the running total has what tools used in one row", () => {
  const total = allTime({ "box/small": spent(10, 10, 0.5) }, unknown, {
    draw: spent(20, 0, 0.25),
    classify: spent(5, 5),
  });
  assert.deepEqual(
    total.models.map(({ name, tokens, cost, unpricedTokens }) => [name, tokens, cost, unpricedTokens]),
    [
      ["tools", 30, 0.25, 10],
      ["box/small", 20, 0.5, 0],
    ],
  );
  assert.deepEqual([total.total.tokens, total.total.cost, total.total.unpricedTokens], [50, 0.75, 10]);
});

test("periods follow the owner's calendar and count an entry once", () => {
  const now = Date.parse("2027-03-10T02:00Z");
  const records = [
    record(1, "2027-02-08T12:00Z"),
    record(2, "2027-02-09T12:00Z"),
    record(3, "2027-03-03T12:00Z"),
    // Already the 10th in UTC, but still the 9th for the owner, for whom it also is the 9th now.
    record(4, "2027-03-10T01:00Z", { model: "far/large", spent: spent(100, 50) }),
    record(4, "2027-03-10T01:00Z", { model: "far/large", spent: spent(100, 50), source: "7" }),
  ];
  const [today, week, month] = periods(records, { now, timeZone: "America/New_York", priceOf: unknown });
  assert.deepEqual([today!.from, today!.to, today!.total.tokens], ["2027-03-09", "2027-03-09", 150]);
  assert.deepEqual([week!.from, week!.total.tokens], ["2027-03-03", 165]);
  assert.deepEqual([month!.from, month!.total.tokens], ["2027-02-08", 195]);
  assert.deepEqual(
    week!.models.map(({ name, tokens }) => [name, tokens]),
    [
      ["far/large", 150],
      ["box/small", 15],
    ],
  );
  const utc = periods(records, { now, timeZone: "UTC", priceOf: unknown });
  assert.deepEqual(
    utc.map(({ from, total }) => [from, total.tokens]),
    [
      ["2027-03-10", 150],
      ["2027-03-04", 150],
      ["2027-02-09", 180],
    ],
  );
});

test("sources, the running total and how answers ended add up", () => {
  const records = [
    record(1, "2027-03-01T10:00Z", { source: "7" }),
    record(2, "2027-03-01T11:00Z", { stopReason: "length" }),
    record(3, "2027-03-01T12:00Z", { stopReason: "error", spent: spent(0, 0) }),
    record(4, "2027-03-01T13:00Z", { stopReason: "aborted" }),
    record(5, "2027-03-01T14:00Z", { model: "far/large" }),
  ];
  assert.deepEqual(
    groupBy(records, "source", free).map(({ name, tokens }) => [name, tokens]),
    [
      ["main", 45],
      ["7", 15],
    ],
  );
  assert.deepEqual(activityOf(records, "box/small"), {
    answers: 2,
    failed: 1,
    stopped: 1,
    cutOff: 1,
    lastAnswerAt: "2027-03-01T11:00:00.000Z",
    lastFailureAt: "2027-03-01T12:00:00.000Z",
  });
  const total = allTime({ "box/small": spent(1, 1), "far/large": spent(10, 10, 0.5) }, unknown);
  assert.deepEqual(
    total.models.map(({ name, cost }) => [name, cost]),
    [
      ["far/large", 0.5],
      ["box/small", null],
    ],
  );
  assert.deepEqual([total.total.tokens, total.total.cost, total.total.unpricedTokens], [22, 0.5, 2]);
});

test("a price is found by the full name, or by the model alone when only one has it", () => {
  const priced = (input: number) => provider({ cost: { input, output: 1 } });
  const one = { providers: { box: priced(1) } } as unknown as Config;
  assert.equal(pricesOf(one)("box/small")?.input, 1);
  assert.equal(pricesOf(one)("small")?.input, 1);
  assert.equal(pricesOf(one)("constructor/small"), undefined);
  const two = { providers: { box: priced(1), other: priced(2) } } as unknown as Config;
  assert.equal(pricesOf(two)("other/small")?.input, 2);
  assert.equal(pricesOf(two)("small"), undefined);
});

const read = async <T>(app: App, path: string) => {
  const response = await app.fetch(new Request(`http://localhost${path}`));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const body = await response.text();
  return { body, value: JSON.parse(body) as T };
};

test("use is traced to chats and specialists, and looking changes nothing", {
  timeout: 20_000,
}, async (t) => {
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
    plugins: {},
  };
  const app = await openZorro({
    config,
    home: temporaryHome(t),
    models,
    persona: "test",
    plugins: { chat, specialists, usage },
  });
  t.after(() => app.close());
  const empty = (await read<Data>(app, "/usage/data")).value;
  assert.deepEqual([empty.periods[2]!.total.tokens, empty.periods[2]!.total.cost], [0, 0]);
  assert.deepEqual(empty.sources, []);

  const post = (path: string, body: object) =>
    app.fetch(new Request(`http://localhost${path}`, { method: "POST", body: JSON.stringify(body) }));
  const { id } = (await (await post("/threads", { title: "Side plans" })).json()) as { id: string };
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("delegate", { role: "analysis", task: "Compare tides" }), {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("Tides differ."),
    fauxAssistantMessage("Private words."),
    fauxAssistantMessage("Hello from the side."),
  ]);
  const { main, ctx, message, harness } = app.zorro;
  assert.equal((await (await main.submit(message("Get help.", "owner"), ctx)).wait(ctx)).status, "done");
  assert.equal((await post("/send", { text: "Hi", thread: id })).status, 200);
  await (await harness.conversation(Number(id) as typeof main.id, ctx))!.waitForIdle(ctx);

  const { body, value: data } = await read<Data>(app, "/usage/data");
  assert.doesNotMatch(body, /Private words|Get help/);
  assert.equal(data.complete, true);
  const source = (kind: string) => data.sources.filter((each) => each.kind === kind);
  assert.deepEqual(
    source("main").map((each) => [each.id, each.href, each.answers]),
    [["main", "/", 2]],
  );
  assert.deepEqual(
    source("thread").map((each) => [each.id, each.title, each.href, each.answers]),
    [[id, "Side plans", `/?thread=${id}`, 1]],
  );
  // Either its transcript is still there, or the report says that it is missing.
  assert.equal(source("specialist").length + data.specialistsWithoutUsage, 1);
  for (const { title, job } of source("specialist"))
    assert.deepEqual([title, job?.role, job?.status], ["Compare tides", "analysis", "done"]);

  const month = data.periods.find((period) => period.id === "month")!;
  const tokens = (rows: { tokens: number }[]) => rows.reduce((total, row) => total + row.tokens, 0);
  assert.ok(source("main")[0]!.tokens > 0 && source("thread")[0]!.tokens > 0);
  assert.equal(tokens(data.sources), month.total.tokens);
  assert.equal(tokens(month.models), month.total.tokens);
  assert.ok(data.allTime.total.tokens > 0);
  assert.equal(data.model.id, config.model);
  assert.ok(data.model.activity.answers >= 3);
  assert.match(data.model.problems.join(" "), /no server in config\.yaml/);

  const again = (await read<Data>(app, "/usage/data")).value;
  assert.deepEqual([again.sources, again.allTime], [data.sources, data.allTime]);
  const summary = (await read<Summary>(app, "/usage")).value;
  assert.deepEqual(
    summary.periods.map((period) => period.id),
    ["today", "week", "month"],
  );
  assert.equal(summary.periods[2]!.tokens, month.total.tokens);
  assert.deepEqual(summary.allTime, data.allTime.total);
});

test("a local server's tokens get the configured price, and stay unpriced without one", {
  timeout: 20_000,
}, async (t) => {
  const secret = "usage-test-secret";
  setKey(t, "ZORRO_USAGE_TEST_KEY", secret);
  const requests: Record<string, unknown>[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push(JSON.parse(body));
    response.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = {
      id: "mock",
      object: "chat.completion.chunk",
      created: 1,
      model: "small",
      choices: [{ index: 0, delta: { role: "assistant", content: "Hello" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1_000, completion_tokens: 500, total_tokens: 1_500 },
    };
    response.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const { port } = server.address() as AddressInfo;

  const run = async (settings: object) => {
    const box = provider({ reasoning: false, ...settings }, { baseUrl: `http://127.0.0.1:${port}/v1` });
    const config = load(t, { timezone: "UTC", model: "box/small", providers: { box } });
    const app = await openZorro({
      config,
      home: temporaryHome(t),
      models: buildModels(config),
      persona: "test",
      plugins: { usage },
    });
    try {
      const { main, ctx, message } = app.zorro;
      const settled = await (await main.submit(message("Hi", "owner"), ctx)).wait(ctx);
      assert.equal(settled.status, "done", JSON.stringify(settled));
      const { body, value } = await read<Data>(app, "/usage/data");
      assert.equal(body.includes(secret) || body.includes(String(port)), false);
      return value;
    } finally {
      await app.close();
    }
  };

  const priced = await run({ cost: { input: 1, output: 2 }, tags: ["local"] });
  for (const total of [priced.periods[2]!.total, priced.allTime.total]) {
    assert.deepEqual([total.input, total.output, total.tokens, total.unpricedTokens], [1_000, 500, 1_500, 0]);
    // 1,000 tokens at one dollar and 500 at two dollars per million.
    assert.ok(Math.abs(total.cost! - 0.002) < 1e-9, String(total.cost));
  }
  assert.equal(priced.model.location, "this machine");
  assert.deepEqual(priced.model.problems, []);
  assert.deepEqual(priced.model.settings?.tags, ["local"]);
  assert.deepEqual(priced.model.settings?.price, { input: 1, output: 2, cacheRead: 1, cacheWrite: 1 });
  assert.deepEqual([priced.model.activity.answers, priced.model.activity.failed], [1, 0]);

  const unpriced = await run({});
  assert.equal(unpriced.model.settings?.price, null);
  const free = await run({ cost: { input: 0, output: 0 } });
  for (const pick of [(data: Data) => data.periods[2]!.total, (data: Data) => data.allTime.total]) {
    assert.deepEqual([pick(unpriced).cost, pick(unpriced).unpricedTokens], [null, 1_500]);
    assert.deepEqual([pick(free).cost, pick(free).unpricedTokens], [0, 0]);
  }
  assert.equal(requests.length, 3);
  // A model that cannot think is not asked to.
  assert.ok(requests.every((request) => !("reasoning_effort" in request)));
});
