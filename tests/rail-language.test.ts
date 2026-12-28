/**
 * The rail, the shortcuts and the search in the language of the interface: the real language.js, finder.js and shell.js
 * together, in the order a page loads them, on a small stand-in for the browser.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { runInNewContext } from "node:vm";

const read = (file: string) => readFileSync(join(import.meta.dirname, "../app/public", file), "utf8");
const scripts = { language: read("language.js"), finder: read("finder.js"), shell: read("shell.js") };

interface Language {
  set(code: string): void;
  t(key: string): string;
  ago(at: number): string;
  dateTime(at: number): string;
}
type Handler = (event: object) => void;

/** What has the focus. An element that leaves the page loses it, as in a browser. */
const focus: { on: Element | undefined } = { on: undefined };

class Element {
  [property: string]: unknown;
  readonly tag: string;
  id = "";
  className = "";
  hidden = false;
  open = false;
  value = "";
  href = "";
  placeholder = "";
  title = "";
  parent: Element | undefined;
  nodes: (Element | string)[] = [];
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  listeners = new Map<string, Handler[]>();
  classes = new Set<string>();
  classList = {
    add: (name: string) => void this.classes.add(name),
    contains: (name: string) => this.classes.has(name),
  };
  constructor(tag: string) {
    this.tag = tag;
  }
  get children(): Element[] {
    return this.nodes.filter((node) => node instanceof Element);
  }
  get textContent(): string {
    return this.nodes.map((node) => (typeof node === "string" ? node : node.textContent)).join("");
  }
  set textContent(text: string) {
    this.replaceChildren(text);
  }
  set innerHTML(_drawing: string) {
    this.replaceChildren();
  }
  append(...nodes: (Element | string)[]) {
    for (const node of nodes) if (node instanceof Element) node.parent = this;
    this.nodes.push(...nodes);
  }
  replaceChildren(...nodes: (Element | string)[]) {
    if (this.all().some((element) => element === focus.on)) focus.on = undefined;
    this.nodes = [];
    this.append(...nodes);
  }
  remove() {
    if (this.parent) this.parent.nodes = this.parent.nodes.filter((node) => node !== this);
  }
  all(): Element[] {
    return this.children.flatMap((child) => [child, ...child.all()]);
  }
  /** The first element inside with this class or tag. */
  find(name: string) {
    return this.all().find(({ className, tag }) => className === name || tag === name);
  }
  attachShadow() {
    const root = new Element("shadow");
    this.shadow = root;
    return root;
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, String(value));
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  addEventListener(type: string, listener: Handler) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  fire(type: string, event: object) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
  closest() {
    let at: Element | undefined = this;
    while (at && at.className !== "item") at = at.parent;
    return at ?? null;
  }
  getBoundingClientRect() {
    return { top: 10, right: 40, height: 20 };
  }
  scrollIntoView() {}
  focus() {
    focus.on = this;
  }
  click() {
    (this.onclick as Handler)({ target: this, preventDefault() {} });
  }
  showModal() {
    this.open = true;
  }
  close() {
    this.open = false;
    (this.onclose as (() => void) | undefined)?.();
  }
}

interface Options {
  /** What the browser asks for. */
  languages?: string[];
  /** What the server answers by path. An error is a lost connection, and anything else is a 404. */
  served?: Record<string, unknown>;
  address?: string;
  /** Without language.js, as on a page that does not load it. */
  helper?: boolean;
}

async function open({
  languages = ["en-US"],
  served = {},
  address = "/desk#goals",
  helper = true,
}: Options = {}) {
  focus.on = undefined;
  const body = new Element("body");
  const rail = new Element("nav");
  rail.id = "rail";
  body.append(rail);
  const listeners = new Map<string, Handler[]>();
  const went: string[] = [];
  const asked: string[] = [];
  const stored = new Map<string, string>();
  const storage = {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  };
  const dispatchEvent = (event: { type: string }) => {
    for (const listener of listeners.get(event.type) ?? []) {
      if ("stopped" in event && event.stopped) return;
      listener(event);
    }
  };
  const { pathname, search, hash, href } = new URL(address, "http://localhost");
  const context: Record<string, unknown> = {
    document: {
      hidden: false,
      readyState: "interactive",
      documentElement: {},
      body,
      getElementById: (id: string) => body.all().find((element) => element.id === id) ?? null,
      createElement: (tag: string) => new Element(tag),
      createElementNS: (_namespace: string, tag: string) => new Element(tag),
      querySelector: () => body.all().find(({ tag, open }) => tag === "dialog" && open) ?? null,
      querySelectorAll: () => [],
      addEventListener() {},
    },
    location: { pathname, search, hash, href, assign: (to: string) => void went.push(to) },
    navigator: { languages, language: languages[0], platform: "Linux x86_64" },
    localStorage: storage,
    sessionStorage: storage,
    addEventListener: (type: string, listener: Handler) =>
      void listeners.set(type, [...(listeners.get(type) ?? []), listener]),
    dispatchEvent,
    fetch: async (path: string, { method = "GET" }: { method?: string } = {}) => {
      asked.push(`${method} ${path}`);
      const name = path.split("?")[0]!;
      if (!Object.hasOwn(served, name)) return new Response(null, { status: 404 });
      if (served[name] instanceof Error) throw served[name];
      return Response.json(served[name]);
    },
    CustomEvent,
    URL,
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
  };
  context.window = context;
  const names = helper ? (["language", "finder", "shell"] as const) : (["finder", "shell"] as const);
  for (const name of names) runInNewContext(scripts[name], context);
  await sleep(10);

  const items = () => rail.all().filter(({ className }) => className === "item");
  const labelOf = (element: Element) => element.getAttribute("aria-label");
  const finder = () => {
    const root = body.children.find(({ tag }) => tag === "zorro-finder")!.shadow as Element;
    const get = (name: string) => root.all().find(({ id, tag }) => id === name || tag === name)!;
    return {
      dialog: get("dialog"),
      input: get("query"),
      buttons: root.all().filter(({ tag }) => tag === "button"),
      heading: get("heading"),
      status: get("status"),
      hits: get("hits").children,
    };
  };
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 300 && !done(); i++) await sleep(10);
    assert.ok(done(), "it never came");
  };
  return {
    body,
    rail,
    went,
    asked,
    finder,
    language: context.zorroLanguage as Language,
    tip: () => body.all().find(({ id }) => id === "tip")!,
    items,
    labels: () => items().map(labelOf),
    item: (label: string) => items().find((element) => labelOf(element) === label)!,
    current: () => items().filter((element) => element.getAttribute("aria-current")),
    /** Opens the shortcuts from the rail: the last item. */
    shortcuts: () => {
      items().at(-1)!.click();
      const dialog = body.all().find(({ id }) => id === "shortcuts")!;
      const buttons = dialog.children.filter(({ tag }) => tag === "button");
      return {
        dialog,
        buttons,
        heading: () => dialog.find("h2")!.textContent,
        lines: () => buttons.map(({ children }) => children.map(({ textContent }) => textContent)),
      };
    },
    /** Presses a key together with Ctrl. */
    press: (key: string) => {
      const event = {
        type: "keydown",
        key,
        ctrlKey: true,
        metaKey: false,
        shiftKey: false,
        altKey: false,
        stopped: false,
        preventDefault() {},
        stopImmediatePropagation(): void {
          event.stopped = true;
        },
      };
      dispatchEvent(event);
    },
    /** Opens the search and waits for the recent chats. */
    recent: async () => {
      (context.zorroSearch as () => void)();
      await until(() => finder().heading.textContent !== "");
      await sleep(10);
    },
    /** Types a search and waits for what it finds. */
    search: async (query: string) => {
      const { input, heading } = finder();
      const before = heading.textContent;
      input.value = query;
      (input.oninput as () => void)();
      await until(() => heading.textContent !== before);
    },
  };
}

const MINUTE = 60_000;
const at = Date.now() - 5 * MINUTE - 5_000;
const railServed = {
  "/intelligence": {},
  "/goals": { goals: [] },
  "/gallery": {},
  "/spaces": {},
  "/spaces/list": {
    spaces: [
      { id: "1", title: "Garden", icon: "🌱" },
      // The owner's own words, which happen to be some of the interface.
      { id: "2", title: "Settings", icon: "gear" },
      { id: "3", title: "", icon: "" },
    ],
  },
};
const finderServed: Record<string, unknown> = {
  "/threads": {
    threads: [
      { id: "7", title: "", last: { role: "owner", text: "Which ferry?", at } },
      { id: "8", title: "Ferry plans" },
    ],
  },
  "/search": {
    results: [
      { thread: "7", id: "1", title: "", role: "owner", text: "Which ferry?", at },
      {
        thread: "9",
        id: "2",
        title: "Search {title}",
        role: "zorro",
        text: "The ferry at noon.",
        at: at - MINUTE,
      },
    ],
  },
  "/goals": { goals: [{ id: "g", title: "Sail", status: "active", next: "Take the ferry", notes: [] }] },
  "/library/search": { items: [{ id: "f", title: "Ferry times", type: "pdf", at }] },
  "/gallery": {},
};

/** Spaces that do not break are as good as others here. */
const plain = (text: string | null | undefined) => (text ?? "").replace(/\s/g, " ");
/** What a hit says: its badge, title and text. */
const says = (hit: Element) => ["badge", "title", "text"].map((name) => plain(hit.find(name)?.textContent));

test("the rail is in the language of the browser, and the owner's names stay as they are", async () => {
  const page = await open({ languages: ["fr-CA"], served: railServed });
  assert.deepEqual(page.labels(), [
    "Zorro",
    "Discussion",
    "Rechercher",
    "Fil",
    "Idées",
    "Objectifs",
    "Bibliothèque",
    "Garden",
    "Settings",
    "Espace sans titre",
    "Ajouter un espace",
    "Réglages",
    "Raccourcis",
  ]);
  const signs = ["Garden", "Settings", "Espace sans titre"].map((label) => page.item(label).textContent);
  assert.deepEqual(signs, ["🌱", "S", "E"]);
});

test("another language renames the rail in place: links, focus, tooltip and the saved name survive", async () => {
  const served = { ...railServed, "/preferences/state": { name: "Nova" } };
  const page = await open({ served });
  const before = page.items();
  const state = () => page.items().map(({ href, hidden }) => ({ href, hidden }));
  const links = state();
  const goals = page.item("Goals");
  assert.deepEqual(page.current(), [goals]);
  goals.focus();
  page.rail.fire("pointerover", { target: goals, pointerType: "mouse" });
  assert.equal(page.tip().textContent, "Goals");
  const { length } = page.asked;

  page.language.set("es");
  assert.deepEqual(page.labels(), [
    "Nova",
    "Chat",
    "Buscar",
    "Novedades",
    "Ideas",
    "Objetivos",
    "Biblioteca",
    "Garden",
    "Settings",
    "Espacio sin título",
    "Añadir un espacio",
    "Ajustes",
    "Atajos",
  ]);
  assert.ok(
    page.items().every((element, index) => element === before[index]),
    "the same elements",
  );
  assert.deepEqual(state(), links);
  assert.deepEqual(page.current(), [goals]);
  assert.equal(focus.on, goals);
  assert.deepEqual([page.tip().textContent, page.tip().hidden], ["Objetivos", false]);
  assert.equal(page.asked.length, length, "nothing is asked again");

  page.rail.fire("pointerleave", {});
  page.language.set("fr");
  assert.equal(page.tip().hidden, true, "a tooltip that was gone stays away");
});

test("the shortcuts and the names of their keys follow the language, also while they are open", async () => {
  const page = await open({ languages: ["fr"], served: { "/help": {} } });
  const { buttons, dialog, heading, lines } = page.shortcuts();
  assert.equal(heading(), "Raccourcis");
  assert.deepEqual(lines().slice(0, 3), [
    ["Rechercher", "Ctrl+K"],
    ["Nouvelle discussion", "Ctrl+Maj+O"],
    ["Réglages", "Ctrl+,"],
  ]);
  assert.equal(lines().length, 4);
  assert.doesNotMatch(lines()[3]![0]!, /nav\.help/, "a text that is missing is not shown as its key");

  buttons[2]!.focus();
  page.language.set("es");
  assert.equal(heading(), "Atajos");
  assert.deepEqual(lines().slice(0, 3), [
    ["Buscar", "Ctrl+K"],
    ["Nuevo chat", "Ctrl+Mayús+O"],
    ["Ajustes", "Ctrl+,"],
  ]);
  assert.deepEqual([dialog.open, focus.on === buttons[2]], [true, true]);

  buttons[2]!.click();
  assert.equal(dialog.open, false);
  page.press(",");
  assert.deepEqual(page.went, ["/desk#settings", "/desk#settings"], "the keys themselves are the same");
  page.press("k");
  assert.equal(page.finder().dialog.open, true);
});

test("the search and what it finds are in the language of the interface", async () => {
  const page = await open({ languages: ["fr"], served: finderServed });
  await page.recent();
  const { buttons, dialog, heading, input, status } = page.finder();
  assert.equal(dialog.getAttribute("aria-label"), "Rechercher");
  assert.equal(input.getAttribute("aria-label"), "Rechercher partout");
  assert.equal(plain(input.placeholder), "Rechercher : discussions, objectifs et fichiers");
  assert.deepEqual(
    buttons.map((button) => [button.textContent, button.getAttribute("aria-label")]),
    [
      ["Effacer", "Effacer la recherche"],
      ["Fermer", null],
    ],
  );
  assert.equal(heading.textContent, "Discussions récentes");
  assert.match(status.textContent, /Entrée pour ouvrir/);
  assert.deepEqual(page.finder().hits.map(says), [
    ["Discussion", "Nouvelle discussion", "Vous : Which ferry?"],
    ["Discussion", "Ferry plans", "Rien pour l’instant"],
  ]);
  const time = page.finder().hits[0]!.find("time")!;
  assert.match(time.textContent, /^il y a 5/);
  assert.deepEqual([time.textContent, time.title], [page.language.ago(at), page.language.dateTime(at)]);

  await page.search("ferry");
  assert.equal(heading.textContent, "Résultats");
  assert.equal(status.textContent, "5 résultats");
  assert.deepEqual(page.finder().hits.map(says), [
    ["Fichier", "Ferry times", "pdf"],
    ["Discussion", "Ferry plans", "Rien pour l’instant"],
    ["Message", "Vous dans Nouvelle discussion", "Which ferry?"],
    ["Message", "Zorro dans Search {title}", "The ferry at noon."],
    ["Objectif", "Sail", "Take the ferry"],
  ]);
});

test("a source that fails is named in the language of the interface", async () => {
  const page = await open({ languages: ["es"], served: { ...finderServed, "/goals": new Error("offline") } });
  await page.recent();
  await page.search("ferry");
  assert.equal(page.finder().status.textContent, "4 resultados · No se ha podido buscar en objetivos.");
});

test("another language rewrites the results in place: the search, the chosen hit, links and focus survive", async () => {
  const page = await open({ served: finderServed });
  await page.recent();
  await page.search("ferry");
  const { heading, hits, input, status } = page.finder();
  const hrefs = hits.map(({ href }) => href);
  for (let i = 0; i < 2; i++) (input.onkeydown as Handler)({ key: "ArrowDown", preventDefault() {} });
  assert.equal(focus.on, input);
  const { length } = page.asked;

  page.language.set("es");
  assert.deepEqual([heading.textContent, status.textContent], ["Resultados", "5 resultados"]);
  assert.equal(input.placeholder, "Buscar en chats, objetivos y archivos");
  const after = page.finder().hits;
  assert.ok(
    after.every((hit, index) => hit === hits[index]) && after.length === hits.length,
    "the same links",
  );
  assert.deepEqual(
    after.map(({ href }) => href),
    hrefs,
  );
  assert.deepEqual(says(after[2]!), ["Mensaje", "Tú en Nuevo chat", "Which ferry?"]);
  assert.equal(after[2]!.find("mark")!.textContent, "ferry");
  assert.match(after[2]!.find("time")!.textContent, /^hace 5/);
  assert.deepEqual([input.value, focus.on === input], ["ferry", true]);
  assert.equal(input.getAttribute("aria-activedescendant"), "hit-2");
  assert.deepEqual(after.map((hit) => hit.getAttribute("aria-selected")).indexOf("true"), 2);
  assert.equal(page.asked.length, length, "nothing is searched again");

  // Also a link that has the focus itself, after it was opened in another tab.
  after[1]!.focus();
  page.language.set("fr");
  assert.equal(focus.on, after[1]);

  (input.onkeydown as Handler)({ key: "Enter", preventDefault() {} });
  assert.deepEqual(page.went, ["/#thread/7/message/1"]);
});

test("without language.js everything is in the English it always had", async () => {
  const goals = [{ id: "g", title: "Sail", status: "done", next: "Take the ferry", notes: [] }];
  const served = { ...railServed, ...finderServed, "/goals": { goals }, "/help": {} };
  const page = await open({ languages: ["fr"], served, helper: false });
  assert.equal(page.language, undefined);
  assert.deepEqual(page.labels(), [
    "Zorro",
    "Chat",
    "Search",
    "Feed",
    "Ideas",
    "Goals",
    "Library",
    "Garden",
    "Settings",
    "Untitled space",
    "Add a space",
    "Settings",
    "Shortcuts",
  ]);
  const { dialog, heading, lines } = page.shortcuts();
  assert.equal(heading(), "Shortcuts");
  assert.deepEqual(lines(), [
    ["Search", "Ctrl+K"],
    ["New chat", "Ctrl+Shift+O"],
    ["Settings", "Ctrl+,"],
    ["Help & support"],
  ]);
  dialog.close();

  await page.recent();
  const finder = page.finder();
  assert.equal(finder.input.placeholder, "Search chats, goals, files, and spaces");
  assert.equal(finder.input.getAttribute("aria-label"), "Search everything");
  assert.equal(finder.heading.textContent, "Recent chats");
  assert.equal(finder.status.textContent, "Type to search. ↑ ↓ to choose, Enter to open.");
  assert.deepEqual(finder.hits.map(says), [
    ["Chat", "New chat", "You: Which ferry?"],
    ["Chat", "Ferry plans", "Nothing yet"],
  ]);
  const time = finder.hits[0]!.find("time")!;
  assert.deepEqual([time.textContent, time.title], ["5m ago", new Date(at).toLocaleString()]);
  await page.search("ferry");
  assert.equal(finder.status.textContent, "5 results");
  assert.deepEqual(page.finder().hits.map(says), [
    ["File", "Ferry times", "pdf"],
    ["Chat", "Ferry plans", "Nothing yet"],
    ["Message", "You in New chat", "Which ferry?"],
    ["Message", "Zorro in Search {title}", "The ferry at noon."],
    ["Goal", "Sail", "Done · Take the ferry"],
  ]);
});

test("the English in the scripts is the English of language.js", async () => {
  const { language } = await open();
  const pairs = [scripts.finder, scripts.shell].flatMap((script) =>
    Array.from(
      script.matchAll(/"([a-z]+(?:\.[a-z]+)+)", "([^"]+)"/g),
      ([, key, english]) => [key!, english!] as const,
    ),
  );
  assert.ok(pairs.length > 30, String(pairs.length));
  for (const [key, english] of pairs) {
    const text = language.t(key);
    // A text that language.js does not have comes back as its key, and the script's own English is shown.
    if (text !== key) assert.equal(text, english, key);
  }
  for (const name of ["chats", "goals", "files", "spaces"])
    assert.equal(language.t(`search.source.${name}`), name);
});
