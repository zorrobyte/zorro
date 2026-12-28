/**
 * "Download memory" in the data controls, and what "Download chats" says: settings.js with the real language.js, on a
 * small stand-in for the browser and a made-up server.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { runInNewContext } from "node:vm";

const read = (name: string) => readFileSync(join(import.meta.dirname, "../app/public", name), "utf8");
const settingsScript = read("settings.js");
const languageScript = read("language.js");

const ROUTE = "/knowledge/export";
/** What both downloads say once the file was handed over. Whether it was saved, the page cannot know. */
const REQUESTED = {
  en: "Download requested. Check your downloads.",
  es: "Descarga solicitada. Comprueba tus descargas.",
  fr: "Téléchargement demandé. Vérifiez vos téléchargements.",
};
const MEMORY = {
  version: 1,
  files: [
    { path: "2026-01-02.md", text: "- Ada lives in Lyon.\n" },
    { path: "USER.md", text: "Ada, “the owner”\n" },
    { path: "MEMORY.md", text: "" },
  ],
};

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
  scrollTop = 0;
  scrollHeight = 0;
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  listeners: [string, () => void][] = [];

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
    this.listeners.push([type, listener]);
  }
  focus() {}
  scrollIntoView() {}
  showModal() {
    this.open = true;
  }
  close() {
    this.open = false;
    for (const [type, listener] of this.listeners) if (type === "close") listener();
  }
  all(test: (element: Element) => boolean): Element[] {
    return this.children.flatMap((child) => [...(test(child) ? [child] : []), ...child.all(test)]);
  }
}

interface Options {
  /** What the server answers to the download. */
  reply?: () => Response | Promise<Response>;
  /** What it answers when the chats are read. */
  chats?: (path: string) => Response;
  /** The memory plugin is off. */
  off?: boolean;
  /** What the owner says when asked. */
  agrees?: boolean;
  language?: string;
  /** The page does not load language.js. */
  plain?: boolean;
}

function start(options: Options = {}) {
  /** Requests for the memory, and everything that was sent anywhere. */
  const requests: string[] = [];
  const bodies: unknown[] = [];
  const asked: string[] = [];
  const blobs: Blob[] = [];
  const saved: { href: unknown; download: unknown }[] = [];
  const revoked: string[] = [];
  const timers: (() => void)[] = [];
  const visited: string[] = [];
  const html = new Element("html");
  const [head, body] = [new Element("head"), new Element("body")];
  html.append(head, body);
  const byId = (id: string) => html.all((element) => element.id === id)[0] ?? null;
  const context: Record<string, unknown> = {
    document: {
      documentElement: html,
      head,
      body,
      hidden: false,
      readyState: "complete",
      activeElement: body,
      createElement: (tag: string) => {
        const element = new Element(tag);
        element.click = () => {
          if (tag === "a") saved.push({ href: element.href, download: element.download });
        };
        return element;
      },
      getElementById: byId,
      querySelectorAll: () => [],
      addEventListener() {},
    },
    navigator: { language: "en-US", languages: ["en-US"] },
    location: { protocol: "http:", assign: (to: string) => visited.push(to) },
    localStorage: {
      getItem: (key: string) => (key === "zorro.language" ? (options.language ?? null) : null),
      setItem() {},
    },
    addEventListener() {},
    dispatchEvent() {},
    matchMedia: () => ({ matches: false }),
    confirm: (question: string) => {
      asked.push(question);
      return options.agrees ?? true;
    },
    setTimeout: (work: () => void) => timers.push(work),
    Blob,
    URL: {
      createObjectURL: (blob: Blob) => `blob:${blobs.push(blob)}`,
      revokeObjectURL: (url: string) => revoked.push(url),
    },
    fetch: async (path: string, init: { method?: string; body?: unknown } = {}) => {
      const { method = "GET" } = init;
      if (init.body !== undefined) bodies.push(init.body);
      if (path === ROUTE || method !== "HEAD") requests.push(`${method} ${path}`);
      if (path === ROUTE && options.off) return new Response("Not found", { status: 404 });
      if (method === "HEAD") return new Response(null);
      if (options.chats && /^\/(?:threads|history)\b/.test(path)) return options.chats(path);
      return (options.reply ?? (() => Response.json(MEMORY)))();
    },
  };
  context.window = context;
  if (!options.plain) runInNewContext(languageScript, context);
  runInNewContext(settingsScript, context);

  const dialog = () => byId("zorro-settings")!;
  const byClass = (name: string) => dialog().all(({ className }) => className.split(" ").includes(name));
  const row = (label = "Download memory") => {
    const found = byClass("zs-row").find(
      (element) => element.all(({ tagName }) => tagName === "B")[0]?.own === label,
    );
    assert.ok(found, `There is no setting ${label} in: ${dialog().textContent}`);
    return found;
  };
  const buttons = (label?: string) => row(label).all(({ tagName }) => tagName === "BUTTON");
  const press = (button: Element) => (button.onclick as () => Promise<unknown>)();
  const settings = context.zorroSettings as (route?: string) => Promise<void>;
  return {
    options,
    requests,
    bodies,
    asked,
    blobs,
    saved,
    revoked,
    timers,
    visited,
    settings,
    dialog,
    row,
    buttons,
    /** Opens the page and waits for what loads after it is drawn. */
    show: async () => {
      await settings("data");
      await sleep(1);
    },
    download: (label?: string) => press(buttons(label)[0]!),
    downloads: () => requests.filter((request) => request === `GET ${ROUTE}`).length,
    status: () => byClass("zs-status")[0]!.textContent,
    failed: () => byClass("zs-status")[0]!.className.includes("zs-bad"),
    find: (words: string) => {
      const input = dialog().all(({ type }) => type === "search")[0]!;
      input.value = words;
      (input.oninput as () => void)();
      return byClass("zs-list")[1]!.children.filter(({ tagName }) => tagName === "BUTTON");
    },
    press,
  };
}

function deferred() {
  const { promise, resolve } = Promise.withResolvers<Response>();
  return { reply: () => promise, answer: (data: unknown = MEMORY) => resolve(Response.json(data)) };
}

test("the owner is told what the file holds, and then gets exactly that", async () => {
  const page = start();
  await page.show();
  assert.match(page.row().textContent, /dated memory files, USER\.md and MEMORY\.md/);
  assert.equal(page.downloads(), 0, "opening the page reads nothing");

  await page.download();
  assert.equal(page.asked.length, 1);
  for (const told of [
    /to this device\?/,
    /dated memory files, USER\.md and MEMORY\.md/,
    /no chats or attachments/,
    /not encrypted/,
    /sends it nowhere else/,
  ])
    assert.match(page.asked[0]!, told);
  assert.equal(page.status(), REQUESTED.en);
  assert.equal(page.failed(), false);
  assert.equal(page.blobs.length, 0, "the phone needs the authenticated file route");
  assert.deepEqual(
    page.saved.map(({ href }) => href),
    [ROUTE],
  );
});

test("the download stays in this browser, and no address carries what is in it", async () => {
  const page = start();
  await page.show();
  await page.download();
  assert.deepEqual(page.requests, [`HEAD ${ROUTE}`, `GET ${ROUTE}`]);
  assert.deepEqual([page.bodies, page.visited], [[], []]);
  assert.equal(page.saved.length, 1);
  assert.equal(page.saved[0]!.href, ROUTE);
  assert.equal(page.saved[0]!.download, "", "the server supplies the filename");
  assert.deepEqual([page.blobs, page.revoked, page.timers], [[], [], []]);
});

test("nothing that the question did not name gets into the file", async () => {
  const files = MEMORY.files.map((file) => ({ ...file, home: "/home/ada" }));
  const page = start({ reply: () => Response.json({ ...MEMORY, files, key: "secret" }) });
  await page.show();
  await page.download();
  assert.deepEqual(page.saved, [], "the server would include additional fields");
  assert.equal(page.failed(), true);
  page.options.reply = () => Response.json({ ...MEMORY, files });
  await page.download();
  assert.equal(page.failed(), true);
  assert.deepEqual(page.saved, [], "an extra field on one file is enough to refuse it");
});

test("an owner who says no gets no file, and nothing is read", async () => {
  const page = start({ agrees: false });
  await page.show();
  await page.download();
  assert.equal(page.asked.length, 1);
  assert.equal(page.downloads(), 0);
  assert.deepEqual(page.saved, []);
  assert.equal(page.status(), "");

  page.options.agrees = true;
  await page.download();
  assert.equal(page.saved.length, 1, "they can change their mind");
});

test("a second click while the first is under way does nothing", async () => {
  const { reply, answer } = deferred();
  const page = start({ reply });
  await page.show();
  const first = page.download();
  assert.equal(page.buttons()[0]!.getAttribute("aria-busy"), "true");
  await page.download();
  answer();
  await first;
  assert.deepEqual([page.asked.length, page.downloads(), page.saved.length], [1, 1, 1]);
  assert.equal(page.buttons()[0]!.getAttribute("aria-busy"), null);
});

test("without the memory plugin the download is unavailable, with the reason", async () => {
  const page = start({ off: true });
  await page.show();
  assert.match(page.row().textContent, /The plugin for this is off\..*Unavailable/);
  assert.equal(page.buttons().length, 0);
  assert.equal(page.buttons("Download chats").length, 1, "the chats do not need it");
  assert.equal(page.downloads(), 0);
});

test("a download that fails says why, saves nothing and can be tried again", async () => {
  const ODD = /form that this page does not know\. Nothing was downloaded/;
  const failures: [() => Response, RegExp][] = [
    [() => Response.json({ error: "Memory is busy." }, { status: 500 }), /^Memory is busy\.$/],
    [() => new Response("", { status: 401 }), /Your sign-in has ended/],
    [() => new Response("Not found", { status: 404 }), /The plugin for this is off/],
    [() => new Response("", { status: 503 }), /not running right now/],
    [() => new Response("<!doctype html>"), /Something went wrong/],
    [
      () => {
        throw new TypeError(`Failed to fetch http://localhost${ROUTE}`);
      },
      /Couldn’t reach Zorro/,
    ],
    [() => Response.json(null), ODD],
    [() => Response.json({ ...MEMORY, version: 2 }), ODD],
    [() => Response.json({ version: 1 }), ODD],
    [() => Response.json({ version: 1, files: [null] }), ODD],
    [() => Response.json({ version: 1, files: [{ path: "USER.md" }] }), ODD],
  ];
  const page = start();
  await page.show();
  for (const [reply, message] of failures) {
    page.options.reply = reply;
    await page.download();
    assert.match(page.status(), message);
    assert.doesNotMatch(page.status(), /https?:|\/knowledge|blob:/);
    assert.equal(page.failed(), true, String(message));
    assert.deepEqual([page.blobs, page.saved], [[], []]);
  }
  page.options.reply = () => Response.json(MEMORY);
  await page.download();
  assert.equal(page.status(), REQUESTED.en);
  assert.equal(page.saved.length, 1);
});

test("a memory without files gives a word instead of an empty file", async () => {
  const page = start({ reply: () => Response.json({ version: 1, files: [] }) });
  await page.show();
  await page.download();
  assert.equal(page.status(), "There are no memory files to download yet.");
  assert.equal(page.failed(), false);
  assert.deepEqual(page.saved, []);
});

test("an answer that comes after the page was left is not saved", async () => {
  for (const leave of [
    (page: ReturnType<typeof start>) => page.settings("wallet"),
    (page: ReturnType<typeof start>) => page.dialog().close(),
  ]) {
    const { reply, answer } = deferred();
    const page = start({ reply });
    await page.show();
    const download = page.download();
    await leave(page);
    answer();
    await download;
    assert.deepEqual([page.blobs, page.saved], [[], []]);
    assert.equal(page.status(), "");
  }
});

test("the page explains what deleting a chat leaves behind, also without the memory plugin", async () => {
  for (const off of [false, true]) {
    const page = start({ off });
    await page.show();
    const { textContent } = page.row("Deleted chats");
    assert.match(textContent, /out of every list and search/);
    assert.match(
      textContent,
      /records can stay in the database on the computer that runs Zorro, and in backups/,
    );
    assert.match(
      textContent,
      /keeps what it learned from the chat, until you forget those facts in Knowledge/,
    );
    assert.equal(page.buttons("Deleted chats").length, 0);
  }
});

test("it all speaks the language of the interface", async () => {
  for (const [language, label, button, question, done, deleted, kept] of [
    [
      "es",
      "Descargar la memoria",
      "Descargar",
      /^¿Descargar la memoria.*USER\.md y MEMORY\.md.*No está cifrado/,
      REQUESTED.es,
      "Chats eliminados",
      /copias de seguridad.*conserva lo que aprendió/,
    ],
    [
      "fr",
      "Télécharger la mémoire",
      "Télécharger",
      /^Télécharger la mémoire.*USER\.md et MEMORY\.md.*pas chiffré/,
      REQUESTED.fr,
      "Discussions supprimées",
      /sauvegardes.*garde aussi ce qu’il a appris/,
    ],
  ] as const) {
    const page = start({ language });
    await page.show();
    assert.equal(page.buttons(label)[0]!.textContent, button);
    await page.download(label);
    assert.match(page.asked[0]!, question);
    assert.equal(page.status(), done);
    assert.match(page.row(deleted).textContent, kept);

    page.options.reply = () => Response.json({ version: 2 });
    await page.download(label);
    assert.notEqual(page.status(), done);
    assert.doesNotMatch(page.status(), /Nothing was downloaded/);
    page.options.reply = () => Response.json({ version: 1, files: [] });
    await page.download(label);
    assert.doesNotMatch(page.status(), /There are no/);

    const off = start({ language, off: true });
    await off.show();
    assert.equal(off.buttons(label).length, 0);
  }
});

/** A server with one chat of one message. */
const oneChat = (path: string) =>
  Response.json(
    path === "/threads"
      ? { threads: [{ id: "main", title: "Main chat" }] }
      : { messages: [{ id: "1", text: "Hello" }], older: false },
  );

test("neither download claims that a file was saved, in any language", async () => {
  for (const [language, memory] of [
    ["en", "Download memory"],
    ["es", "Descargar la memoria"],
    ["fr", "Télécharger la mémoire"],
  ] as const)
    for (const label of ["Download chats", memory]) {
      const page = start({ language, chats: oneChat });
      await page.show();
      await page.download(label);
      assert.equal(page.saved.length, 1, `${language}: ${label}`);
      assert.equal(page.status(), REQUESTED[language], `${language}: ${label}`);
      assert.equal(page.failed(), false);
      assert.doesNotMatch(page.status(), /downloaded|saved|descargad|guardad|téléchargée|enregistr/i);
    }
});

test("a chat download that fails shows the server's reason, requests no file and can be tried again", async () => {
  const full = () => Response.json({ error: "The storage of this computer is full." }, { status: 500 });
  const page = start();
  await page.show();
  for (const chats of [full, (path: string) => (path === "/threads" ? oneChat(path) : full())]) {
    page.options.chats = chats;
    await page.download("Download chats");
    assert.equal(page.status(), "The storage of this computer is full.");
    assert.equal(page.failed(), true);
    assert.deepEqual([page.blobs, page.saved], [[], []]);
  }
  page.options.chats = oneChat;
  await page.download("Download chats");
  assert.equal(page.status(), REQUESTED.en);
  assert.equal(page.failed(), false);
  assert.equal(page.saved[0]!.href, "/threads/export");
  assert.equal(page.saved[0]!.download, "");
  assert.equal(page.asked.length, 3, "the owner confirms each attempt");
  for (const prompt of page.asked) assert.match(prompt, /archived[\s\S]*no attachments[\s\S]*not encrypted/);
});

test("the English in settings.js is the English of language.js", async () => {
  const context: Record<string, unknown> = {
    document: {
      documentElement: {},
      readyState: "complete",
      querySelectorAll: () => [],
      addEventListener() {},
    },
    navigator: { languages: ["en"] },
    addEventListener() {},
  };
  context.window = context;
  runInNewContext(languageScript, context);
  const { t } = context.zorroLanguage as { t(key: string): string };
  const used = [...settingsScript.matchAll(/\bt\("(settings\.(?:memory|deleted)[.\w]*)",\s*"([^"]+)"/g)];
  assert.deepEqual(used.map(([, key]) => key).sort(), [
    "settings.deleted.about",
    "settings.memory.about",
    "settings.memory.confirm",
    "settings.memory.empty",
    "settings.memory.odd",
  ]);
  for (const [, key, english] of used) assert.equal(t(key!), english, key);

  const plain = start({ plain: true });
  await plain.show();
  await plain.download();
  assert.equal(plain.asked[0], t("settings.memory.confirm"));
  assert.equal(plain.status(), REQUESTED.en);
});

test("search finds the download and the explanation, and opens the page they are on", async () => {
  for (const [words, label] of [
    ["export memory", "Download memory"],
    ["erase", "Deleted chats"],
  ] as const) {
    const page = start();
    await page.settings();
    const found = page.find(words).filter(({ children }) => children[0]?.own === label);
    assert.equal(found.length, 1, words);
    await page.press(found[0]!);
    assert.match(page.row(label).className, /zs-found/);
  }
});
