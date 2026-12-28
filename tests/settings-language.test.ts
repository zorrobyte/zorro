/**
 * The language in the settings window: settings.js with the real language.js, on a small stand-in for the browser. Tabs of
 * one browser share their storage.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const read = (name: string) => readFileSync(join(import.meta.dirname, "../app/public", name), "utf8");
const settingsScript = read("settings.js");
const languageScript = read("language.js");
const appearanceScript = read("appearance.js");

interface Happening {
  type: string;
  target?: Element;
  stopped?: boolean;
  [property: string]: unknown;
}

/** Just enough of an element: a tree, attributes and events that bubble. */
class Element {
  [property: string]: unknown;
  readonly tagName: string;
  readonly focused: (element: Element) => void;
  parent: Element | undefined;
  children: Element[] = [];
  own = "";
  id = "";
  className = "";
  hidden = false;
  open = false;
  scrollTop = 0;
  scrollHeight = 0;
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  listeners: [string, (event: Happening) => unknown][] = [];

  constructor(tag: string, focused: (element: Element) => void) {
    this.tagName = tag.toUpperCase();
    this.focused = focused;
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
      const child = typeof kid === "string" ? new Element("#text", this.focused) : kid;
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
    this.attributes.set(name, String(value));
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  addEventListener(type: string, listener: (event: Happening) => unknown) {
    this.listeners.push([type, listener]);
  }
  /** Settles when every handler has. */
  async fire(type: string, more: Record<string, unknown> = {}) {
    const event: Happening = { type, target: this, ...more, preventDefault() {} };
    event.stopPropagation = () => {
      event.stopped = true;
    };
    const results: unknown[] = [];
    for (let node: Element | undefined = this; node && !event.stopped; node = node.parent) {
      const handler = node[`on${type}`];
      if (typeof handler === "function") results.push(handler.call(node, event));
      for (const [wanted, listener] of node.listeners) if (wanted === type) results.push(listener(event));
    }
    await Promise.all(results);
  }
  focus() {
    this.focused(this);
  }
  scrollIntoView() {}
  showModal() {
    this.open = true;
  }
  close() {
    this.open = false;
    void this.fire("close");
  }
  all(test: (element: Element) => boolean): Element[] {
    return this.children.flatMap((child) => [...(test(child) ? [child] : []), ...child.all(test)]);
  }
}

interface Language {
  choices: Record<string, string>;
  get(): string;
  set(code: string): void;
  t(key: string, vars?: Record<string, string | number>): string;
}
interface Options {
  stored?: Map<string, string>;
  /** What the browser asks for. */
  languages?: string[];
  /** Instead of language.js. An empty one is a page that does not load it. */
  source?: string;
  answers?: Record<string, unknown>;
}

const preferences = {
  name: "Zorro",
  persona: "Be brief.",
  model: "local/small",
  thinking: "low",
  warnings: [],
  models: [{ id: "local/small", provider: "local", name: "Small", levels: ["low"] }],
};

function open(options: Options = {}) {
  const { stored = new Map<string, string>(), languages = ["en-US"], source = languageScript } = options;
  const answers: Record<string, unknown> = { "/preferences/state": preferences, ...options.answers };
  let focused: Element | undefined;
  const make = (tag: string): Element =>
    new Element(tag, (element) => {
      if (html.contains(element)) focused = element; // nothing outside the page can have it
    });
  const html: Element = make("html");
  const [head, body] = [make("head"), make("body")];
  html.append(head, body);
  // appearance.js sets the text size on it.
  Object.assign(html.style, { setProperty() {} });
  const document = {
    documentElement: html,
    head,
    body,
    hidden: false,
    readyState: "complete",
    // An element that was taken out of the page has lost the focus.
    get activeElement() {
      return html.contains(focused) ? focused : body;
    },
    createElement: make,
    getElementById: (id: string) => html.all((element) => element.id === id)[0] ?? null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
  };
  const listeners: [string, (event: unknown) => unknown][] = [];
  const working: unknown[] = [];
  const dispatch = (event: { type: string }) => {
    for (const [type, listener] of listeners) if (type === event.type) working.push(listener(event));
  };
  /** What the window's own listeners still do. */
  const settle = async () => {
    while (working.length) await Promise.all(working.splice(0));
  };
  const requests: string[] = [];
  const context: Record<string, unknown> = {
    document,
    CustomEvent,
    navigator: { language: languages[0], languages, platform: "Linux" },
    location: { protocol: "http:", assign() {} },
    localStorage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
    },
    addEventListener: (type: string, listener: (event: unknown) => unknown) =>
      void listeners.push([type, listener]),
    dispatchEvent: dispatch,
    matchMedia: () => ({ matches: false }),
    confirm: () => true,
    fetch: async (path: string, init?: { method?: string }) => {
      requests.push(`${init?.method ?? "GET"} ${path}`);
      return Object.hasOwn(answers, path)
        ? Response.json(answers[path])
        : new Response("Not found", { status: 404 });
    },
  };
  context.window = context;
  for (const script of [source, appearanceScript, settingsScript]) runInNewContext(script, context);

  const dialog = () => document.getElementById("zorro-settings")!;
  const byClass = (name: string) => dialog().all((element) => element.className.split(" ").includes(name));
  const content = () => byClass("zs-body")[0]!;
  const rows = () => content().all((element) => element.className.split(" ").includes("zs-row"));
  const labelOf = (row: Element) => row.all(({ tagName }) => tagName === "B")[0]!.textContent;
  const row = (label: string) => {
    const found = rows().find((element) => labelOf(element) === label);
    assert.ok(found, `There is no setting ${label} in: ${content().textContent}`);
    return found;
  };
  return {
    html,
    stored,
    requests,
    content,
    row,
    labels: () => rows().map(labelOf),
    /** The labels of the languages that have the mark: for the eye, and for a screen reader. */
    marked: () => {
      const seen = rows().filter((element) => element.textContent.includes("✓"));
      const told = rows().filter((element) => element.getAttribute("aria-current") === "true");
      assert.deepEqual(seen, told);
      return told.map(labelOf);
    },
    language: context.zorroLanguage as Language,
    settings: context.zorroSettings as (route?: string) => Promise<void>,
    click: async (label: string) => {
      const button = row(label);
      button.focus(); // as the keyboard has it
      await button.fire("click");
      await settle();
    },
    /** Something that happens to the whole tab. */
    tell: async (type: string) => {
      dispatch({ type });
      await settle();
    },
    settle,
    dialog,
    active: () => document.activeElement!,
    title: () => document.getElementById("zorro-settings-title")!.textContent,
    status: () => byClass("zs-status")[0]!.textContent,
    back: () => byClass("zs-back")[0]!,
    closeButton: () => byClass("zs-close")[0]!,
    categories: () => byClass("zs-list")[0]!.children.map((button) => button.textContent),
    results: () => byClass("zs-list")[1]!,
    searchBox: () => dialog().all(({ type }) => type === "search")[0]!,
  };
}
type Page = ReturnType<typeof open>;

async function search(page: Page, words: string) {
  page.searchBox().value = words;
  await page.searchBox().fire("input");
  return page.results().textContent;
}

test("General shows the language in use and opens the list of all, with a mark at the choice", async () => {
  const page = open();
  await page.settings();
  assert.match(page.row("Interface language").textContent, /Follow this browser · English/);
  assert.doesNotMatch(page.row("Interface language").textContent, /Unavailable/);
  await page.click("Interface language");
  assert.equal(page.title(), "Interface language");
  assert.equal(page.back().getAttribute("aria-label"), "Back to General");
  assert.deepEqual(page.labels(), ["Follow this browser", "English", "Español", "Français"]);
  assert.deepEqual(page.marked(), ["Follow this browser"]);
});

test("the list says how much of Zorro a language covers", async () => {
  const page = open();
  await page.settings("general/language");
  assert.match(page.content().textContent, /Some pages are only in English/);
  assert.match(page.row("English").textContent, /Every page/);
  for (const [label, name] of [
    ["Español", "Spanish"],
    ["Français", "French"],
  ] as const) {
    const { textContent } = page.row(label);
    assert.match(textContent, new RegExp(`${name} · Core interface: navigation, chat and main settings`));
    assert.doesNotMatch(textContent, /Every page/);
  }
});

test("the list is a named group of native buttons, and each name is marked with its language", async () => {
  const page = open();
  await page.settings("general/language");
  const group = page.content().all((element) => element.getAttribute("role") === "group")[0]!;
  assert.equal(group.getAttribute("aria-labelledby"), "zorro-settings-title");
  assert.equal(group.children.length, 4);
  for (const button of group.children) {
    // Tab reaches them, and Enter and Space press them, without any script.
    assert.deepEqual([button.tagName, button.type], ["BUTTON", "button"]);
    assert.ok(button.tabIndex === undefined && !button.disabled);
    for (const mark of button.all(({ own }) => own === "✓"))
      assert.equal(mark.getAttribute("aria-hidden"), "true", "aria-current says it");
  }
  const spoken = group.children.map((button) => button.all(({ tagName }) => tagName === "B")[0]!.lang);
  assert.deepEqual(spoken, [undefined, "en", "es", "fr"]);
});

test("a choice shows at once, keeps the keyboard where it was, and is kept for the next page", async () => {
  const page = open();
  await page.settings();
  await page.click("Interface language");
  await page.click("Español");
  assert.equal(page.stored.get("zorro.language"), "es");
  assert.equal(page.html.lang, "es");
  assert.deepEqual(page.marked(), ["Español"]);
  assert.equal(page.active(), page.row("Español"));
  assert.equal(page.title(), "Idioma de la interfaz");
  assert.equal(page.status(), "Guardado.");
  assert.equal(page.back().getAttribute("aria-label"), "Volver a General");
  assert.equal(page.closeButton().getAttribute("aria-label"), "Cerrar los ajustes");
  assert.equal(page.searchBox().placeholder, "Buscar en los ajustes");
  assert.equal(page.searchBox().getAttribute("aria-label"), "Buscar en los ajustes");
  assert.ok(page.categories().includes("Permisos") && page.categories().includes("Ayuda"));

  // Escape goes back to the row that led here, although its name has changed meanwhile.
  await page.dialog().fire("keydown", { key: "Escape" });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(page.title(), "General");
  assert.equal(page.active(), page.row("Idioma de la interfaz"));
  assert.match(page.row("Idioma de la interfaz").textContent, /Español/);
  assert.match(page.row("Idioma de la voz").textContent, /Sigue el de tu navegador: en-US/);
  const theme = page.row("Tema").all(({ tagName }) => tagName === "SELECT")[0]!;
  assert.deepEqual(
    theme.children.map(({ value, textContent }) => [value, textContent]),
    [
      ["dark", "Oscuro"],
      ["light", "Claro"],
      ["system", "Igual que este dispositivo"],
    ],
  );
  assert.ok(
    page.requests.every((request) => request === "GET /preferences/state"),
    "the language is a matter of this browser",
  );

  const next = open({ stored: page.stored });
  await next.settings("general/language");
  assert.equal(next.title(), "Idioma de la interfaz");
  assert.deepEqual(next.marked(), ["Español"]);
});

test("following the browser again is a choice like the others", async () => {
  const page = open({ stored: new Map([["zorro.language", "es"]]), languages: ["fr-CA"] });
  await page.settings("general/language");
  await page.click("Igual que este navegador");
  assert.equal(page.language.get(), "");
  assert.equal(page.title(), "Langue de l’interface");
  assert.deepEqual(page.marked(), ["Comme ce navigateur"]);
  assert.equal(page.active(), page.row("Comme ce navigateur"));

  // The shown language stays the same here, so nothing announces the change. The mark moves all the same.
  await page.click("Français");
  assert.equal(page.language.get(), "fr");
  assert.deepEqual(page.marked(), ["Français"]);
  assert.equal(page.active(), page.row("Français"));
});

test("a change in another tab reaches an open window and leaves the focus on its row", async () => {
  const stored = new Map<string, string>();
  const [here, there] = [open({ stored }), open({ stored })];
  await there.settings();
  there.row("Keyboard shortcuts").focus();
  await here.settings("general/language");
  await here.click("Français");
  assert.equal(there.closeButton().getAttribute("aria-label"), "Close settings");
  await there.tell("storage");
  assert.equal(there.closeButton().getAttribute("aria-label"), "Fermer les réglages");
  assert.match(there.row("Langue de l’interface").textContent, /Français/);
  assert.equal(there.active(), there.row("Raccourcis clavier"));

  // On the list itself, the mark follows.
  await there.settings("general/language");
  await here.click("Español");
  await there.tell("storage");
  assert.deepEqual(there.marked(), ["Español"]);

  // A window that was never opened, or is closed, has nothing to draw.
  const idle = open({ stored });
  here.language.set("fr");
  await idle.tell("storage");
  assert.equal(idle.dialog(), null);
  await there.closeButton().fire("click");
  await there.tell("storage");
  assert.equal(there.content().textContent, "");
  await there.settings();
  assert.ok(there.row("Thème"));
});

test("a change in another tab does not lose what is being typed", async () => {
  const stored = new Map<string, string>();
  const page = open({ stored });
  await page.settings("general/name");
  const input = page.content().all(({ tagName }) => tagName === "INPUT")[0]!;
  input.value = "Diego";
  stored.set("zorro.language", "es");
  await page.tell("storage");
  assert.equal(page.content().all(({ tagName }) => tagName === "INPUT")[0], input);
  assert.equal(input.value, "Diego");
  assert.equal(page.back().getAttribute("aria-label"), "Volver a General");
});

test("a name that is not Zorro’s own is never translated", async () => {
  const grant = { id: "p1", kind: "calendar_create", connector: "local", active: true };
  const permissions = ["Notifications", "Theme"].map((scope) => ({ ...grant, scope }));
  const page = open({
    stored: new Map([["zorro.language", "fr"]]),
    answers: { "/actions": { permissions, capabilities: [], settings: {} } },
  });
  await page.settings("permissions/grants");
  assert.deepEqual(page.labels(), ["Notifications", "Theme"]);
});

test("search finds a setting by its name in both languages", async () => {
  const page = open({ stored: new Map([["zorro.language", "es"]]) });
  await page.settings();
  for (const words of ["tema", "theme"]) assert.match(await search(page, words), /Tema.*General/, words);
  assert.match(await search(page, "reducir"), /1 encontrado .*Reducir movimiento/);
  assert.match(await search(page, "zzz"), /No se han encontrado ajustes/);
  await search(page, "français");
  await page.results().children[1]!.fire("click");
  assert.match(page.row("Idioma de la interfaz").className, /zs-found/);

  // The results follow a change too.
  page.language.set("fr");
  await page.settle();
  assert.match(page.results().textContent, /Langue de l’interface/);
});

test("in English every name is the same as without language.js, which leaves the choice unavailable", async () => {
  const [page, plain] = [open(), open({ source: "" })];
  assert.equal(plain.language, undefined);
  await plain.settings("general/language");
  assert.match(plain.row("Interface language").textContent, /only in English.*Unavailable/);
  assert.equal(plain.content().all(({ tagName }) => tagName === "BUTTON").length, 0);

  const names = async ({ settings, dialog, labels, categories, title, row }: Page) => {
    const seen: unknown[] = [];
    for (const route of ["general", "shortcuts", "help", "logout", "wallet"]) {
      await settings(route);
      const told = dialog().all((element) => element.getAttribute("aria-label") !== null);
      seen.push(
        title(),
        labels(),
        told.map((element) => element.getAttribute("aria-label")),
      );
    }
    await settings("general");
    seen.push(categories(), row("Theme").textContent, row("Speech language").textContent);
    return seen;
  };
  assert.deepEqual(await names(page), await names(plain));
  assert.ok(page.categories().includes("Help & support"));
});

test("a text that the catalog does not have stays in English", async () => {
  const entry = '"settings.theme": [';
  assert.ok(languageScript.includes(entry));
  const page = open({
    source: languageScript.replace(entry, '"settings.gone": ['),
    stored: new Map([["zorro.language", "es"]]),
  });
  await page.settings();
  assert.ok(page.row("Theme") && page.row("Tamaño del texto"));
});

test("every text that the window asks for is in the catalog, with the same English words", () => {
  const { language } = open();
  const keys: Record<string, string> = runInNewContext(
    `(${/const KEYS = (\{[\s\S]*?\n {2}\});/.exec(settingsScript)![1]!})`,
  );
  assert.ok(Object.keys(keys).length > 40);
  for (const [english, key] of Object.entries(keys)) assert.notEqual(language.t(key), key, english);
  // These are longer or shorter here, and keep their English name.
  const other = Object.entries(keys).filter(([english, key]) => language.t(key) !== english);
  assert.deepEqual(other.map(([english]) => english).sort(), [
    "Categories",
    "Help & support",
    "Search results",
  ]);
});

test("forgetting the choices of this browser forgets the language", async () => {
  const page = open({ stored: new Map([["zorro.language", "es"]]) });
  await page.settings("devices");
  const reset = page.row("Choices kept in this browser").all(({ tagName }) => tagName === "BUTTON")[0]!;
  await reset.fire("click");
  await page.settle();
  assert.equal(page.language.get(), "");
  assert.equal(page.title(), "Devices");
});
