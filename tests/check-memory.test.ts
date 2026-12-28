/** The memory check with the real kernel, chat and memory, and a server on this machine in place of the model. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import {
  checkMemory,
  type MemoryCheckOptions,
  type MemoryReport,
  render,
  SAID,
} from "../scripts/check-memory.ts";

const PROJECT = join(import.meta.dirname, "..");
const KEY = "ZORRO_CHECK_MEMORY_TEST_KEY";
const SECRET = "secret-check-memory-token";
const PRIVATE = "private words of the owner";
const STEPS = ["config", "learn", "source", "recall", "correct", "forget", "cleanup"];
const LIMIT = { timeout: 60_000 };

type Message = { id: string; new: boolean; text: string; sent: string };
type Asked = { messages?: Message[]; found?: string[]; claims?: { claim: number }[]; faulty?: unknown[] };
type Seen = { body: string; model: string; authorization?: string; asked: Asked };

/** What the model claims about the message. A test changes the fields it is about. */
const claim = (evidence: string, more: object = {}) => ({
  text: "The owner prefers trains over planes for trips.",
  kind: "preference",
  salience: "normal",
  confidence: 0.95,
  quote: "I always prefer trains over planes",
  evidence: [evidence],
  ...more,
});

/** A server that speaks like the model's. It finds the claims it is told to, and lets every review pass. */
async function modelServer(t: TestContext) {
  const state = {
    seen: [] as Seen[],
    mode: "answer" as "answer" | "hang" | "prose" | "refuse",
    claims: (id: string): object[] => [claim(id)],
    /** Called with each request, before it is answered. */
    asked: () => {},
    port: 0,
  };
  const answerTo = ({ messages = [], found, claims, faulty }: Asked) => {
    const fresh = messages.filter((message) => message.new);
    if (found || faulty) return { claims: fresh.flatMap(({ id }) => state.claims(id)), more: false };
    if (claims) return { verdicts: claims.map((each) => ({ claim: each.claim, verdict: "ok" })), missed: [] };
    return { edits: [] };
  };
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const { model, messages } = JSON.parse(body) as {
      model: string;
      messages: { content: string | { text: string }[] }[];
    };
    const { content } = messages.at(-1)!;
    const input = typeof content === "string" ? content : content.map(({ text }) => text).join("");
    const asked = JSON.parse(input) as Asked;
    const { authorization } = request.headers;
    state.seen.push({ body, model, asked, ...(authorization === undefined ? {} : { authorization }) });
    state.asked();
    if (state.mode === "hang") return;
    if (state.mode === "refuse") {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: `${PRIVATE} ${SECRET}` } }));
      return;
    }
    const chunk = {
      id: "mock",
      object: "chat.completion.chunk",
      created: 1,
      model: "mock",
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            content: state.mode === "prose" ? PRIVATE : JSON.stringify(answerTo(asked)),
          },
          finish_reason: "stop",
        },
      ],
    };
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  state.port = (server.address() as AddressInfo).port;
  return state;
}

/** Every file below a folder with its content, permissions and time. */
const snapshot = (folder: string): string[] =>
  readdirSync(folder, { recursive: true, encoding: "utf8" })
    .sort()
    .map((name) => {
      const stats = lstatSync(join(folder, name));
      const content = stats.isFile() ? readFileSync(join(folder, name)) : "";
      const digest = createHash("sha256").update(content).digest("hex");
      return `${name} ${stats.mode} ${stats.mtimeMs} ${digest}`;
    });

/** An owner's home with facts and chats that the check must leave alone, and an empty folder for temporary files. */
async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "zorro-check-memory-test-"));
  const environment = { ...process.env };
  t.after(() => {
    for (const name of Object.keys(process.env)) if (!(name in environment)) delete process.env[name];
    Object.assign(process.env, environment);
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  for (const name of Object.keys(process.env)) if (/^(ZORRO|COMPOSIO)_/.test(name)) delete process.env[name];
  const temporary = join(root, "tmp");
  const home = join(root, "home");
  for (const folder of [temporary, home, join(home, "memory")]) mkdirSync(folder, { mode: 0o700 });
  process.env.TMPDIR = temporary;

  const model = await modelServer(t);
  const write = (name: string, content: string) => writeFileSync(join(home, name), content, { mode: 0o600 });
  // JSON is YAML too.
  write(
    "config.yaml",
    JSON.stringify({
      owner: PRIVATE,
      timezone: "UTC",
      model: "local/brain",
      thinking: "off",
      providers: {
        local: {
          baseUrl: `http://127.0.0.1:${model.port}/v1`,
          key: KEY,
          models: [
            { id: "brain", context: 131_072 },
            { id: "other", context: 131_072 },
          ],
        },
        // Has no key, and nothing listens there.
        unrelated: {
          baseUrl: "http://127.0.0.1:1/v1",
          key: "ZORRO_CHECK_MEMORY_TEST_UNSET",
          models: [{ id: "gone", context: 131_072 }],
        },
      },
      plugins: { memory: { embeddings: true } },
    }),
  );
  write("secrets.env", `${KEY}=${SECRET}\n`);
  write("persona.md", PRIVATE);
  write("USER.md", `- ${PRIVATE}\n`);
  write("memory/2026-01-01.md", `# 2026-01-01\n\n- ${PRIVATE}\n`);
  write("zorro.sqlite", PRIVATE);

  /** Runs the check, and proves each time that it leaves nothing behind and gives nothing away. */
  const run = async (options: Partial<MemoryCheckOptions> = {}) => {
    const before = snapshot(home);
    const report = await checkMemory({ home, learnTimeout: 20_000, stepTimeout: 20_000, ...options });
    assert.deepEqual(snapshot(home), before, "The owner's home changed");
    assert.deepEqual(readdirSync(temporary), [], "The temporary home is still there");
    assertDiscreet(`${JSON.stringify(report)}\n${render(report)}`);
    assert.deepEqual(
      report.checks.map(({ id }) => id),
      STEPS,
    );
    return report;
  };
  const assertDiscreet = (text: string) => {
    for (const hidden of [SECRET, PRIVATE, KEY, root, `:${model.port}`, "local/brain", SAID])
      assert.equal(text.includes(hidden), false, `The report holds ${hidden}`);
  };
  return { root, home, temporary, model, write, run, assertDiscreet };
}

const states = ({ checks }: MemoryReport) => checks.map(({ state }) => state);
/** The step that failed. All before it must have passed, and none after it may have run. */
function brokenAt(report: MemoryReport) {
  const at = report.checks.findIndex(({ state }) => state === "fail");
  assert.equal(report.state, "fail");
  assert.notEqual(at, -1);
  const steps = states(report).slice(0, -1);
  assert.deepEqual(
    steps,
    steps.map((_, index) => (index < at ? "ok" : index === at ? "fail" : "skip")),
  );
  return report.checks[at]!;
}

test("a working model passes every step, and sees made-up words only", LIMIT, async (t) => {
  const f = await fixture(t);
  const log = t.mock.method(console, "log", () => {});
  const report = await f.run();
  assert.deepEqual(
    states(report),
    STEPS.map(() => "ok"),
    render(report),
  );
  assert.equal(report.state, "ok");
  assert.equal(log.mock.callCount(), 0);
  console.log("again");
  assert.equal(log.mock.callCount(), 1, "The console was not given back");
  assert.equal(process.env.ZORRO_API_ONLY, undefined);

  const [first] = f.model.seen;
  assert.ok(first);
  assert.deepEqual(
    first.asked.messages!.map(({ text, new: fresh }) => [text, fresh]),
    [[SAID, true]],
  );
  assert.match(first.asked.messages![0]!.sent, /2020-01-1[456]/);
  // The message is learned from once, whatever memory asks for its standing pages.
  assert.equal(f.model.seen.filter(({ asked }) => asked.found).length, 1);
  for (const { body, model, authorization } of f.model.seen) {
    assert.equal(model, "brain");
    assert.equal(authorization, `Bearer ${SECRET}`);
    assert.equal(body.includes(PRIVATE), false);
    assert.equal((JSON.parse(body) as { tools?: unknown }).tools, undefined);
  }
});

test("the model chosen at /preferences is the one that is tried", LIMIT, async (t) => {
  const f = await fixture(t);
  f.write("preferences.json", JSON.stringify({ model: "local/other", persona: PRIVATE }));
  assert.equal((await f.run()).state, "ok");
  assert.deepEqual([...new Set(f.model.seen.map(({ model }) => model))], ["other"]);
});

test("a model that memory cannot use is a failure, told without quoting it", LIMIT, async (t) => {
  const f = await fixture(t);
  const cases: [string, Partial<typeof f.model>, string, RegExp][] = [
    ["refused", { mode: "refuse" }, "learn", /could not be reached, refused/],
    ["not JSON", { mode: "prose" }, "learn", /did not answer as asked/],
    ["no claim", { claims: () => [] }, "learn", /no claim that passed/],
    [
      "a quote that nobody said",
      { claims: (id) => [claim(id, { quote: "I love trains" })] },
      "learn",
      /no claim that passed/,
    ],
    [
      "a claim about something else",
      { claims: (id) => [claim(id, { quote: "When you plan a trip for me" })] },
      "source",
      /No claim quotes the preference/,
    ],
  ];
  const { mode, claims } = f.model;
  for (const [name, change, id, detail] of cases) {
    Object.assign(f.model, { mode, claims, ...change });
    const broken = brokenAt(await f.run());
    assert.equal(broken.id, id, name);
    assert.match(broken.detail, detail, name);
  }
});

test("several claims from the message are all checked and forgotten", LIMIT, async (t) => {
  const f = await fixture(t);
  const other = { text: "The owner has trips planned for them.", quote: "When you plan a trip for me" };
  f.model.claims = (id) => [claim(id, other), claim(id)];
  const report = await f.run();
  assert.equal(report.state, "ok", render(report));
});

test("a model that hangs is given up, and so is a check that is stopped", LIMIT, async (t) => {
  const f = await fixture(t);
  f.model.mode = "hang";
  const late = brokenAt(await f.run({ learnTimeout: 3_000 }));
  assert.equal(late.id, "learn");
  assert.match(late.detail, /too long/);

  const stop = new AbortController();
  f.model.asked = () => stop.abort();
  const stopped = brokenAt(await f.run({ signal: stop.signal }));
  assert.equal(stopped.id, "learn");
  assert.match(stopped.detail, /stopped/);

  const before = f.model.seen.length;
  assert.equal(brokenAt(await f.run({ signal: AbortSignal.abort() })).id, "config");
  assert.equal(f.model.seen.length, before);
});

test("without a usable configuration nothing is created or asked", LIMIT, async (t) => {
  const f = await fixture(t);
  const missing = join(f.root, "missing");
  const absent = await checkMemory({ home: missing });
  assert.match(brokenAt(absent).detail, /no config\.yaml/);
  assert.equal(absent.checks.at(-1)!.state, "skip");
  assert.equal(existsSync(missing), false);

  f.write("secrets.env", "");
  const keyless = brokenAt(await f.run());
  assert.equal(keyless.id, "config");
  assert.match(keyless.detail, /no usable server or key/);

  f.write("config.yaml", `owner: [${SECRET}\n`);
  assert.match(brokenAt(await f.run()).detail, /cannot be used/);
  assert.deepEqual(f.model.seen, []);
});

test("the command needs --check-model before it asks the model anything", LIMIT, async (t) => {
  const f = await fixture(t);
  /** Not synchronous: the stand-in for the model answers from this process. */
  const command = (...args: string[]) =>
    new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      const all = ["--no-warnings", join(PROJECT, "scripts/check-memory.ts"), ...args];
      execFile(process.execPath, all, { encoding: "utf8" }, (error, stdout, stderr) =>
        resolve({ code: error ? Number(error.code) : 0, stdout, stderr }),
      );
    });
  const before = snapshot(f.home);
  const refused = [[], ["--home", f.home], ["--check-model", "--home", ""], ["--check-model", "--unknown"]];
  for (const args of refused) {
    const { code, stdout, stderr } = await command(...args);
    assert.equal(code, 2, args.join(" "));
    assert.equal(stdout, "");
    assert.match(stderr, /^Usage:/);
  }
  assert.equal((await command("--help")).code, 0);
  assert.deepEqual(f.model.seen, []);

  const good = await command("--check-model", "--home", f.home, "--json");
  assert.equal(good.code, 0, good.stdout + good.stderr);
  assert.equal(good.stderr, "");
  const report = JSON.parse(good.stdout) as MemoryReport;
  assert.equal(report.format, "zorro-memory-check");
  assert.equal(report.state, "ok");

  f.model.mode = "refuse";
  const bad = await command("--check-model", "--home", f.home);
  assert.equal(bad.code, 1, bad.stderr);
  assert.match(bad.stdout, /^FAIL {2}learn /m);
  assert.match(bad.stdout, /^OK {4}cleanup /m);
  for (const { stdout, stderr } of [good, bad]) f.assertDiscreet(stdout + stderr);
  assert.deepEqual(readdirSync(f.temporary), []);
  assert.deepEqual(snapshot(f.home), before);
});

test("no npm script runs the check", () => {
  const { scripts } = JSON.parse(readFileSync(join(PROJECT, "package.json"), "utf8")) as {
    scripts: Record<string, string>;
  };
  assert.deepEqual(
    Object.values(scripts).filter((script) => script.includes("scripts/check-memory")),
    [],
  );
});
