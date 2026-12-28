import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import importer, { importerWith } from "../plugins/importer/index.ts";
import { PROMPT } from "../plugins/importer/page.ts";
import { MAX_ITEMS, preview } from "../plugins/importer/parse.ts";
import { Archive } from "../plugins/memory/archive.ts";
import type { Ask } from "../plugins/memory/claims.ts";
import memory from "../plugins/memory/index.ts";
import { MAX_TEXT, statementKey } from "../plugins/memory/manage.ts";
import { hasSecret } from "../plugins/memory/screen.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";

type Answer = {
  error?: string;
  status?: string;
  facts?: { id: string; text: string; source?: string }[];
  items?: { text: string; status: string }[];
};

function fixture(t: TestContext, plugins: Record<string, Plugin> = { importer, memory }) {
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
    plugins: {},
  };
  let app: Awaited<ReturnType<typeof openZorro>> | undefined;
  t.after(async () => {
    await app?.close();
    rmSync(home, { recursive: true, force: true });
  });
  const send = (path: string, init?: RequestInit) => app!.fetch(new Request(`http://localhost${path}`, init));
  const call = async (path: string, body?: unknown) => {
    const response = await send(
      path,
      body === undefined
        ? undefined
        : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
    );
    return { code: response.status, ...((await response.json()) as Answer) };
  };
  const read = (wanted: (name: string) => boolean) =>
    readdirSync(home, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && wanted(entry.name))
      .map((entry) => readFileSync(join(entry.parentPath, entry.name), "latin1"))
      .join("\n");
  return {
    model: config.model,
    send,
    call,
    read,
    async open() {
      app = await openZorro({ config, home, models, persona: "test", plugins });
      return app;
    },
    async ready() {
      for (let i = 0; i < 300; i++) {
        if ((await send("/knowledge/facts")).status === 200) return;
        await setTimeout(10);
      }
      assert.fail("Timed out");
    },
    known: async () => (await call("/knowledge/facts")).facts!.map(({ text }) => text).sort(),
  };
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
  const f = fixture(t);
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
  // Everything the script reaches for is there.
  for (const [, id] of SCRIPT.matchAll(/\$\("(\w+)"\)/g)) assert.ok(html.includes(`id="${id}"`), id);
  assert.equal(hasSecret(PROMPT), false);
});

test("a preview keeps nothing, and an import goes to the Markdown files only", {
  timeout: 15_000,
}, async (t) => {
  const f = fixture(t);
  const app = await f.open();
  await f.ready();
  const text = "I always order the oolong blend.";
  const result = await f.call("/import-memory/preview", { text: `- ${text}` });
  assert.equal(result.items?.[0]?.status, "new");
  assert.equal((await f.call("/import-memory/preview", { text: " " })).code, 400);
  assert.equal((await f.call("/import-memory/preview", { text: "- !" })).code, 422);
  assert.ok(!f.read(() => true).includes("oolong"));

  assert.equal((await f.call("/knowledge/import", { text, confirm: true })).status, "stored");
  await app.close();
  assert.ok(f.read((name) => name.endsWith(".md")).includes("oolong"));
  assert.ok(!f.read((name) => !name.endsWith(".md")).includes("oolong"));
});

test("an import needs a confirmation, is screened again and skips what is known", {
  timeout: 15_000,
}, async (t) => {
  const f = fixture(t);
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
  assert.deepEqual(await f.known(), []);

  const stored = await f.call("/knowledge/import", { text, confirm: true });
  assert.equal(stored.status, "stored");
  assert.deepEqual([stored.facts?.[0]?.text, stored.facts?.[0]?.source], [text, "import"]);

  const again = "Owner's sister Ada lives in Lyon";
  assert.equal((await f.call("/knowledge/check", { text: again })).status, "known");
  assert.equal((await f.call("/knowledge/import", { text: again, confirm: true })).status, "known");
  assert.deepEqual(await f.known(), [text]);

  // One word apart can be a correction, so the owner decides.
  const moved = "My younger sister Ada lives in Lyon.";
  const similar = await f.call("/knowledge/check", { text: moved });
  assert.deepEqual([similar.status, similar.facts?.[0]?.text], ["similar", text]);
  assert.equal((await f.call("/knowledge/import", { text: moved, confirm: true })).status, "stored");
  assert.deepEqual(await f.known(), [text, moved]);
});

test("importing again after a lost answer does not make a second copy", { timeout: 15_000 }, async (t) => {
  const append = Archive.prototype.append;
  const documents: string[] = [];
  t.mock.method(
    Archive.prototype,
    "append",
    async function (this: Archive, ...args: Parameters<Archive["append"]>) {
      documents.push(args[0]);
      const stored = await append.apply(this, args);
      if (documents.length === 1) throw new Error("The answer is lost");
      return stored;
    },
  );
  const f = fixture(t);
  await f.open();
  await f.ready();
  const request = { text: "I prefer trains.", confirm: true };
  assert.equal((await f.call("/knowledge/import", request)).code, 502);
  assert.equal((await f.call("/knowledge/import", request)).status, "known");
  assert.deepEqual(await f.known(), ["I prefer trains."]);
  assert.equal(documents.length, 1);
  assert.match(documents[0]!, /^import-[0-9a-f]{32}$/);
});

test("offline memory refuses imports, and the preview still works", async (t) => {
  t.mock.method(Archive.prototype, "open", async () => {
    throw new Error("The disk is away");
  });
  const f = fixture(t);
  await f.open();
  assert.equal((await f.call("/import-memory/preview", { text: "- I like tea." })).code, 200);
  assert.equal((await f.call("/knowledge/check", { text: "I like tea." })).code, 503);
  assert.equal((await f.call("/knowledge/import", { text: "I like tea.", confirm: true })).code, 503);
});

/** As much of an element as the page's script uses. */
class Node {
  value = "";
  textContent = "";
  className = "";
  returnValue = "";
  hidden = false;
  disabled = false;
  checked = false;
  open = false;
  files: Blob[] = [];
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
function openPage(send: (path: string, init: RequestInit) => Promise<Response> | Response) {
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
    fetch: async (path: string, init: RequestInit) => send(path, init),
  });
  const submit = (id: string) => $(id).onsubmit!({ preventDefault() {} });
  const rows = () =>
    $("items").children.map((row) => ({
      box: row.children[0]!.children[0]!,
      field: row.children[1]!,
      notes: row.children.slice(2).map(({ textContent }) => textContent),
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
      await submit("pasteForm");
    },
    async choose(name: string, content: string) {
      $("file").files = [Object.assign(new Blob([content]), { name })];
      await submit("fileForm");
    },
    /** Presses Import and answers the question. */
    async import(yes: boolean) {
      const done = $("import").onclick!();
      assert.equal($("ask").open, true);
      if (yes) submit("askForm");
      else $("no").onclick!();
      await done;
    },
  };
}

test("the page imports only what is ticked, in its edited wording, after a yes", {
  timeout: 15_000,
}, async (t) => {
  const f = fixture(t);
  await f.open();
  await f.ready();
  await f.call("/knowledge/import", { text: "Owner likes tea.", confirm: true });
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
  assert.deepEqual(await f.known(), ["Owner likes tea."]);
  await page.import(true);
  assert.deepEqual(await f.known(), ["I prefer night trains.", "Owner likes tea."]);
  assert.match(page.$("note").textContent, /1 fact imported/);
  assert.equal(page.$("import").disabled, true);
});

test("the page keeps the list while memory is offline, and goes on after a failure", {
  timeout: 15_000,
}, async (t) => {
  const f = fixture(t);
  await f.open();
  await f.ready();
  let away = true;
  const page = openPage((path, init) => {
    if (away && path.startsWith("/knowledge"))
      return Response.json({ error: "Memory is away." }, { status: 503 });
    return f.send(path, init);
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
  assert.equal(page.ticked().length, 2);

  away = false;
  assert.deepEqual(await f.known(), []);
  await page.import(true);
  assert.deepEqual(await f.known(), ["I like tea.", "I prefer trains."]);
});

test("the page shows a file's messages, and asks the named model only when told to", {
  timeout: 15_000,
}, async (t) => {
  let asked = 0;
  const ask: Ask = async (_purpose, input) => {
    asked++;
    const { claims } = input as { claims?: { claim: number }[] };
    if (claims) return { verdicts: claims.map(({ claim }) => ({ claim, verdict: "ok" })), missed: [] };
    const fact = { kind: "fact", salience: "normal", confidence: 0.9, evidence: ["1"] };
    return { claims: [{ ...fact, text: "The owner lives in Lyon.", quote: "I live in Lyon" }], more: false };
  };
  const f = fixture(t, { importer: importerWith(() => ask), memory });
  await f.open();
  await f.ready();
  const page = openPage(f.send);
  const message = { sender: "human", text: "I live in Lyon.", created_at: "2025-03-14T10:00:00Z" };
  const secret = { sender: "human", text: "My password is hunter22" };
  await page.choose("chats.json", JSON.stringify([{ name: "Moving", chat_messages: [message, secret] }]));

  assert.match(page.$("source").textContent, /chats\.json: 1 chat from Claude\. 1 message left out/);
  assert.equal(page.$("part").hidden, false);
  assert.deepEqual(
    page.$("messages").children.map(({ children }) => children.map(({ textContent }) => textContent)),
    [["I live in Lyon.", "Moving, 2025-03-14"]],
  );
  assert.equal(page.$("summarize").textContent, `Find facts with ${f.model}`);
  assert.equal(asked, 0);

  await page.$("summarize").onclick!();
  assert.ok(asked > 0);
  assert.equal(page.$("part").hidden, true);
  assert.deepEqual(page.ticked(), ["The owner lives in Lyon."]);
  assert.equal(page.rows()[0]!.notes[0], "You wrote: “I live in Lyon” (Moving, 2025-03-14)");
  assert.deepEqual(await f.known(), []);
  await page.import(true);
  assert.deepEqual(await f.known(), ["The owner lives in Lyon."]);

  await page.choose("other.json", "{}");
  assert.equal(page.$("note").className, "bad");
  assert.match(page.$("note").textContent, /No chats of yours/);
});

test("without the memory plugin the page says that nothing can be imported", async (t) => {
  const f = fixture(t, { importer });
  await f.open();
  const page = openPage(f.send);
  await page.paste("- I like tea.");
  assert.match(page.$("offlineText").textContent, /switched off/);
  assert.equal(page.$("import").disabled, true);
});
