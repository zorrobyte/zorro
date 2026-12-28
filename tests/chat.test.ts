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

/** Just enough of an element for nav.js to show messages on their way. */
class Element {
  [property: string]: unknown;
  children: Element[] = [];
  parent: Element | undefined;
  append(...children: Element[]) {
    for (const child of children) child.parent = this;
    this.children.push(...children);
  }
  before(...siblings: Element[]) {
    const { parent } = this;
    assert.ok(parent);
    for (const sibling of siblings) sibling.parent = parent;
    parent.children.splice(parent.children.indexOf(this), 0, ...siblings);
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this);
    this.parent = undefined;
  }
  setAttribute() {}
  addEventListener() {}
  querySelector() {
    return new Element();
  }
}

test("a message sent again after only the answer got lost does not stay on its way", async () => {
  const listeners = new Map<string, ((event: { detail: object }) => void)[]>();
  const elements = new Map<string, Element>();
  const log = new Element();
  const live = new Element();
  log.append(live);
  const items = new Map([["5", { id: "5", role: "owner", text: "Yes" }]]);
  runInNewContext(readFileSync(new URL("../app/public/nav.js", import.meta.url), "utf8"), {
    document: {
      getElementById: (id: string) => {
        if (!elements.has(id)) elements.set(id, new Element());
        return elements.get(id);
      },
      createElement: () => new Element(),
      querySelectorAll: () => [],
      addEventListener() {},
    },
    window: {
      addEventListener: (type: string, listener: (event: { detail: object }) => void) =>
        void listeners.set(type, [...(listeners.get(type) ?? []), listener]),
    },
    setInterval() {},
    queueMicrotask,
    get: () => new Promise(() => {}),
    fetch: async () => new Response(null, { status: 404 }),
    thread: "main",
    items,
    atLatest: true,
    live,
    log,
  });
  const tell = async (type: string, detail: object) => {
    for (const listener of listeners.get(type) ?? []) listener({ detail });
    await Promise.resolve();
  };
  const waiting = () => log.children.length - 1;
  const sending = { id: "a", thread: "main", text: "Yes", attachments: 0 };
  const copy = { id: "6", role: "owner", text: "Yes" };

  await tell("zorro-sending", sending);
  assert.equal(waiting(), 1);
  // The server's copy arrives, but the answer to the request does not.
  await tell("zorro-event", { type: "message", message: copy });
  items.set("6", copy);
  await tell("zorro-unsent", { id: "a" });
  assert.equal(waiting(), 0);
  await tell("zorro-sending", sending);
  assert.equal(waiting(), 1);
  await tell("zorro-accepted", { id: "a" });
  assert.equal(waiting(), 0);

  // A new message with the same words waits for a copy of its own.
  await tell("zorro-sending", { ...sending, id: "b" });
  await tell("zorro-accepted", { id: "b" });
  assert.equal(waiting(), 1);
  await tell("zorro-event", { type: "message", message: { ...copy, id: "7" } });
  assert.equal(waiting(), 0);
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
