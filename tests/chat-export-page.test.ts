/**
 * "Download chats" and "Download memory" in the data controls: settings.js on a small stand-in for the browser. Both
 * lead to an address of the server through a plain link, which is all that the phone app can hand to the phone.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { decideNavigation, resumeUrl } from "../mobile/src/policy/navigation.ts";

const script = readFileSync(join(import.meta.dirname, "../app/public/settings.js"), "utf8");

const MEMORY = { version: 1, files: [{ path: "USER.md", text: "- Ada lives in Lyon.\n" }] };
const DOWNLOADS = [
  { label: "Download chats", route: "/threads/export", question: /your chats[\s\S]*no attachments/ },
  { label: "Download memory", route: "/knowledge/export", question: /memory[\s\S]*USER\.md and MEMORY\.md/ },
] as const;

/** Just enough of an element: a tree, attributes and handlers. */
class Element {
  [property: string]: unknown;
  readonly tagName: string;
  parent: Element | undefined;
  children: Element[] = [];
  own = "";
  id = "";
  className = "";
  open = false;
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  closing: (() => void)[] = [];

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }
  get textContent(): string {
    return this.own + this.children.map((child) => child.textContent).join(" ");
  }
  set textContent(text: string) {
    this.children = [];
    this.own = text;
  }
  append(...kids: (Element | string)[]) {
    for (const kid of kids) {
      const child = typeof kid === "string" ? new Element("#text") : kid;
      if (typeof kid === "string") child.own = kid;
      child.remove();
      child.parent = this;
      this.children.push(child);
    }
  }
  replaceChildren(...kids: (Element | string)[]) {
    for (const child of [...this.children]) child.remove();
    this.append(...kids);
  }
  replaceWith(other: Element) {
    const { parent } = this;
    if (!parent) return;
    other.remove();
    parent.children[parent.children.indexOf(this)] = other;
    other.parent = parent;
    this.parent = undefined;
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this);
    this.parent = undefined;
  }
  contains(other: Element | undefined): boolean {
    return other !== undefined && (other === this || this.contains(other.parent));
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  addEventListener(type: string, listener: () => void) {
    if (type === "close") this.closing.push(listener);
  }
  focus() {}
  scrollIntoView() {}
  showModal() {
    this.open = true;
  }
  close() {
    this.open = false;
    for (const listener of this.closing) listener();
  }
  all(test: (element: Element) => boolean): Element[] {
    return this.children.flatMap((child) => [...(test(child) ? [child] : []), ...child.all(test)]);
  }
}

/** The data controls, drawn. `reply` answers a GET of a download, and what is `off` is served by no plugin. */
async function start({ off = [] as readonly string[] } = {}) {
  const state = {
    agrees: true,
    reply: (path: string): Response | Promise<Response> =>
      path === "/knowledge/export" ? Response.json(MEMORY) : new Response("{}"),
  };
  const requests: string[] = [];
  const asked: string[] = [];
  const links: Record<string, unknown>[] = [];
  const html = new Element("html");
  const [head, body] = [new Element("head"), new Element("body")];
  html.append(head, body);
  const byId = (id: string) => html.all((element) => element.id === id)[0] ?? null;
  // Without `Blob` and `URL`: a file made in the page would fail here, as it does in the phone app.
  const context: Record<string, unknown> = {
    document: {
      documentElement: html,
      head,
      body,
      activeElement: body,
      createElement(tag: string) {
        const element = new Element(tag);
        element.click = () => {
          if (tag === "a") links.push({ href: element.href, download: element.download });
        };
        return element;
      },
      getElementById: byId,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
    },
    navigator: { language: "en-US", languages: ["en-US"] },
    location: { protocol: "https:", assign: () => assert.fail("The page must stay") },
    localStorage: { getItem: () => null, setItem() {} },
    addEventListener() {},
    matchMedia: () => ({ matches: false }),
    confirm(question: string) {
      asked.push(question);
      return state.agrees;
    },
    setTimeout: () => 0,
    async fetch(path: string, { method = "GET" }: { method?: string } = {}) {
      if (method !== "HEAD") requests.push(`${method} ${path}`);
      if (off.includes(path)) return new Response("Not found", { status: 404 });
      return method === "HEAD" ? new Response(null) : state.reply(path);
    },
  };
  context.window = context;
  runInNewContext(script, context);
  const settings = context.zorroSettings as (route?: string) => Promise<void>;
  await settings("data");
  await sleep(1);

  const dialog = byId("zorro-settings")!;
  const byClass = (name: string) => dialog.all(({ className }) => className.split(" ").includes(name));
  const row = (label: string) => {
    const found = byClass("zs-row").find(
      (element) => element.all(({ tagName }) => tagName === "B")[0]?.own === label,
    );
    assert.ok(found, `There is no setting ${label}`);
    return found;
  };
  const buttons = (label: string) => row(label).all(({ tagName }) => tagName === "BUTTON");
  return {
    state,
    requests,
    asked,
    links,
    settings,
    dialog,
    row,
    buttons,
    download: (label: string) => (buttons(label)[0]!.onclick as () => Promise<unknown>)(),
    status: () => byClass("zs-status")[0]!.textContent,
    failed: () => byClass("zs-status")[0]!.className.includes("zs-bad"),
  };
}

test("each download asks first, and then follows a plain link to its address", async () => {
  for (const { label, route, question } of DOWNLOADS) {
    const page = await start();
    assert.deepEqual([page.requests, page.asked], [[], []], "opening the page reads nothing");

    page.state.agrees = false;
    await page.download(label);
    assert.equal(page.asked.length, 1);
    assert.match(page.asked[0]!, question);
    assert.match(page.asked[0]!, /not encrypted[\s\S]*sends it nowhere else/);
    assert.deepEqual([page.requests, page.links, page.status()], [[], [], ""]);

    page.state.agrees = true;
    await page.download(label);
    assert.deepEqual(page.requests, [`GET ${route}`]);
    // The address is all there is to it: no key, no content, and nothing made in the page.
    assert.deepEqual(page.links, [{ href: route, download: "" }]);
    assert.equal(page.status(), "Download requested. Check your downloads.");
    assert.equal(page.failed(), false);
  }
});

test("the page does not read the chats that it asks for", async () => {
  const page = await start();
  let cancelled = false;
  const content = new ReadableStream({
    cancel() {
      cancelled = true;
    },
  });
  // This never ends, so reading it would not either.
  page.state.reply = () => new Response(content);
  await page.download("Download chats");
  assert.equal(cancelled, true);
  assert.equal(page.links.length, 1);
});

test("a download that fails says why, follows no link and can be tried again", async () => {
  const failures: [() => Response, RegExp][] = [
    [() => Response.json({ error: "It is too large." }, { status: 413 }), /^It is too large\.$/],
    [() => Response.json({ error: "It kept changing." }, { status: 503 }), /^It kept changing\.$/],
    [() => new Response("Sign in again", { status: 401 }), /Your sign-in has ended/],
    [() => new Response("Not found", { status: 404 }), /The plugin for this is off/],
    [() => new Response("Zorro backend unavailable", { status: 503 }), /not running right now/],
    [() => new Response("Something went wrong", { status: 500 }), /Something went wrong/],
    [
      () => {
        throw new TypeError("Failed to fetch");
      },
      /Couldn’t reach Zorro/,
    ],
  ];
  for (const { label } of DOWNLOADS) {
    const page = await start();
    const { reply } = page.state;
    for (const [answer, message] of failures) {
      page.state.reply = answer;
      await page.download(label);
      assert.match(page.status(), message, label);
      assert.equal(page.failed(), true);
      assert.deepEqual(page.links, []);
    }
    page.state.reply = reply;
    await page.download(label);
    assert.equal(page.links.length, 1, label);
    assert.equal(page.failed(), false);
  }
});

test("a memory that is empty or in another form leads to no file", async () => {
  const page = await start();
  for (const [answer, message, bad] of [
    [{ version: 1, files: [] }, /There are no memory files to download yet/, false],
    [{ ...MEMORY, version: 2 }, /Nothing was downloaded/, true],
    [{ version: 1, files: [{ path: "USER.md" }] }, /Nothing was downloaded/, true],
    [null, /Nothing was downloaded/, true],
  ] as const) {
    page.state.reply = () => Response.json(answer);
    await page.download("Download memory");
    assert.match(page.status(), message);
    assert.equal(page.failed(), bad);
    assert.deepEqual(page.links, []);
  }
});

test("a download whose plugin is off is unavailable, and the other one stays", async () => {
  for (const { label, route } of DOWNLOADS) {
    const page = await start({ off: [route] });
    assert.match(page.row(label).textContent, /The plugin for this is off\..*Unavailable/);
    assert.equal(page.buttons(label).length, 0);
    for (const other of DOWNLOADS)
      if (other.label !== label) assert.equal(page.buttons(other.label).length, 1);
    assert.deepEqual(page.requests, []);
  }
});

test("an answer after the page was left starts no download, nor does a second click", async () => {
  for (const { label } of DOWNLOADS) {
    for (const leaves of [true, false]) {
      const page = await start();
      const { promise, resolve } = Promise.withResolvers<Response>();
      page.state.reply = () => promise;
      const first = page.download(label);
      await page.download(label);
      if (leaves) await page.settings("wallet");
      resolve(Response.json(MEMORY));
      await first;
      assert.equal(page.asked.length, 1);
      assert.equal(page.links.length, leaves ? 0 : 1, label);
    }
  }
});

test("the phone app lets the links through, but never returns to one by itself", () => {
  const origin = "https://zorro.example.com";
  for (const { route } of DOWNLOADS) {
    assert.equal(decideNavigation(origin + route, origin), "allow");
    // A retry after a failure or crash would otherwise download again without a question.
    for (const url of [origin + route, `${origin}${route}?again=1`])
      assert.equal(resumeUrl(url, origin), `${origin}/`, url);
  }
  assert.equal(resumeUrl(`${origin}/knowledge`, origin), `${origin}/knowledge`);
});
