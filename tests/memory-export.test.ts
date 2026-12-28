/** What the owner's download of their memory holds, and what it must never hold. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { gateway } from "../app/gateway.ts";
import chat from "../plugins/chat/index.ts";
import { Archive } from "../plugins/memory/archive.ts";
import type { Claim } from "../plugins/memory/claims.ts";
import { exportRoutes, type MemoryExport } from "../plugins/memory/export.ts";
import memoryPlugin from "../plugins/memory/index.ts";
import { createNative, type NativeMemory } from "../plugins/memory/native.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin, Zorro } from "../src/plugin.ts";
import { serve } from "../src/server.ts";

const DAY = "2025-12-01";
const SOURCE = `memory/${DAY}.md`;
const AT = Date.parse(`${DAY}T10:00:00Z`);
const MARKER = "PRIVATE-MARKER";

const claim = (text: string, more: Partial<Claim> = {}): Claim => ({
  text,
  kind: "fact",
  salience: "normal",
  confidence: 0.9,
  quote: text,
  evidence: ["1"],
  ...more,
});

function temporary(t: TestContext) {
  const path = mkdtempSync(join(tmpdir(), "zorro-memory-export-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

/** Writes facts of the first day while nothing else uses the home. */
async function seed(home: string, claims: Claim[]) {
  const archive = new Archive(home, "UTC");
  await archive.open();
  try {
    await archive.append("import-1", claims, AT);
  } finally {
    await archive.close();
  }
}

/** Memory over real files, without a model or the rest of Zorro. */
async function open(t: TestContext, home = temporary(t)) {
  const lines: string[] = [];
  const log = (message: string) => void lines.push(message);
  const zorro = { config: { owner: "Owner", timezone: "UTC" }, home } as unknown as Zorro;
  const memory = createNative(zorro, {
    ask: async () => assert.fail("An export does not ask the model"),
    log,
    signal: new AbortController().signal,
  });
  t.after(() => memory.close());
  const download = async (options: { memory?: NativeMemory; maxBytes?: number } = {}) => {
    const routes = exportRoutes({ memory, home, owner: "Owner", log, ...options });
    return routes["GET /knowledge/export"]!(new Request("http://localhost/knowledge/export"));
  };
  const files = async () => {
    const response = await download();
    assert.equal(response.status, 200);
    return ((await response.json()) as MemoryExport).files;
  };
  return { home, memory, lines, download, files };
}

const idOf = async (memory: NativeMemory, text: string) => {
  const fact = (await memory.active()).find((item) => item.text === text);
  assert.ok(fact, `No active fact says: ${text}`);
  return fact.id;
};

test("the signed-in owner downloads every fact, and nobody else gets any", { timeout: 20_000 }, async (t) => {
  // Registered before the homes are made, so that everything is closed by the time they are removed.
  const closing: (() => unknown)[] = [];
  t.after(async () => {
    for (const close of closing.reverse()) await close();
  });
  const home = temporary(t);
  const facts = Array.from({ length: 150 }, (_, i) => `The owner keeps stamp number ${i + 1} in the album.`);
  const claims = facts.map((text) => claim(text));
  await seed(home, claims);
  const models = createModels();
  const faux = fauxProvider();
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
  const start = async (folder: string, plugins: Record<string, Plugin>) => {
    const app = await openZorro({ config, home: folder, models, persona: "test", plugins });
    closing.push(() => app.close());
    return app;
  };
  const app = await start(home, { chat, memory: memoryPlugin });
  const backend = await serve(0, app.fetch);
  closing.push(() => {
    backend.close();
    backend.closeAllConnections();
  });
  const address = backend.address();
  assert.ok(address && typeof address === "object");

  const origin = "https://zorro.example";
  const key = "k".repeat(40);
  const front = gateway(address.port, origin, key);
  const call = (path: string, init?: RequestInit) => front(new Request(origin + path, init));
  const stranger = await call("/knowledge/export");
  assert.equal(stranger.status, 401);
  assert.doesNotMatch(await stranger.text(), /stamp/);

  const login = await call("/session", { method: "POST", headers: { origin }, body: `key=${key}` });
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  const response = await call("/knowledge/export", { headers: { cookie } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/json; charset=utf-8");
  assert.equal(response.headers.get("content-disposition"), 'attachment; filename="zorro-memory.json"');
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(await response.json(), {
    version: 1,
    files: [{ path: SOURCE, text: `# ${DAY}\n\n${facts.map((text) => `- ${text}\n`).join("")}` }],
  });

  const without = await start(temporary(t), { chat });
  const missing = await without.fetch(new Request("http://localhost/knowledge/export"));
  assert.equal(missing.status, 404);
});

test("corrections and forgetting are applied, and the owner's own text stays as written", async (t) => {
  const home = temporary(t);
  mkdirSync(join(home, "memory"));
  const own = `# ${DAY}\n\nSome lines  of mine.\n\n* I own a red bicycle.\n`;
  writeFileSync(join(home, SOURCE), own);
  const expired = "The passport office is in Ghent.";
  await seed(home, [
    claim("The owner plays golf."),
    claim("My sister Ada lives in Lyon."),
    claim(expired, { validUntil: "2020-01-01" }),
    claim("I write <!-- like this --> about café 🦊."),
  ]);
  writeFileSync(join(home, "USER.md"), `# Owner\n\n- I am learning Welsh.\n- ${expired}\n`);
  writeFileSync(join(home, "MEMORY.md"), "- The owner plays golf.\n");
  const { memory, files } = await open(t, home);
  assert.equal(await memory.open(), true);

  const prior = (await memory.active()).find(({ text }) => text.includes("Lyon"));
  await memory.tell("owner-request-1", "My sister Ada lives in Porto.", prior);
  await memory.forget([await idOf(memory, "The owner plays golf.")]);
  // The disk still has what the export leaves out.
  assert.match(readFileSync(join(home, SOURCE), "utf8"), /Lyon[\s\S]*Ghent/);

  const { path } = (await memory.active()).find(({ text }) => text.includes("Porto"))!;
  assert.deepEqual(await files(), [
    // MEMORY.md said nothing else, so it is not there.
    { path: "USER.md", text: "# Owner\n\n- I am learning Welsh.\n" },
    { path: SOURCE, text: `${own}- I write \\<!-- like this --> about café 🦊.\n` },
    { path, text: `# ${path.slice("memory/".length, -".md".length)}\n\n- My sister Ada lives in Porto.\n` },
  ]);
});

test("nothing but the memory files is exported, and missing ones are no error", async (t) => {
  const { home, memory, files } = await open(t);
  assert.equal(await memory.open(), true);
  assert.deepEqual(await files(), []);

  for (const name of [".env", "config.yaml", "NOTES.md", "USER.md.bak"])
    writeFileSync(join(home, name), `${MARKER}\n`);
  for (const name of ["embeddings.json", "notes.md", "2025-13-45.md", `${DAY}.md.bak`, `.${DAY}.md`])
    writeFileSync(join(home, "memory", name), `- ${MARKER}\n`);
  writeFileSync(join(home, "memory", "2025-12-02.md"), "# 2025-12-02\n\n");
  writeFileSync(join(home, SOURCE), "- I drink green tea.\n");
  assert.deepEqual(await files(), [{ path: SOURCE, text: "- I drink green tea.\n" }]);
});

test("a link or a damaged file fails the export instead of leaking or leaving something out", async (t) => {
  const { home, memory, lines, download } = await open(t);
  assert.equal((await download()).status, 503);
  assert.equal(await memory.open(), true);
  const secret = join(temporary(t), "secret.md");
  writeFileSync(secret, `- ${MARKER}\n`);
  const fails = async (path: string) => {
    const response = await download();
    assert.equal(response.status, 502, path);
    assert.equal(response.headers.get("content-disposition"), null);
    assert.doesNotMatch(await response.text(), new RegExp(MARKER));
    rmSync(join(home, path));
    assert.equal((await download()).status, 200, path);
  };
  for (const path of [SOURCE, "USER.md", "MEMORY.md"]) {
    symlinkSync(secret, join(home, path));
    await fails(path);
  }
  writeFileSync(join(home, SOURCE), Buffer.from([0x2d, 0x20, 0xff, 0x0a]));
  await fails(SOURCE);
  writeFileSync(join(home, SOURCE), `- ${MARKER} <!-- zorro:memory {"op":"claim"} -->\n`);
  await fails(SOURCE);
  assert.doesNotMatch(lines.join("\n"), new RegExp(MARKER));
});

test("a fact forgotten while the files are read is not in the export", async (t) => {
  const home = temporary(t);
  await seed(home, [claim("The owner plays golf."), claim("I drink green tea.")]);
  const { memory, download } = await open(t, home);
  assert.equal(await memory.open(), true);
  const golf = await idOf(memory, "The owner plays golf.");
  let looks = 0;
  const changing: NativeMemory = {
    ...memory,
    all: async () => {
      // By the second look the files have been read, with the fact still in them.
      if (++looks === 2) await memory.forget([golf]);
      return memory.all();
    },
  };
  const response = await download({ memory: changing });
  assert.equal(response.status, 200);
  const { files } = (await response.json()) as MemoryExport;
  assert.deepEqual(files, [{ path: SOURCE, text: `# ${DAY}\n\n- I drink green tea.\n` }]);
  assert.equal(looks, 4);

  let told = 0;
  const restless: NativeMemory = {
    ...memory,
    all: async () => {
      await memory.tell(`owner-restless-${++told}`, `I own boat number ${told}.`);
      return memory.all();
    },
  };
  assert.equal((await download({ memory: restless })).status, 502);
});

test("too much memory is refused as a whole", async (t) => {
  const home = temporary(t);
  await seed(home, [claim("I drink green tea.")]);
  const { memory, download } = await open(t, home);
  assert.equal(await memory.open(), true);
  const size = readFileSync(join(home, SOURCE)).byteLength;
  assert.equal((await download({ maxBytes: size })).status, 200);
  const refused = await download({ maxBytes: size - 1 });
  assert.equal(refused.status, 413);
  assert.deepEqual(Object.keys((await refused.json()) as object), ["error"]);
});
