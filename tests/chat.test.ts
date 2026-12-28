import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { checklist } from "../plugins/chat/threads.ts";

const page = readFileSync(new URL("../app/public/page.html", import.meta.url), "utf8");
const script = page.split("<script>")[1]!.split("</script>")[0]!;

/** The page's own script in a bare context, with what it declares as functions. */
function load(
  elements: Record<string, object>,
  fetch: (path: string, opts: RequestInit) => Promise<Response>,
) {
  const context = {
    document: { getElementById: (id: string) => elements[id] },
    EventSource: class {},
    crypto,
    fetch,
  };
  runInNewContext(script, context);
  return context as typeof context & { markdown(source: string): string };
}
const bare = () => ({ form: {}, text: { value: "" }, log: {}, live: {}, state: {}, go: {} });
const { markdown } = load(bare(), () => Promise.reject(new Error("offline")));

test("a failed send keeps the next draft and reuses its request id on retry", async () => {
  const text = { value: "first" };
  const form = {} as { onsubmit: (e: Event) => Promise<void> };
  const sent: { text: string; id: string }[] = [];
  const failure = Promise.withResolvers<Response>();
  load({ ...bare(), form, text }, (_path, opts) => {
    sent.push(JSON.parse(String(opts.body)));
    return sent.length === 1 ? failure.promise : Promise.resolve(new Response());
  });
  const pending = form.onsubmit(new Event("submit"));
  text.value = "next draft";
  failure.reject(new Error("offline"));
  await pending;
  assert.equal(text.value, "first\nnext draft");
  text.value = "first";
  await form.onsubmit(new Event("submit"));
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0], sent[1]);
  assert.equal(text.value, "");
});

test("tables, lists, code and headings render", () => {
  const table = markdown("| Name | Price |\n|---|--:|\n| Tea | **2** |\n| a\\|b | `3` |");
  assert.match(table, /<th>Name<\/th><th style="text-align:right">Price<\/th>/);
  assert.match(table, /<td>Tea<\/td><td style="text-align:right"><strong>2<\/strong><\/td>/);
  assert.match(table, /<td>a\|b<\/td><td style="text-align:right"><code>3<\/code><\/td>/);
  assert.equal(
    markdown("1. one\n2. two\n   - deep"),
    "<ol><li>one</li><li>two<ul><li>deep</li></ul></li></ol>",
  );
  assert.equal(
    markdown("```js\nif (a < b) **no**\n```"),
    '<pre tabindex="0"><code>if (a &lt; b) **no**</code></pre>',
  );
  assert.equal(markdown("# Plan\nfirst\nsecond"), "<h3>Plan</h3><p>first<br>second</p>");
});

test("sources are links, as footnotes, Markdown links or bare addresses", () => {
  const cited = markdown("Rain at noon.[^1]\n\n[^1]: [Forecast](https://example.com/a?b=1&c=2)");
  assert.match(cited, /noon\.<sup><a href="https:\/\/example\.com\/a\?b=1&amp;c=2"[^>]*>1<\/a><\/sup>/);
  assert.match(cited, /<ol class="sources"[^>]*><li><a href="[^"]+"[^>]*>Forecast<\/a><\/li><\/ol>/);
  assert.match(
    markdown("See https://example.com/x."),
    /<a href="https:\/\/example\.com\/x"[^>]*>[^<]*<\/a>\./,
  );
  assert.match(
    markdown("> [Cafe](https://example.com)\n> Open late"),
    /<div class="card"><a [^>]*>Cafe<\/a><p>Open late/,
  );
});

test("choices become buttons and checklists are numbered as the server numbers them", () => {
  const choices = markdown("Which one?\n[[Yes]] [[No, later]]");
  assert.deepEqual(
    Array.from(choices.matchAll(/data-choice>([^<]+)</g), ([, label]) => label),
    ["Yes", "No, later"],
  );
  const list = "- [ ] Milk\n  - [x] Oat\n\n```\n- [ ] not an item\n```\n\n> - [ ] quoted\n\n* [ ] Eggs";
  const shown = Array.from(
    markdown(list).matchAll(/type="checkbox"( checked)? data-item="(\d+)"><span>([^<]+)/g),
    ([, checked, index, label]) => ({ index: Number(index), label, checked: !!checked }),
  );
  assert.deepEqual(
    shown,
    checklist(list).map((item, index) => ({ index, ...item })),
  );
  assert.deepEqual(
    shown.map(({ label }) => label),
    ["Milk", "Oat", "Eggs"],
  );
});

test("nothing the model writes becomes markup or loads a remote picture", () => {
  assert.doesNotMatch(markdown("<img src=x onerror=alert(1)>"), /<img/);
  assert.doesNotMatch(markdown("[x](javascript:alert(1)) [y](//evil.example/a)"), /<a/);
  assert.doesNotMatch(markdown('[x](https://example.com/"onclick="alert(1))'), /onclick="/);
  const remote = markdown("![chart](https://evil.example/p.png?secret=1)");
  assert.doesNotMatch(remote, /<img/);
  assert.match(remote, /<a href="https:\/\/evil\.example/);
  assert.match(markdown("![chart](/media/file?id=1)"), /<img src="\/media\/file\?id=1" alt="chart"/);
});

test("the page links to every other page and loads the voice, navigation and media scripts", () => {
  for (const path of [
    "/desk#settings",
    "/tasks",
    "/connections",
    "/computer",
    "/workspace",
    "/files",
    "/preferences",
    "/knowledge",
  ])
    assert.ok(page.includes(`href="${path}"`), path);
  for (const path of ["/voice.js", "/nav.js", "/media.js"])
    assert.ok(page.includes(`<script src="${path}" defer>`), path);
});
