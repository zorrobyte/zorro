/** The chat list, its menus and search in another language: nav.js with the real language.js on made-up elements. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { runInNewContext } from "node:vm";

const read = (name: string) => readFileSync(new URL(`../app/public/${name}`, import.meta.url), "utf8");
const [nav, helper] = [read("nav.js"), read("language.js")];

type Listener = (event: object) => void;

/** Just enough of an element for nav.js. */
class Element {
  [property: string]: unknown;
  readonly tag: string;
  children: Element[] = [];
  hidden = false;
  value = "";
  title = "";
  textContent: unknown = "";
  className = "";
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  /** What was put before it: for the end of the conversation, the messages on their way. */
  siblings: Element[] = [];
  classList = { contains: () => false, toggle() {} };
  constructor(tag = "div") {
    this.tag = tag;
  }
  append(...children: (Element | string)[]) {
    for (const child of children)
      this.children.push(
        typeof child === "string" ? Object.assign(new Element("#text"), { textContent: child }) : child,
      );
  }
  replaceChildren(...children: Element[]) {
    this.children = children;
  }
  before(...siblings: Element[]) {
    this.siblings = siblings;
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  addEventListener() {}
  remove() {}
  focus() {}
  select() {}
  showModal() {}
  querySelector() {
    return new Element();
  }
  /** By tag, which is all nav.js asks an element for. */
  querySelectorAll(selector: string) {
    const tags = selector.split(", ");
    return this.all().filter(({ tag }) => tags.includes(tag));
  }
  all(): Element[] {
    return this.children.flatMap((child) => [child, ...child.all()]);
  }
  /** Everything it says, a text for each element that has one. */
  texts(tag?: string) {
    return this.all().flatMap((element) =>
      element.textContent && (!tag || element.tag === tag) ? [element.textContent] : [],
    );
  }
}

interface Chat {
  id: string;
  title: string;
  unread: number;
  archived?: boolean;
  pinned?: boolean;
  busy?: boolean;
  last?: { role: "owner" | "zorro"; text: string; at: number };
}
const chat = (id: string, title: string, more: Partial<Chat> = {}): Chat => ({
  id,
  title,
  unread: 0,
  ...more,
});
const MAIN = chat("main", "Main chat");

interface Language {
  set(code: string): void;
  t(key: string): string;
  dateTime(at: number): string;
}
interface Options {
  /** What the browser asks for. Without it, the page has no language.js. */
  speaks?: string;
  threads?: Promise<Chat[]>;
  search?: () => { results: object[]; more: boolean };
  approvals?: { served: boolean; count: number };
}

async function open(chats: Chat[], { speaks, threads, search, approvals }: Options = {}) {
  const elements = new Map<string, Element>();
  const get = (id: string) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id)!;
  };
  const listeners = new Map<string, Listener[]>();
  const tell = (type: string, detail: unknown = {}) => {
    for (const listener of listeners.get(type) ?? []) listener({ type, detail });
  };
  const everything = () => ["main-chat", "side-list", "archived", "results"].flatMap((id) => get(id).all());
  const live = new Element();
  /** Every request to the server. */
  const asked: string[] = [];
  const stored = new Map<string, string>();
  const context: Record<string, unknown> = {
    document: {
      readyState: "interactive",
      documentElement: {},
      body: new Element("body"),
      getElementById: get,
      createElement: (tag: string) => new Element(tag),
      querySelector: () => null,
      querySelectorAll: (selector: string) =>
        selector === "#chats .when" ? everything().filter(({ className }) => className === "when") : [],
      addEventListener() {},
    },
    navigator: { languages: [speaks], language: speaks },
    localStorage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
    },
    CustomEvent,
    addEventListener: (type: string, listener: Listener) =>
      void listeners.set(type, [...(listeners.get(type) ?? []), listener]),
    dispatchEvent: (event: CustomEvent) => tell(event.type, event.detail),
    zorroApprovals: approvals,
    setInterval() {},
    setTimeout,
    clearTimeout,
    queueMicrotask,
    fetch: async (path: string) => {
      asked.push(path);
      return new Response(null, { status: 404 });
    },
    get: async (path: string) => {
      asked.push(path);
      if (path === "/threads") return { threads: (await threads) ?? chats };
      assert.ok(search, "only a test about search searches");
      return search();
    },
    post: async (path: string) => assert.fail(`nothing changes on the server: ${path}`),
    say: (message: string) => assert.fail(message),
    text: new Element("textarea"),
    thread: "main",
    items: new Map(),
    atLatest: true,
    live,
    log: {},
  };
  context.window = context;
  if (speaks) runInNewContext(helper, context);
  runInNewContext(nav, context);
  await wait(5);
  const rows = () => ["main-chat", "side-list", "archived"].flatMap((id) => get(id).children);
  return {
    get,
    tell,
    asked,
    get language() {
      return context.zorroLanguage as Language;
    },
    names: () => rows().flatMap((row) => row.texts("b")),
    /** What the menu buttons in the list are called. */
    menus: () => rows().flatMap((row) => row.children[1]?.getAttribute("aria-label") ?? []),
    /** All that the list says, also to screen readers. */
    list: () =>
      rows().flatMap((row) =>
        row
          .all()
          .flatMap((element) => [element.textContent, element.ariaLabel, element.getAttribute("aria-label")])
          .filter(Boolean),
      ),
    times: () => everything().filter(({ className }) => className === "when"),
    sending: () => live.siblings.flatMap((row) => row.texts()),
    /** Opens the menu of a side chat, by its place in the list. */
    menu: (place: number) => void (get("side-list").children[place]!.children[1]!.onclick as () => void)(),
    /** Takes a choice in the sheet, which may lead to the next one. */
    async take(value: string) {
      get("sheet").returnValue = value;
      (get("sheet").onclose as () => void)();
      await wait(0);
    },
    async search(words: string) {
      get("words").value = words;
      (get("find").onsubmit as Listener)({ preventDefault() {} });
      await wait(5);
    },
  };
}

const MINUTE = 60_000;
const last = (age: number) => ({ role: "zorro" as const, text: "Fine", at: Date.now() - age });

test("the list says everything in the chosen language and follows a change without asking the server", async () => {
  const page = await open(
    [
      MAIN,
      chat("3", "", { pinned: true, busy: true, unread: 2, last: last(5.5 * MINUTE) }),
      chat("4", "Garden", { archived: true }),
    ],
    { speaks: "es-ES" },
  );
  const { asked, get, language } = page;
  const requests = [...asked];
  const [time] = page.times();
  assert.deepEqual(page.names(), ["Chat principal", "Nuevo chat", "Garden"]);
  assert.deepEqual(page.menus(), ["Opciones de Nuevo chat", "Opciones de Garden"]);
  for (const words of ["Fijado", "Trabajando…", "2 sin leer"]) assert.ok(page.list().includes(words), words);
  assert.match(String(time!.textContent), /^5\s?min$/);
  assert.equal(time!.title, language.dateTime(Number(time!.dataset.at)));
  assert.equal(get("title").textContent, "Chat principal");
  (get("side-chats").onclick as () => void)();
  assert.equal(get("side-unread").ariaLabel, "2 sin leer");

  language.set("fr");
  assert.deepEqual(page.names(), ["Discussion principale", "Nouvelle discussion", "Garden"]);
  assert.deepEqual(page.menus(), ["Options de Nouvelle discussion", "Options de Garden"]);
  for (const words of ["Épinglée", "En cours…", "2 non lus"]) assert.ok(page.list().includes(words), words);
  assert.equal(page.times()[0]!.title, language.dateTime(Number(time!.dataset.at)));
  assert.equal(get("title").textContent, "Discussion principale");
  assert.equal(get("side-unread").ariaLabel, "2 non lus");
  assert.equal(get("side-list").hidden, true, "still folded");
  assert.deepEqual(asked, requests);
});

test("a title that reads like the interface stays as the owner wrote it", async () => {
  const titles = ["New chat", "Main chat", "Pinned", "chats.new", "{title} {count}", "Nuevo chat"];
  const page = await open([MAIN, ...titles.map((title, index) => chat(String(index + 3), title))], {
    speaks: "en-US",
  });
  for (const [code, main, options] of [
    ["en", "Main chat", "Options for "],
    ["es", "Chat principal", "Opciones de "],
    ["fr", "Discussion principale", "Options de "],
  ] as const) {
    page.language.set(code);
    assert.deepEqual(page.names(), [main, ...titles], code);
    assert.deepEqual(
      page.menus(),
      titles.map((title) => options + title),
      code,
    );
  }

  page.menu(0);
  assert.deepEqual(page.get("sheet").texts("h2"), ["New chat"]);
  await page.take("rename");
  const [field] = page.get("sheet").querySelectorAll("input");
  assert.deepEqual([field!.value, field!.getAttribute("aria-label")], ["New chat", "Nom"]);
  await page.take("");
  page.menu(4);
  await page.take("delete");
  assert.deepEqual(page.get("sheet").texts("h2"), ["Supprimer «\u00a0{title} {count}\u00a0»\u00a0?"]);
  await page.take("");
});

test("the menu of a chat is in the chosen language", async () => {
  const page = await open([MAIN, chat("3", "Trips"), chat("4", "Garden", { pinned: true })], {
    speaks: "es-ES",
  });
  const labels = () => page.get("sheet").texts("button");
  page.menu(0);
  assert.deepEqual(labels(), [
    "Cambiar nombre",
    "Fijar",
    "Marcar como no leído",
    "Archivar",
    "Eliminar chat",
    "Cancelar",
  ]);
  await page.take("");
  page.language.set("fr");
  page.menu(1);
  assert.equal(labels()[1], "Désépingler");
  await page.take("");
});

test("search names its hits in the chosen language, and leaves titles and messages alone", async () => {
  const hits = [
    { thread: "main", id: "1", role: "owner", title: "Main chat", text: "Search the ferry" },
    {
      thread: "3",
      id: "2",
      role: "zorro",
      title: "New chat",
      text: "New chat about the ferry",
      at: Date.now(),
    },
    { thread: "4", id: "3", role: "zorro", title: "", text: "No messages found." },
  ];
  let answer = () => ({ results: hits as object[], more: true });
  const page = await open([MAIN], { speaks: "es-ES", search: () => answer() });
  const results = page.get("results");
  const messages = () =>
    results.querySelectorAll("small").map((small) => small.texts("#text").concat(small.texts("mark")));

  await page.search("ferry");
  const before = messages();
  const requests = page.asked.length;
  assert.deepEqual(results.texts("b"), ["Tú en Chat principal", "Zorro en New chat", "Zorro en Nuevo chat"]);
  assert.deepEqual(results.texts("button"), ["Más resultados"]);
  assert.deepEqual(
    page.times().map(({ textContent }) => textContent),
    ["ahora"],
  );
  page.language.set("fr");
  assert.deepEqual(results.texts("b"), [
    "Vous dans Discussion principale",
    "Zorro dans New chat",
    "Zorro dans Nouvelle discussion",
  ]);
  assert.deepEqual(results.texts("button"), ["Plus de résultats"]);
  assert.deepEqual(
    page.times().map(({ textContent }) => textContent),
    ["à l’instant"],
  );
  assert.deepEqual(messages(), before);
  assert.equal(before[2]![0], "No messages found.");
  assert.equal(page.asked.length, requests, "the same hits, not another search");

  answer = () => ({ results: [], more: false });
  await page.search("ferry");
  assert.deepEqual(results.texts("p"), ["Aucun message trouvé."]);
  answer = () => {
    throw new Error("offline");
  };
  await page.search("ferry");
  assert.deepEqual(results.texts("p"), ["La recherche a échoué. Réessayez."]);
  page.language.set("es");
  assert.deepEqual(results.texts("p"), ["La búsqueda no ha funcionado. Inténtalo de nuevo."]);
});

test("the count of approvals and messages on their way follow the language", async () => {
  const page = await open([MAIN], { speaks: "es-ES", approvals: { served: true, count: 3 } });
  const count = () => ["approvals", "approvals-page", "waiting"].map((id) => page.get(id).textContent);
  assert.deepEqual(count(), ["Acciones", "Aprobaciones (3)", "3 solicitudes necesitan tu aprobación"]);
  page.tell("zorro-sending", { id: "a", thread: "main", text: "Sending…", attachments: 0 });
  page.tell("zorro-sending", { id: "b", thread: "main", text: "", attachments: 2 });
  page.tell("zorro-accepted", { id: "b" });
  assert.deepEqual(page.sending(), ["Sending…", "Enviando…", "2 archivos", "Enviado"]);
  page.language.set("fr");
  assert.deepEqual(count(), ["Actions", "Approbations (3)", "3 demandes attendent votre approbation"]);
  assert.deepEqual(page.sending(), ["Sending…", "Envoi…", "2 fichiers", "Envoyé"], "the owner's words stay");
});

test("a change before the first list leaves the title of the page alone", async () => {
  const threads = Promise.withResolvers<Chat[]>();
  const page = await open([], { speaks: "es-ES", threads: threads.promise });
  page.get("title").textContent = "As it came";
  page.language.set("fr");
  assert.equal(page.get("title").textContent, "As it came");
  threads.resolve([MAIN]);
  await wait(5);
  assert.equal(page.get("title").textContent, "Discussion principale");
});

test("a page without language.js has the same English words", async () => {
  const chats = [
    MAIN,
    chat("3", "", { pinned: true, busy: true, unread: 2, last: last(5.5 * MINUTE) }),
    chat("4", "Garden", { last: last(3.5 * 60 * MINUTE) }),
  ];
  const hits = [
    { thread: "main", id: "1", role: "owner", title: "Main chat", text: "Ferry" },
    { thread: "3", id: "2", role: "zorro", title: "", text: "Ferry" },
  ];
  const said = async (speaks?: string) => {
    const page = await open(chats, {
      speaks,
      approvals: { served: true, count: 1 },
      search: () => ({ results: hits, more: true }),
    });
    await page.search("ferry");
    page.menu(1);
    const menu = page.get("sheet").texts("button");
    await page.take("delete");
    page.tell("zorro-sending", { id: "a", thread: "main", text: "", attachments: 1 });
    return {
      list: page.list(),
      menu,
      sheet: page.get("sheet").texts(),
      results: page.get("results").texts(),
      waiting: page.get("waiting").textContent,
      sending: page.sending(),
    };
  };
  const plain = await said();
  assert.deepEqual(plain, await said("en-US"));
  assert.deepEqual(plain.list, [
    "Main chat",
    "New chat",
    "Pinned",
    "Working…",
    "2",
    "2 unread",
    "5m",
    "⋯",
    "Options for New chat",
    "Garden",
    "3h",
    "⋯",
    "Options for Garden",
  ]);
  assert.equal(plain.sheet[0], "Delete “Garden”?");
  assert.equal(plain.waiting, "1 request needs your approval");
  assert.deepEqual(plain.sending, ["1 file", "Sending…"]);
});

test("language.js has every text that nav.js asks for", async () => {
  const { language } = await open([MAIN], { speaks: "en-US" });
  const keys = Array.from(
    nav.matchAll(/"((?:action|state|nav|chats?|search)\.[a-z.]+)"/g),
    ([, key]) => key!,
  );
  assert.ok(keys.length > 30);
  for (const key of keys) assert.notEqual(language.t(key), key);
});
