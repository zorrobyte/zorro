/** Help & support without a browser: what may be collected, what is taken out of it, and how a report is made. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import type { Diagnostics } from "../plugins/help/diagnostics.ts";
import { createHelp, type HelpOptions } from "../plugins/help/index.ts";
import { LEFT_OUT, redactor } from "../plugins/help/redact.ts";
import { createStatus } from "../plugins/status/index.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import { buildModels } from "../src/models.ts";
import type { Plugin } from "../src/plugin.ts";

// The page's own module. The address is computed, because plain JavaScript has no types to check against.
const { buildReport, MAX_ATTACHMENT, readAttachment, toJson, toMarkdown } = await import(
  new URL("../plugins/help/report.js", import.meta.url).href
);

const PRIVATE = "the rash on my left arm";
const SERVER = "models.rowan-home.example";
const KEY = "ZORRO_HELP_TEST_KEY";

const MEMORY = { ready: true, enabled: true, claims: 3, mode: "native", lastError: PRIVATE };
const memory =
  (answer: () => Response | Promise<Response> = () => Response.json(MEMORY)): Plugin =>
  (zorro) => {
    zorro.services.recall = () => assert.fail("Help must not look into the memory");
    return { routes: { "GET /memory/status": answer } };
  };
const status =
  (answer: () => Response | Promise<Response>): Plugin =>
  () => ({ routes: { "GET /status/data": answer } });
const realStatus = createStatus({ space: async () => ({ bavail: 50, blocks: 100, bsize: 1024 ** 3 }) });

async function fixture(
  t: TestContext,
  plugins: Record<string, Plugin> = { status: realStatus, memory: memory() },
  options: HelpOptions = {},
  settings: Config["plugins"] = {},
) {
  const logs: string[] = [];
  t.mock.method(console, "log", (line: unknown) => {
    logs.push(String(line));
  });
  const outside: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    outside.push(input instanceof Request ? input.url : String(input));
    throw new Error("Tests are offline");
  });
  const previous = process.env[KEY];
  delete process.env[KEY];
  t.after(() => {
    if (previous !== undefined) process.env[KEY] = previous;
  });

  const config: Config = {
    owner: "Rowan Vale",
    timezone: "UTC",
    port: 7800,
    model: "local//srv/rowan/brain",
    thinking: "off",
    providers: {
      local: {
        baseUrl: `https://${SERVER}/v1`,
        key: KEY,
        models: [{ id: "/srv/rowan/brain", context: 65_536 }],
      },
    },
    plugins: settings,
  };
  const home = mkdtempSync(join(tmpdir(), "zorro-help-"));
  const app = await openZorro({
    config,
    home,
    models: buildModels(config),
    persona: "test",
    plugins: { ...plugins, help: createHelp(options) },
  });
  t.after(async () => {
    await app.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const get = (path: string) => app.fetch(new Request(`http://localhost${path}`));
  const data = async () => {
    const response = await get("/help/data");
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const text = await response.text();
    return { text, ...(JSON.parse(text) as Diagnostics) };
  };
  return { app, data, get, home, logs, outside };
}

const valueIn = ({ fields }: Diagnostics, id: string) => fields.find((field) => field.id === id)?.value;

test("secrets, addresses, paths and identifiers are taken out of a line", () => {
  const redact = redactor(["Rowan Vale"]);
  const cases: [string, string][] = [
    ["Authorization: Bearer abc.def", "[secret]"],
    ["It sent Bearer abc.def twice", "It sent [secret] twice"],
    ['{"api_key": "one two"}', '{"[secret]'],
    ["See https://user:pw@10.0.0.5:8000/v1 now", "See [address] now"],
    ["Reach 10.0.0.5:8000 or localhost:7800", "Reach [address] or [address]"],
    ["Reach fe80::1c2:3ff", "Reach [address]"],
    ["Reach nas.home.arpa:8080 first", "Reach [address] first"],
    ["Ask me@example.com", "Ask [email]"],
    ["Open /Users/rowan/My Files/a.txt", "Open [path]"],
    ["Open ~/.zorro/x", "Open [path]"],
    ["Open C:\\Users\\x\\a b.txt", "Open [path]"],
    ["Model local//srv/models/brain", "Model local/[path]"],
    ["Set ZORRO_MODEL_KEY in secrets.env", "Set [name] in secrets.env"],
    ["Job 3f2b8c1e-1d2a-4b3c-9d4e-5f6a7b8c9d0e failed", "Job [id] failed"],
    ["User user_a1b2c3d4e5 failed", "User [id] failed"],
    ["Chat 123456789 failed", "Chat [id] failed"],
    ["Hello Rowan, or ROWAN VALE", "Hello [name], or [name]"],
    ["The password is hunter2", LEFT_OUT],
  ];
  for (const [line, expected] of cases) assert.equal(redact(line), expected, line);

  // Zorro's own sentences stay readable.
  for (const line of [
    "Less than 1 GB is free.",
    "It refused the key (HTTP 401).",
    "The baseUrl in config.yaml must not contain a name or password.",
    "Set up, but not checked in the last ten minutes.",
  ])
    assert.equal(redact(line), line);
  assert.equal(redact("word ".repeat(1_000)).length, 300);
  assert.equal(redactor(["", " "])("Nothing to hide"), "Nothing to hide");
});

test("the diagnostics tell the real state and nothing private", async (t) => {
  const f = await fixture(t);
  const found = await f.data();
  assert.deepEqual(
    found.fields.map(({ id }) => id),
    [
      "time",
      "version",
      "system",
      "node",
      "mode",
      "uptime",
      "overall",
      "model",
      "memory",
      "storage",
      "disk",
      "apps",
      "on",
    ],
    "no plugin is off here",
  );
  assert.equal(found.note, undefined);
  assert.equal(valueIn(found, "node"), process.version);
  assert.equal(valueIn(found, "overall"), "Does not work");
  assert.equal(
    valueIn(found, "model"),
    "Not set up. There is no key for it. Set [name] in secrets.env and restart Zorro.",
  );
  assert.equal(
    valueIn(found, "memory"),
    "Needs attention. Memory is ready, but reports an error. See the log of the backend.",
  );
  assert.equal(valueIn(found, "storage"), "Works. It can be read.");
  assert.ok(valueIn(found, "on")?.split(", ").includes("help"));

  for (const hidden of [PRIVATE, SERVER, KEY, f.home, "/srv", "brain", "Rowan", "claims"])
    assert.equal(found.text.toLowerCase().includes(hidden.toLowerCase()), false, hidden);
  assert.equal(f.logs.join("\n").includes(PRIVATE), false);
  assert.deepEqual(f.outside, [], "the model server is not asked");
});

test("only known fields are taken from the status, and their words are filtered", async (t) => {
  const answer = {
    state: PRIVATE,
    chats: [PRIVATE],
    process: { uptimeSeconds: 3_900, node: PRIVATE, mode: PRIVATE, home: PRIVATE },
    components: [
      null,
      { id: "model", name: PRIVATE, state: "unhealthy", detail: "Failed at https://10.1.2.3/v1" },
      { id: "memory", state: PRIVATE, detail: PRIVATE },
      { id: "storage", state: "healthy", detail: { text: PRIVATE } },
      { id: "constructor", state: "healthy", detail: PRIVATE },
      { id: "disk", state: "constructor", detail: PRIVATE },
    ],
    capabilities: [
      { name: "chat", enabled: true, more: PRIVATE },
      { name: "/srv/x", enabled: false },
      { name: 7, enabled: true },
    ],
  };
  const f = await fixture(t, { status: status(() => Response.json(answer)), memory: memory() });
  const found = await f.data();
  assert.equal(found.text.includes(PRIVATE), false);
  assert.equal(valueIn(found, "uptime"), "1 h 5 min");
  assert.equal(valueIn(found, "model"), "Does not work. Failed at [address]");
  assert.equal(valueIn(found, "storage"), "Works.");
  assert.equal(valueIn(found, "on"), "chat");
  assert.equal(valueIn(found, "off"), "[path]");
  // Its state was not a known one, so memory was asked itself.
  assert.match(valueIn(found, "memory") ?? "", /^Needs attention\./);
  for (const id of ["node", "mode", "overall", "disk"]) assert.equal(valueIn(found, id), undefined, id);
});

test("without the status plugin memory is still asked, and the page says what is missing", async (t) => {
  await t.test("memory on", async (t) => {
    const found = await (await fixture(t, { memory: memory() })).data();
    assert.deepEqual(
      found.fields.map(({ id }) => id),
      ["time", "version", "system", "memory"],
    );
    assert.match(found.note ?? "", /status plugin/);
    assert.equal(found.text.includes(PRIVATE), false);
  });
  await t.test("memory off", async (t) => {
    const found = await (await fixture(t, {}, {}, { memory: false })).data();
    assert.equal(valueIn(found, "memory"), "Off. The memory plugin is off.");
  });
});

test("a status that hangs or fails does not take the report down", { timeout: 20_000 }, async (t) => {
  const answers: [string, () => Response | Promise<Response>][] = [
    ["hangs", () => new Promise<Response>(() => {})],
    ["throws", () => Promise.reject(new Error(PRIVATE))],
    ["fails", () => Response.json({ error: PRIVATE }, { status: 500 })],
    ["a web page", () => new Response(PRIVATE)],
  ];
  for (const [name, answer] of answers)
    await t.test(name, async (t) => {
      const f = await fixture(t, { status: status(answer), memory: memory() }, { timeout: 200 });
      const found = await f.data();
      assert.match(found.note ?? "", /did not answer/);
      assert.ok(valueIn(found, "version"));
      assert.equal(found.text.includes(PRIVATE), false);
      assert.equal(f.logs.join("\n").includes(PRIVATE), false);
    });
});

test("the page is self-contained and the plugin accepts nothing", async (t) => {
  const f = await fixture(t);
  const response = await f.get("/help");
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^text\/html/);
  const policy = response.headers.get("content-security-policy") ?? "";
  for (const rule of ["default-src 'none'", "script-src 'self'", "connect-src 'self'", "form-action 'none'"])
    assert.ok(policy.includes(rule), rule);

  const html = await response.text();
  assert.match(html, /<a href="\/">/);
  assert.match(html, /name="viewport"/);
  assert.doesNotMatch(html, /<script>|<style>|\son\w+=/);
  for (const [, path] of html.matchAll(/(?:src|href)="(\/help\/[^"]+)"/g))
    assert.equal((await f.get(path!)).status, 200, path);
  const script = await (await f.get("/help/app.js")).text();
  const style = await (await f.get("/help/style.css")).text();
  for (const text of [html, script, style, await (await f.get("/help/report.js")).text()])
    assert.doesNotMatch(text, /https?:\/\/|mailto:|sendBeacon|WebSocket|getDisplayMedia/);
  // Everything the script reaches for is there.
  for (const [, id] of script.matchAll(/\$\("(\w+)"\)/g)) assert.ok(html.includes(`id="${id}"`), id);
  const topics = [
    "Which part does what",
    "Setting things up",
    "When something does not work",
    "Memory",
    "Approvals",
    "Chats and sign-ins",
  ];
  for (const topic of topics) assert.ok(html.includes(`<summary>${topic}</summary>`), topic);

  for (const path of ["/help", "/help/data"]) {
    const sent = await f.app.fetch(new Request(`http://localhost${path}`, { method: "POST", body: "x" }));
    assert.equal(sent.status, 404, path);
  }
});

test("every page the guide links to is one that Zorro has", async () => {
  const { PAGE } = await import("../plugins/help/page.ts");
  const root = join(import.meta.dirname, "..");
  const readme = readFileSync(join(root, "README.md"), "utf8");
  const paths = new Set(Array.from(PAGE.matchAll(/href="([^"]+)" data-page/g), ([, path]) => path!));
  assert.ok(paths.size > 5);
  for (const path of paths) assert.ok(readme.includes(`\`${path}\``), path);
});

test("a report holds what was chosen and nothing else", () => {
  assert.deepEqual(buildReport({ kind: "idea", description: "  \n" }), {
    format: "zorro-report",
    version: 1,
    kind: "idea",
  });
  assert.equal(buildReport({ kind: "constructor" }).kind, "problem");

  const report = buildReport({
    kind: "problem",
    description: "It stops.\n",
    fields: [{ id: "node", label: "Node version", value: "v24.0.0", extra: PRIVATE }],
  });
  assert.deepEqual(JSON.parse(toJson(report)), report);
  assert.equal(toJson(report).includes(PRIVATE), false);
  assert.equal(
    toMarkdown(report),
    "# Zorro report\n\nKind: Problem\n\n## Description\n\nIt stops.\n\n## Diagnostics\n\n- Node version: v24.0.0\n",
  );
});

test("an attachment goes in whole, as text or as base64", async () => {
  const text = "\uFEFFone\r\n```\nnot the end\n````\n";
  const note = await readAttachment(new File([text], "a\nb.txt", { type: "text/plain" }));
  assert.deepEqual(note, {
    name: "a b.txt",
    type: "text/plain",
    size: Buffer.byteLength(text),
    encoding: "text",
    content: text,
  });
  const markdown = toMarkdown(buildReport({ kind: "problem", attachment: note }));
  assert.ok(markdown.endsWith(`\n\n\`\`\`\`\`\n${text}\`\`\`\`\`\n`), markdown);

  for (const bytes of [
    [0xff, 0xd8, 0xff, 0x00],
    [0x61, 0x00, 0x62],
  ]) {
    const image = await readAttachment(new File([new Uint8Array(bytes)], "x"));
    assert.deepEqual([image.type, image.encoding], ["unknown", "base64"]);
    const { attachment } = JSON.parse(toJson(buildReport({ kind: "problem", attachment: image })));
    assert.deepEqual([...Buffer.from(attachment.content, "base64")], bytes);
  }

  const full = await readAttachment(new File([new Uint8Array(MAX_ATTACHMENT)], "full"));
  assert.equal(full.size, MAX_ATTACHMENT);
  await assert.rejects(readAttachment(new File([new Uint8Array(MAX_ATTACHMENT + 1)], "big")), RangeError);
});
