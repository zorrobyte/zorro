import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import importer from "../plugins/importer/index.ts";
import { PROMPT } from "../plugins/importer/page.ts";
import { MAX_ITEMS, preview } from "../plugins/importer/parse.ts";
import { Hindsight } from "../plugins/memory/hindsight.ts";
import memory from "../plugins/memory/index.ts";
import { MAX_TEXT, statementKey } from "../plugins/memory/manage.ts";
import { hasSecret } from "../plugins/memory/screen.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";

type Fact = { id: string; text: string; type: string; document_id?: string };

/** Hindsight's HTTP API as far as an import uses it. A retained document replaces the one with the same id. */
async function fakeHindsight(t: TestContext) {
  const state = {
    up: true,
    records: true,
    /** Answers to hold back after the work is done, as when a connection breaks. */
    lose: 0,
    facts: [] as Fact[],
    retained: [] as { content: string; document_id: string }[],
    queries: [] as string[],
  };
  let next = 1;
  const bank = "/v1/default/banks/zorro";
  const server = createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    const body = text ? JSON.parse(text) : {};
    const reply = (value: unknown, status = 200) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(value));
    };
    switch (`${request.method} ${request.url}`) {
      case "GET /health":
        return reply({}, state.up ? 200 : 503);
      case `PUT ${bank}`:
      case `PATCH ${bank}/config`:
        return reply({});
      case `POST ${bank}/memories`:
        for (const { content, document_id } of body.items as { content: string; document_id: string }[]) {
          state.retained.push({ content, document_id });
          state.facts = state.facts.filter((fact) => fact.document_id !== document_id);
          if (state.records)
            state.facts.push({
              id: `new-${next++}`,
              text: content.replace(/^Owner: /, ""),
              type: "world",
              document_id,
            });
        }
        if (state.lose > 0) {
          state.lose--;
          return reply({}, 500);
        }
        return reply({ success: true });
      case `POST ${bank}/memories/recall`:
        state.queries.push(body.query);
        return reply({ results: state.facts });
      default:
        return reply({ error: "Unexpected request" }, 404);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return Object.assign(state, { port: (server.address() as AddressInfo).port });
}

type Answer = {
  error?: string;
  status?: string;
  facts?: { id: string; text: string; source?: string }[];
  items?: { text: string; status: string }[];
};

async function fixture(t: TestContext, plugins: Record<string, Plugin> = { importer, memory }) {
  t.mock.method(Hindsight.prototype, "run", () => {});
  const hindsight = await fakeHindsight(t);
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  const home = mkdtempSync(join(tmpdir(), "zorro-importer-"));
  const config: Config = {
    owner: "Owner",
    timezone: "UTC",
    port: 7800,
    model: `${model.provider}/${model.id}`,
    thinking: "off",
    providers: {},
    plugins: { memory: { port: hindsight.port } },
  };
  let app: Awaited<ReturnType<typeof openZorro>> | undefined;
  t.after(async () => {
    await app?.close();
    rmSync(home, { recursive: true, force: true });
  });
  const send = (path: string, body?: unknown) =>
    app!.fetch(
      new Request(
        `http://localhost${path}`,
        body === undefined
          ? {}
          : {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            },
      ),
    );
  return {
    hindsight,
    home,
    send,
    async open() {
      app = await openZorro({ config, home, models, persona: "test", plugins });
      return app;
    },
    async call(path: string, body?: unknown) {
      const response = await send(path, body);
      return { code: response.status, ...((await response.json()) as Answer) };
    },
    ready: () => until(async () => (await send("/knowledge/facts")).status === 200),
  };
}

async function until(done: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 300; i++) {
    if (await done()) return;
    await setTimeout(10);
  }
  assert.fail("Timed out");
}

const texts = (pasted: string) => preview(pasted, "Owner").items.map(({ text }) => text);

test("an answer in the format of the prompt is read as statements", () => {
  const result = preview(
    [
      "Sure, here is everything I know:",
      "```markdown",
      "## People",
      "- [2025-03-14] My sister **Ada** lives in Lyon.",
      "- My dog is called",
      "  Biscuit.",
      "",
      "## Preferences",
      "- [unknown] Keep answers short.",
      "```",
      "Let me know if you need more!",
    ].join("\n"),
    "Owner",
  );
  assert.deepEqual(result, {
    items: [
      { text: "My sister Ada lives in Lyon. (noted 2025-03-14)", category: "People", status: "new" },
      { text: "My dog is called Biscuit.", category: "People", status: "new" },
      { text: "Keep answers short.", category: "Preferences", status: "new" },
    ],
    skipped: 0,
    left: 0,
  });
});

test("other formats are read too, and what is not a statement is counted", () => {
  assert.deepEqual(texts("I live in Lyon.\nI like tea."), ["I live in Lyon.", "I like tea."]);
  assert.deepEqual(texts("1. I live in Lyon.\n2) I like tea."), ["I live in Lyon.", "I like tea."]);
  assert.deepEqual(texts("- Ada:\n  - lives in Lyon\n  - plays chess\n- I like tea."), [
    "Ada: lives in Lyon",
    "Ada: plays chess",
    "I like tea.",
  ]);
  assert.deepEqual(texts('{"people": ["Ada is my sister."], "city": "Lyon"}'), [
    "Ada is my sister.",
    "city: Lyon",
  ]);
  assert.deepEqual(texts('[{"text": "I like tea.", "category": "Food"}]'), ["I like tea."]);
  assert.deepEqual(texts("[2025-01-02] - I like tea."), ["I like tea. (noted 2025-01-02)"]);
  // Two answers after a "continue", the last one cut off.
  assert.deepEqual(texts("```\n- I like tea.\n```\nMore:\n```\n- I like jazz."), [
    "I like tea.",
    "I like jazz.",
  ]);

  const chatty = preview("Here you go, all of it.\n\n- I like tea.\n\nAnything else?", "Owner");
  assert.deepEqual([chatty.items.length, chatty.skipped], [1, 2]);
  const many = Array.from({ length: MAX_ITEMS + 5 }, (_, i) => `- I own book ${i}.`).join("\n");
  const long = preview(many, "Owner");
  assert.deepEqual([long.items.length, long.left], [MAX_ITEMS, 5]);
  assert.deepEqual(preview("...\n- !", "Owner").items, []);
});

test("the preview marks secrets, opt-outs, repeats and oversized statements", () => {
  const { items } = preview(
    [
      "- I like tea.",
      "- My password is hunter22",
      "- Do not remember my divorce.",
      "- The user likes tea",
      `- I like ${"very ".repeat(MAX_TEXT / 5)}long walks.`,
    ].join("\n"),
    "Owner",
  );
  assert.deepEqual(
    items.map(({ status }) => status),
    ["new", "secret", "private", "repeat", "long"],
  );
});

test("statements are the same across wordings, but not when a word matters", () => {
  const key = (text: string) => statementKey(text, "Ross Fisher");
  assert.equal(key("I live in Lyon."), key("Ross Fisher lives in Lyon"));
  assert.equal(key("My sister is Ada"), key("The user’s sister is Ada (noted 2025-03-14)"));
  assert.equal(key("I'm a pilot"), key("Ross is a pilot."));
  for (const [a, b] of [
    ["Ada lives in Lyon", "Ada lives in Paris"],
    ["I owe Ada money", "Ada owes me money"],
    ["I like tea", "I do not like tea"],
    ["I write C++", "I write C#"],
  ] as const)
    assert.notEqual(key(a), key(b), a);
  assert.equal(key("?!"), "");
});

test("the page offers the prompt and runs nothing inline", async (t) => {
  const f = await fixture(t);
  await f.open();
  const response = await f.send("/import-memory");
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type")!, /text\/html/);
  assert.match(response.headers.get("content-security-policy")!, /script-src 'self'/);
  const html = await response.text();
  assert.match(html, /name="viewport"/);
  assert.match(html, /<a href="\/">/);
  assert.doesNotMatch(html, /https?:\/\/|<script>|<style>/);
  assert.ok(html.includes("I am moving to another assistant."));
  for (const [, path] of html.matchAll(/(?:src|href)="(\/import-memory\/[^"]+)"/g))
    assert.equal((await f.send(path!)).status, 200, path);
  assert.equal(hasSecret(PROMPT), false);
});

test("previewing sends nothing to memory and keeps nothing", { timeout: 15_000 }, async (t) => {
  const f = await fixture(t);
  const app = await f.open();
  await f.ready();
  f.hindsight.queries.length = 0;
  const result = await f.call("/import-memory/preview", { text: "- I always order the oolong blend." });
  assert.equal(result.items?.[0]?.status, "new");
  assert.equal((await f.call("/import-memory/preview", { text: " " })).code, 400);
  assert.equal((await f.call("/import-memory/preview", { text: "- !" })).code, 422);
  assert.deepEqual(f.hindsight.queries, []);
  assert.deepEqual(f.hindsight.retained, []);

  assert.equal(
    (await f.call("/knowledge/import", { text: "I always order the oolong blend.", confirm: true })).status,
    "stored",
  );
  await app.close();
  const kept = readdirSync(f.home, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => readFileSync(join(entry.parentPath, entry.name), "latin1"))
    .join("\n");
  assert.ok(!kept.includes("oolong"));
});

test("an import needs a confirmation, is screened again and skips what is known", {
  timeout: 15_000,
}, async (t) => {
  const f = await fixture(t);
  await f.open();
  await f.ready();
  const text = "My sister Ada lives in Lyon.";
  assert.equal((await f.call("/knowledge/check", { text })).status, "new");
  assert.equal((await f.call("/knowledge/import", { text })).code, 409);
  assert.equal((await f.call("/knowledge/import", { text, confirm: "yes" })).code, 409);
  for (const [bad, code] of [
    ["My password is hunter22", 422],
    ["Do not remember my divorce.", 422],
    ["a".repeat(MAX_TEXT + 1), 413],
    ["", 400],
  ] as const) {
    assert.equal((await f.call("/knowledge/check", { text: bad })).code, code);
    assert.equal((await f.call("/knowledge/import", { text: bad, confirm: true })).code, code);
  }
  assert.equal(f.hindsight.retained.length, 0);
  assert.ok(!f.hindsight.queries.some((query) => query.includes("hunter22")));

  const stored = await f.call("/knowledge/import", { text, confirm: true });
  assert.equal(stored.status, "stored");
  assert.equal(stored.facts?.[0]?.source, "import");
  assert.match(f.hindsight.retained[0]!.document_id, /^import-[0-9a-f]{32}$/);
  assert.equal(f.hindsight.retained[0]!.content, `Owner: ${text}`);

  const again = "Owner's sister Ada lives in Lyon";
  assert.equal((await f.call("/knowledge/check", { text: again })).status, "known");
  assert.equal((await f.call("/knowledge/import", { text: again, confirm: true })).status, "known");
  assert.equal(f.hindsight.retained.length, 1);

  // One word apart can be a correction, so the owner decides.
  const moved = "My younger sister Ada lives in Lyon.";
  const similar = await f.call("/knowledge/check", { text: moved });
  assert.deepEqual([similar.status, similar.facts?.[0]?.text], ["similar", text]);
  assert.equal((await f.call("/knowledge/import", { text: moved, confirm: true })).status, "stored");

  f.hindsight.records = false;
  const nothing = await f.call("/knowledge/import", { text: "Hello there.", confirm: true });
  assert.deepEqual([nothing.status, nothing.facts], ["unrecorded", []]);
});

test("importing again after a lost answer does not make a second copy", { timeout: 15_000 }, async (t) => {
  const f = await fixture(t);
  await f.open();
  await f.ready();
  const request = { text: "I prefer trains.", confirm: true };
  f.hindsight.lose = 1;
  assert.equal((await f.call("/knowledge/import", request)).code, 502);
  assert.equal((await f.call("/knowledge/import", request)).status, "known");
  assert.equal(f.hindsight.facts.length, 1);
  // Even when Hindsight worded the fact in its own way.
  f.hindsight.facts[0]!.text = "Rail travel is what they like best.";
  assert.equal((await f.call("/knowledge/import", request)).status, "known");
  assert.equal(f.hindsight.retained.length, 1);
});

test("offline memory refuses imports, and the preview still works", async (t) => {
  const f = await fixture(t);
  f.hindsight.up = false;
  await f.open();
  assert.equal((await f.call("/import-memory/preview", { text: "- I like tea." })).code, 200);
  assert.equal((await f.call("/knowledge/check", { text: "I like tea." })).code, 503);
  assert.equal((await f.call("/knowledge/import", { text: "I like tea.", confirm: true })).code, 503);
  assert.deepEqual(f.hindsight.retained, []);
});

/** As much of an element as the page's script uses. */
class Node {
  id = "";
  value = "";
  textContent = "";
  className = "";
  returnValue = "";
  hidden = false;
  disabled = false;
  checked = false;
  open = false;
  children: Node[] = [];
  onclick?: () => unknown;
  onchange?: () => unknown;
  oninput?: () => unknown;
  onblur?: () => unknown;
  onclose?: () => unknown;
  onsubmit?: (event: { preventDefault(): void }) => unknown;
  append(...kids: Node[]) {
    this.children.push(...kids);
  }
  replaceChildren(...kids: Node[]) {
    this.children = kids;
  }
  setAttribute() {}
  focus() {}
  select() {}
  showModal() {
    this.open = true;
  }
  close(value: string) {
    this.open = false;
    this.returnValue = value;
    this.onclose?.();
  }
}

const SCRIPT = readFileSync(join(import.meta.dirname, "../plugins/importer/app.js"), "utf8");

/** The page's script against the real routes. */
function openPage(send: (path: string, body?: unknown) => Promise<Response> | Response) {
  const nodes = new Map<string, Node>();
  const $ = (id: string) => {
    let node = nodes.get(id);
    if (!node) {
      node = new Node();
      nodes.set(id, node);
    }
    return node;
  };
  const copied: string[] = [];
  $("prompt").value = PROMPT;
  runInNewContext(SCRIPT, {
    document: { getElementById: $, createElement: () => new Node() },
    navigator: { clipboard: { writeText: async (text: string) => copied.push(text) } },
    fetch: async (path: string, init: { body: string }) => send(path, JSON.parse(init.body)),
  });
  const rows = () =>
    $("items").children.map((row) => ({
      box: row.children[0]!.children[0]!,
      field: row.children[1]!,
      about: row.children.at(-1)!,
    }));
  return {
    $,
    copied,
    rows,
    ticked: () =>
      rows()
        .filter(({ box }) => box.checked)
        .map(({ field }) => field.value),
    async paste(text: string) {
      $("pasted").value = text;
      await $("pasteForm").onsubmit!({ preventDefault() {} });
    },
    /** Presses Import and answers the question. */
    async import(yes: boolean) {
      const done = $("import").onclick!();
      assert.equal($("ask").open, true);
      if (yes) $("askForm").onsubmit!({ preventDefault() {} });
      else $("no").onclick!();
      await done;
    },
  };
}

test("the page imports only what is ticked, in its edited wording, after a yes", {
  timeout: 15_000,
}, async (t) => {
  const f = await fixture(t);
  await f.open();
  await f.ready();
  f.hindsight.facts.push({ id: "old", text: "Owner likes tea.", type: "world" });
  const page = openPage(f.send);
  await page.$("copy").onclick!();
  assert.deepEqual(page.copied, [PROMPT]);

  await page.paste("- I like tea.\n- I prefer trains.\n- I play golf.\n- My password is hunter22");
  assert.equal(page.$("review").hidden, false);
  assert.deepEqual(page.ticked(), ["I prefer trains.", "I play golf."]);
  assert.equal(page.$("import").textContent, "Import 2 facts");
  const [tea, trains, golf, secret] = page.rows();
  assert.match(tea!.about.textContent, /already knows/);
  assert.equal(secret!.box.disabled, true);

  golf!.box.checked = false;
  golf!.box.onchange!();
  trains!.field.value = "I prefer night trains.";
  trains!.field.oninput!();
  assert.deepEqual(page.ticked(), []);
  await trains!.field.onblur!();
  assert.deepEqual(page.ticked(), ["I prefer night trains."]);

  await page.import(false);
  assert.deepEqual(f.hindsight.retained, []);
  await page.import(true);
  assert.deepEqual(
    f.hindsight.retained.map(({ content }) => content),
    ["Owner: I prefer night trains."],
  );
  assert.match(page.$("note").textContent, /1 fact imported/);
  assert.equal(page.$("import").disabled, true);
});

test("the page keeps the list while memory is offline, and goes on after a failure", {
  timeout: 15_000,
}, async (t) => {
  const f = await fixture(t);
  await f.open();
  await f.ready();
  let away = true;
  const page = openPage((path, body) => {
    if (away && path.startsWith("/knowledge"))
      return Response.json({ error: "Memory is away." }, { status: 503 });
    return f.send(path, body);
  });
  await page.paste("- I like tea.\n- I prefer trains.");
  assert.equal(page.$("offline").hidden, false);
  assert.match(page.$("offlineText").textContent, /Memory is away/);
  assert.equal(page.$("import").disabled, true);
  assert.equal(page.rows().length, 2);

  away = false;
  await page.$("retry").onclick!();
  assert.equal(page.$("offline").hidden, true);
  assert.equal(page.ticked().length, 2);

  away = true;
  await page.import(true);
  assert.equal(page.$("note").className, "bad");
  assert.deepEqual(f.hindsight.retained, []);
  assert.equal(page.ticked().length, 2);

  away = false;
  await page.import(true);
  assert.equal(f.hindsight.retained.length, 2);
});

test("without the memory plugin the page says that nothing can be imported", async (t) => {
  const f = await fixture(t, { importer });
  await f.open();
  const page = openPage(f.send);
  await page.paste("- I like tea.");
  assert.match(page.$("offlineText").textContent, /switched off/);
  assert.equal(page.$("import").disabled, true);
});
