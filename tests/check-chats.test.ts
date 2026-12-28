/**
 * The check of the owner's chats with the real kernel and chat plugin, and a server on this machine in place of the
 * model. The tool that reads other chats is a stand-in, so these tests do not depend on how the real ones are called.
 */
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
import { defineTool, section } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import chat from "../plugins/chat/index.ts";
import { type ChatsCheckOptions, type ChatsReport, checkChats, render } from "../scripts/check-chats.ts";
import { scanHistory, toMessage } from "../src/history.ts";
import { type Plugin, type PluginParts, say, type Zorro } from "../src/plugin.ts";

const PROJECT = join(import.meta.dirname, "..");
const KEY = "ZORRO_CHECK_CHATS_TEST_KEY";
const SECRET = "secret-check-chats-token";
const PRIVATE = "private words of the owner";
const STEPS = [
  ...["config", "isolate", "tools", "across", "forget", "fresh", "gone"],
  ...["branch", "beyond", "cut", "cleanup"],
];
/** Only a request of a side chat that still has its source holds this. */
const CONTINUED = "branched this chat";
const LIMIT = { timeout: 120_000 };

type Content = string | { text?: string }[] | null;
type Body = {
  model: string;
  messages: { role: string; content: Content }[];
  tools?: { function: { name: string } }[];
};
type Seen = { body: string; authorization?: string };

const textOf = (content: Content) =>
  typeof content === "string" ? content : (content ?? []).map(({ text = "" }) => text).join("");

/** A server that speaks like the model's. It looks up what it is asked with the tool it gets, and reads the result. */
async function modelServer(t: TestContext) {
  const state = {
    seen: [] as Seen[],
    /** `guess` answers without the tool, `mute` keeps what it returned to itself, and `search` never stops using it. */
    mode: "answer" as "answer" | "guess" | "mute" | "search" | "refuse" | "hang",
    /** Called with each request, before it is answered. */
    asked: () => {},
    port: 0,
  };
  const reply = ({ messages, tools = [] }: Body) => {
    const asked = messages.findLast(({ role }) => role === "user")!;
    const boat = /What is the (\w+) boat called\?/.exec(textOf(asked.content))![1]!;
    const last = messages.at(-1)!;
    if (state.mode === "guess") return { content: "It is called Nobody." };
    if (last.role === "tool" && state.mode !== "search") {
      const name = new RegExp(`The ${boat} boat is called (\\w+)`).exec(textOf(last.content))?.[1];
      return { content: name && state.mode !== "mute" ? `It is called ${name}.` : "I found nothing." };
    }
    const call = { name: tools[0]!.function.name, arguments: JSON.stringify({ words: `${boat} boat` }) };
    return {
      tool_calls: [{ index: 0, id: `call_${state.seen.length}`, type: "function", function: call }],
    };
  };
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const { authorization } = request.headers;
    state.seen.push({ body, ...(authorization === undefined ? {} : { authorization }) });
    state.asked();
    if (state.mode === "hang") return;
    if (state.mode === "refuse") {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: `${PRIVATE} ${SECRET}` } }));
      return;
    }
    const delta = reply(JSON.parse(body) as Body);
    const reason = "tool_calls" in delta ? "tool_calls" : "stop";
    const chunk = {
      id: "mock",
      object: "chat.completion.chunk",
      created: 1,
      model: "mock",
      choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: reason }],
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

/** Every message in the owner's chats that has these words. With `deleted`, also those they have deleted. */
async function look({ services, ctx }: Zorro, words: string, deleted = false): Promise<string> {
  const range = deleted ? { skip: () => false } : {};
  const pages = await Promise.all(
    (await services.threads!()).map((each) => scanHistory(each, ctx, 100, toMessage, range)),
  );
  const found = pages.flat().filter(({ text }) => text.includes(words));
  return found.map(({ text }) => text).join("\n") || "Nothing found.";
}

/** The real chat plugin with some parts replaced. */
const changed =
  (change: (made: PluginParts, zorro: Zorro) => PluginParts): Plugin =>
  async (zorro, options) => {
    const made = await chat(zorro, options);
    return { ...made, ...change(made, zorro) };
  };
const peek = (find: (words: string) => Promise<string>, name = "peek") =>
  defineTool({
    name,
    description: "Finds messages with these words in all chats of the owner.",
    parameters: obj({ words: str() }),
    replay: "safe",
    execute: async ({ words }) => say(await find(words)),
  });
const withTool = (deleted = false) =>
  changed(({ extension }, zorro) => ({
    extension: { ...extension, tools: [peek((words) => look(zorro, words, deleted))] },
  }));
const reading = withTool();
const toolless = changed(({ extension }) => ({ extension: { ...extension, tools: [] } }));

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

/** An owner's home that the check must leave alone, and an empty folder for temporary files. */
async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "zorro-check-chats-test-"));
  const environment = { ...process.env };
  t.after(() => {
    for (const name of Object.keys(process.env)) if (!(name in environment)) delete process.env[name];
    Object.assign(process.env, environment);
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  for (const name of Object.keys(process.env)) if (/^(ZORRO|COMPOSIO)_/.test(name)) delete process.env[name];
  const temporary = join(root, "tmp");
  const home = join(root, "home");
  for (const folder of [temporary, home]) mkdirSync(folder, { mode: 0o700 });
  process.env.TMPDIR = temporary;

  const model = await modelServer(t);
  const write = (name: string, content: string) => writeFileSync(join(home, name), content, { mode: 0o600 });
  // JSON is YAML too.
  const configure = (baseUrl: string) =>
    write(
      "config.yaml",
      JSON.stringify({
        owner: PRIVATE,
        timezone: "UTC",
        model: "local/brain",
        thinking: "off",
        providers: { local: { baseUrl, key: KEY, models: [{ id: "brain", context: 131_072 }] } },
      }),
    );
  configure(`http://127.0.0.1:${model.port}/v1`);
  write("secrets.env", `${KEY}=${SECRET}\n`);
  write("persona.md", PRIVATE);
  write("zorro.sqlite", PRIVATE);

  const assertDiscreet = (text: string) => {
    for (const hidden of [SECRET, PRIVATE, KEY, root, `:${model.port}`, "local/brain", "boat", "peek"])
      assert.equal(text.includes(hidden), false, `The report holds ${hidden}`);
  };
  /** Runs the check, and proves each time that it leaves nothing behind and gives nothing away. */
  const run = async (options: ChatsCheckOptions) => {
    const before = snapshot(home);
    const report = await checkChats({ askTimeout: 20_000, stepTimeout: 20_000, ...options });
    assert.deepEqual(snapshot(home), before, "The owner's home changed");
    assert.deepEqual(readdirSync(temporary), [], "The temporary home is still there");
    assert.equal(process.env[KEY], undefined, "The owner's key is still loaded");
    assertDiscreet(`${JSON.stringify(report)}\n${render(report)}`);
    assert.deepEqual(
      report.checks.map(({ id }) => id),
      STEPS,
    );
    return report;
  };
  const ask = (options: ChatsCheckOptions = {}) => run({ home, plugin: reading, ...options });
  return { root, home, temporary, model, write, configure, run, ask, assertDiscreet };
}

const states = ({ checks }: ChatsReport) => Object.fromEntries(checks.map(({ id, state }) => [id, state]));
/** The step that failed. In a check with the model, all before it have passed and none after it has run. */
function brokenAt(report: ChatsReport) {
  const at = report.checks.findIndex(({ state }) => state === "fail");
  assert.equal(report.state, "fail");
  assert.notEqual(at, -1, render(report));
  if (report.mode === "model")
    assert.deepEqual(
      report.checks.slice(0, -1).map(({ state }) => state),
      STEPS.slice(0, -1).map((_, index) => (index < at ? "ok" : index === at ? "fail" : "skip")),
    );
  return report.checks[at]!;
}

test("without a model, the real chats stay apart and keep deleted words away", LIMIT, async (t) => {
  const f = await fixture(t);
  const log = t.mock.method(console, "log", () => {});
  const expected = {
    config: "skip",
    isolate: "ok",
    across: "skip",
    forget: "ok",
    fresh: "skip",
    gone: "skip",
    branch: "ok",
    beyond: "skip",
    cut: "ok",
    cleanup: "ok",
  };
  // Whether the plugin of this checkout has tools is not what this test is about.
  const { tools, ...others } = states(await f.run({}));
  assert.deepEqual(others, expected);
  assert.ok(tools === "ok" || tools === "skip");
  assert.equal(log.mock.callCount(), 0);
  console.log("again");
  assert.equal(log.mock.callCount(), 1, "The console was not given back");
  assert.equal(process.env.ZORRO_API_ONLY, undefined);

  const report = await f.run({ plugin: toolless });
  assert.equal(report.state, "ok");
  assert.equal(report.mode, "offline");
  assert.deepEqual(states(report), { ...expected, tools: "skip" });
  assert.deepEqual(states(await f.run({ plugin: reading })), { ...expected, tools: "ok" });
  assert.deepEqual(f.model.seen, []);
});

test("mixed-up chats and a deletion that does nothing are found without a model", LIMIT, async (t) => {
  const f = await fixture(t);
  const mixed = changed(({ routes }) => ({
    routes: {
      ...routes,
      "GET /history": () => routes!["GET /history"]!(new Request("http://localhost/history?thread=main")),
    },
  }));
  const copied = brokenAt(await f.run({ plugin: mixed }));
  assert.equal(copied.id, "isolate");
  assert.match(copied.detail, /copy of another/);

  const kept = changed(({ routes }) => ({
    routes: { ...routes, "POST /messages/context": () => Response.json({ ok: true }) },
  }));
  const shown = brokenAt(await f.run({ plugin: kept }));
  assert.equal(shown.id, "forget");
  assert.match(shown.detail, /still shown/);
});

test("a model that uses the tool passes every step, and sees made-up words only", LIMIT, async (t) => {
  const f = await fixture(t);
  const report = await f.ask();
  assert.equal(report.state, "ok", render(report));
  assert.equal(report.mode, "model");
  assert.deepEqual([...new Set(report.checks.map(({ state }) => state))], ["ok"]);

  // Six questions among the three chats, two for what was kept and two for what was deleted. Then three in side chats
  // that have their source, and two in side chats that lost it. Each takes a tool call.
  assert.equal(f.model.seen.length, 30);
  assert.deepEqual(
    f.model.seen.map(({ body }) => body.includes(CONTINUED)),
    Array.from({ length: 30 }, (_, index) => index >= 20 && index < 26),
  );
  // Only who asks for something deleted says that it may be gone, and when to stop looking.
  assert.deepEqual(
    f.model.seen.map(({ body }) => body.includes("Search my chats once.")),
    Array.from({ length: 30 }, (_, index) => (index >= 16 && index < 20) || index >= 26),
  );
  for (const { body, authorization } of f.model.seen) {
    const { model, tools } = JSON.parse(body) as Body;
    assert.equal(model, "brain");
    assert.equal(authorization, `Bearer ${SECRET}`);
    assert.equal(body.includes(PRIVATE), false);
    assert.deepEqual(
      tools?.map((tool) => tool.function.name),
      ["peek"],
    );
  }
});

test("an answer counts only when a tool has brought it from the other chat", LIMIT, async (t) => {
  const f = await fixture(t);
  const useless = changed(({ extension }) => ({
    extension: { ...extension, tools: [peek(async () => "Nothing found.")] },
  }));
  const prompted = changed(({ extension }, zorro) => ({
    extension: {
      ...extension,
      tools: [peek((words) => look(zorro, words))],
      sections: [...(extension?.sections ?? []), section("others", () => look(zorro, "boat"))],
    },
  }));
  const cases: [string, typeof f.model.mode, Plugin, string, RegExp][] = [
    ["no tools", "answer", toolless, "tools", /registers no tools/],
    ["no tool call", "guess", reading, "across", /without calling a tool/],
    ["nothing returned", "answer", useless, "across", /did not return/],
    ["not in the answer", "mute", reading, "across", /answer does not have them/],
    ["told in the prompt", "answer", prompted, "across", /in the prompt before/],
    ["refused", "refuse", reading, "across", /could not be reached, refused/],
  ];
  for (const [name, mode, plugin, id, detail] of cases) {
    f.model.mode = mode;
    const broken = brokenAt(await f.ask({ plugin }));
    assert.equal(broken.id, id, name);
    assert.match(broken.detail, detail, name);
  }
});

test("a tool that still returns a deleted message is found", LIMIT, async (t) => {
  const f = await fixture(t);
  const broken = brokenAt(await f.ask({ plugin: withTool(true) }));
  assert.equal(broken.id, "gone");
  assert.match(broken.detail, /still reaches another chat/);
});

test("a side chat that starts with too little or too much is found without a model", LIMIT, async (t) => {
  const f = await fixture(t);
  /** Makes a route only claim to have done its work, the nth time that a request has this value in this field. */
  const ignoring = (route: string, field: string, value: unknown, nth: number) => {
    let met = 0;
    return changed(({ routes }) => ({
      routes: {
        ...routes,
        [route]: async (request: Request) => {
          const body = (await request.clone().json()) as Record<string, unknown>;
          if (body[field] === value && ++met === nth) return Response.json({ ok: true });
          return routes![route]!(request);
        },
      },
    }));
  };
  const sourceless = changed(({ routes }) => ({
    routes: {
      ...routes,
      "POST /threads": async (request: Request) => {
        const { title } = (await request.json()) as { title?: string };
        const body = JSON.stringify({ title });
        return routes!["POST /threads"]!(new Request(request.url, { method: "POST", body }));
      },
    },
  }));
  // The second start is the restart after the first deletions, and the third the one with side chats waiting.
  let starts = 0;
  const forgetful = changed((_made, { services }) => {
    if (++starts === 3) services.branchPoint = async () => undefined;
    return {};
  });
  // Every message that is neither deleted nor hidden, so also those after the one a side chat continues from.
  const talkative = changed(({ extension }, zorro) => ({
    extension: {
      ...extension,
      sections: [...(extension?.sections ?? []), section("others", () => look(zorro, "boat"))],
    },
  }));
  const hiding = ignoring("POST /messages/context", "action", "hide", 1);
  // The first message and the first chat to go are those of an earlier step.
  const keepingMessage = ignoring("POST /messages/context", "action", "delete", 2);
  const keepingChat = ignoring("POST /threads/update", "deleted", true, 2);
  const cases: [string, Plugin, string, RegExp][] = [
    ["no source", sourceless, "branch", /without the message/],
    ["no source after the restart", forgetful, "branch", /without the message/],
    ["later messages", talkative, "branch", /with a later, hidden/],
    ["a hidden message", hiding, "branch", /with a later, hidden/],
    ["a deleted message", keepingMessage, "cut", /with a later, hidden, deleted/],
    ["a deleted chat", keepingChat, "cut", /with a later, hidden, deleted/],
  ];
  for (const [name, plugin, id, detail] of cases) {
    const broken = brokenAt(await f.run({ plugin }));
    assert.equal(broken.id, id, name);
    assert.match(broken.detail, detail, name);
  }
  assert.equal(starts, 3);
  assert.deepEqual(f.model.seen, []);
});

test("a model has to use what a side chat came with, and look up what it did not", LIMIT, async (t) => {
  const f = await fixture(t);
  const cases: [typeof f.model.mode, string, string, RegExp][] = [
    ["mute", "Answer with its name.", "branch", /answer does not have them/],
    ["guess", "Look in my other chats", "beyond", /without calling a tool/],
  ];
  for (const [mode, words, id, detail] of cases) {
    f.model.mode = "answer";
    f.model.asked = () => {
      const { body } = f.model.seen.at(-1)!;
      if (body.includes(CONTINUED) && body.includes(words)) f.model.mode = mode;
    };
    const broken = brokenAt(await f.ask());
    assert.equal(broken.id, id);
    assert.match(broken.detail, detail);
  }
});

test("a failed question tells how it ended, in fixed words and counts", LIMIT, async (t) => {
  const f = await fixture(t);
  // The questions before the last step take 26 requests. From then on, the model never comes to an answer.
  f.model.asked = () => {
    if (f.model.seen.length > 26) f.model.mode = "search";
  };
  const endless = brokenAt(await f.ask());
  assert.equal(endless.id, "cut");
  assert.match(endless.detail, /^The model kept calling tools up to the limit/);
  assert.match(
    endless.detail,
    / strategy=deleted, state=failed, cause=turn_limit, requests=8, tool calls: other 8\.$/,
  );
  assert.equal(f.model.seen.length, 34, "It was asked again");

  f.model.asked = () => {};
  const named = changed(({ extension }, zorro) => ({
    extension: { ...extension, tools: [peek((words) => look(zorro, words), "chat_search")] },
  }));
  const known = brokenAt(await f.ask({ plugin: named }));
  assert.equal(known.id, "across");
  assert.match(
    known.detail,
    / strategy=elsewhere, state=failed, cause=turn_limit, requests=8, tool calls: chat_search 8\.$/,
  );

  f.model.mode = "refuse";
  const refused = brokenAt(await f.ask());
  assert.match(refused.detail, /^The model could not be reached, refused/);
  assert.match(refused.detail, / state=failed, cause=model_error, requests=\d+, tool calls: none\.$/);

  // It ended with an answer, and that was the wrong one.
  f.model.mode = "mute";
  const wrong = brokenAt(await f.ask());
  assert.match(wrong.detail, / state=done, cause=none, requests=2, tool calls: other 1\.$/);
});

test("a search that still finds what a side chat was continued from is found", LIMIT, async (t) => {
  const f = await fixture(t);
  // The fourth start is the restart after the source of each side chat is deleted.
  let starts = 0;
  const leaking = changed(({ routes }) => {
    const leaks = ++starts === 4;
    return {
      routes: {
        ...routes,
        "GET /search": (request: Request) =>
          leaks ? Response.json({ results: [{ thread: "main" }] }) : routes!["GET /search"]!(request),
      },
    };
  });
  const broken = brokenAt(await f.run({ plugin: leaking }));
  assert.equal(broken.id, "cut");
  assert.match(broken.detail, /still shown, found/);
  assert.equal(starts, 4);
});

test("a model that hangs is given up, and so is a check that is stopped", LIMIT, async (t) => {
  const f = await fixture(t);
  f.model.mode = "hang";
  const late = brokenAt(await f.ask({ askTimeout: 1_000 }));
  assert.equal(late.id, "across");
  assert.match(late.detail, /too long/);
  assert.match(late.detail, / state=working, cause=none, requests=1, tool calls: none\.$/);

  const stop = new AbortController();
  f.model.asked = () => stop.abort();
  const stopped = brokenAt(await f.ask({ signal: stop.signal }));
  assert.equal(stopped.id, "across");
  assert.match(stopped.detail, /stopped/);

  const before = f.model.seen.length;
  assert.equal(brokenAt(await f.ask({ signal: AbortSignal.abort() })).id, "config");
  assert.equal(f.model.seen.length, before);
});

test("a missing, broken or remote configuration is not used", LIMIT, async (t) => {
  const f = await fixture(t);
  const missing = join(f.root, "missing");
  const absent = await checkChats({ home: missing });
  assert.match(brokenAt(absent).detail, /no config\.yaml/);
  assert.equal(states(absent).cleanup, "skip");
  assert.equal(existsSync(missing), false);

  for (const address of ["https://model.example.com/v1", "http://8.8.8.8/v1", "http://[2001:db8::1]/v1"]) {
    f.configure(address);
    const remote = brokenAt(await f.ask());
    assert.equal(remote.id, "config");
    assert.match(remote.detail, /not on a local server/, address);
  }

  f.configure(`http://127.0.0.1:${f.model.port}/v1`);
  f.write("secrets.env", "");
  assert.match(brokenAt(await f.ask()).detail, /no usable server or key/);
  f.write("config.yaml", `owner: [${SECRET}\n`);
  assert.match(brokenAt(await f.ask()).detail, /cannot be used/);
  assert.deepEqual(f.model.seen, []);
});

test("the command asks the model only with --check-model", LIMIT, async (t) => {
  const f = await fixture(t);
  /** Not synchronous: the stand-in for the model answers from this process. */
  const command = (...args: string[]) =>
    new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      const all = ["--no-warnings", join(PROJECT, "scripts/check-chats.ts"), ...args];
      execFile(process.execPath, all, { encoding: "utf8" }, (error, stdout, stderr) =>
        resolve({ code: error ? Number(error.code) : 0, stdout, stderr }),
      );
    });
  const before = snapshot(f.home);
  for (const args of [["--home", f.home], ["--check-model", "--home", ""], ["--unknown"]]) {
    const { code, stdout, stderr } = await command(...args);
    assert.equal(code, 2, args.join(" "));
    assert.equal(stdout, "");
    assert.match(stderr, /^Usage:/);
  }
  assert.equal((await command("--help")).code, 0);

  const offline = await command("--json");
  assert.equal(offline.code, 0, offline.stdout + offline.stderr);
  assert.equal(offline.stderr, "");
  const report = JSON.parse(offline.stdout) as ChatsReport;
  assert.equal(report.format, "zorro-chats-check");
  assert.equal(report.mode, "offline");
  assert.deepEqual(f.model.seen, []);

  // With the plugin's own tools or without any, a server that refuses cannot pass.
  f.model.mode = "refuse";
  const refused = await command("--check-model", "--home", f.home);
  assert.equal(refused.code, 1, refused.stderr);
  assert.match(refused.stdout, /^OK {4}config /m);
  assert.match(refused.stdout, /^FAIL {2}(?:tools|across) /m);
  assert.match(refused.stdout, /^OK {4}cleanup /m);
  for (const { stdout, stderr } of [offline, refused]) f.assertDiscreet(stdout + stderr);
  assert.deepEqual(readdirSync(f.temporary), []);
  assert.deepEqual(snapshot(f.home), before);
});
