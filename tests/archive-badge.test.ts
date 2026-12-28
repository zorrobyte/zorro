/**
 * What is unread in archived chats: a count of its own in the menu and above the archive, and in no other count. Also
 * the title of the page, which names the open chat only when the owner asked for that. The first tests run nav.js on
 * made-up elements. The last one uses the real app in the installed Chrome, with a temporary home and a scripted model,
 * and is skipped where browser-fixture.ts says so.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { composer, fixture, heading, options } from "./browser-fixture.ts";
import { DESKTOP, PHONE, save, usable } from "./fixtures/ui-smoke.ts";

const read = (name: string) => readFileSync(new URL(`../app/public/${name}`, import.meta.url), "utf8");
const [nav, language] = [read("nav.js"), read("language.js")];

type Listener = (event: object) => void;

/** Just enough of an element for nav.js to draw the list, and for language.js to translate what is marked. */
class Element {
  [property: string]: unknown;
  readonly tag: string;
  children: Element[] = [];
  parentElement: Element | undefined;
  hidden = false;
  value = "";
  textContent: unknown = "";
  className = "";
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  classList = { contains: () => false, toggle() {} };
  constructor(tag = "div") {
    this.tag = tag;
  }
  get childElementCount() {
    return this.children.length;
  }
  append(...children: Element[]) {
    for (const child of children) child.parentElement = this;
    this.children.push(...children);
  }
  replaceChildren(...children: Element[]) {
    this.children = [];
    this.append(...children);
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  querySelector() {
    return new Element();
  }
  querySelectorAll() {
    return this.all();
  }
  before(...siblings: Element[]) {
    const parent = this.parentElement;
    if (!parent) return;
    for (const node of siblings) node.parentElement = parent;
    parent.children.splice(parent.children.indexOf(this), 0, ...siblings);
  }
  addEventListener() {}
  focus() {}
  select() {}
  showModal() {}
  all(): Element[] {
    return this.children.flatMap((child) => [child, ...child.all()]);
  }
}

interface Chat {
  id: string;
  title: string;
  unread: number;
  archived?: boolean;
}
const chat = (id: string, title: string, unread = 0, archived = false): Chat => ({
  id,
  title,
  unread,
  archived,
});
const MAIN = chat("main", "Main chat");

interface Options {
  /** What this browser remembers. */
  stored?: Record<string, string>;
  /** Whether the browser refuses to remember anything. */
  blocked?: boolean;
  /** What the browser asks for. Without it, the page has no language.js. */
  speaks?: string;
  /** Holds back the answer to the first request for the list. */
  threads?: Promise<Chat[]>;
}

async function open(chats: Chat[], { stored = {}, blocked = false, speaks, threads }: Options = {}) {
  const elements = new Map<string, Element>();
  const get = (id: string) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id)!;
  };
  // As in page.html.
  Object.assign(get("show-archived"), { textContent: "Archived chats" });
  get("show-archived").setAttribute("data-t", "chats.archived.region");
  const header = new Element();
  header.append(get("back"), new Element("strong"));

  const listeners = new Map<string, Listener[]>();
  const tell = (type: string, detail: unknown = {}) => {
    for (const listener of listeners.get(type) ?? []) listener({ type, detail });
  };
  const values = new Map(Object.entries(stored));
  const posted: { path: string; body: unknown }[] = [];
  const document = {
    title: "Zorro",
    readyState: "interactive",
    documentElement: {},
    body: new Element("body"),
    getElementById: get,
    createElement: (tag: string) => new Element(tag),
    querySelector: () => null,
    querySelectorAll: (selector: string) =>
      selector === "[data-t]"
        ? [...elements.values()]
            .flatMap((element) => [element, ...element.all()])
            .filter((element) => element.attributes.has("data-t"))
        : [],
    addEventListener() {},
  };
  const context: Record<string, unknown> = {
    document,
    navigator: { languages: [speaks], language: speaks },
    localStorage: {
      getItem(key: string) {
        if (blocked) throw new Error("Storage is blocked");
        return values.get(key) ?? null;
      },
      setItem(key: string, value: string) {
        if (blocked) throw new Error("Storage is blocked");
        values.set(key, value);
      },
    },
    CustomEvent,
    addEventListener: (type: string, listener: Listener) =>
      void listeners.set(type, [...(listeners.get(type) ?? []), listener]),
    dispatchEvent: (event: CustomEvent) => tell(event.type, event.detail),
    setInterval() {},
    setTimeout,
    clearTimeout,
    queueMicrotask,
    fetch: async () => new Response(null, { status: 404 }),
    get: async () => ({ threads: (await threads) ?? chats }),
    post: async (path: string, body: unknown) => {
      posted.push({ path, body: { ...(body as object) } });
      return Response.json({});
    },
    say: (message: string) => assert.fail(message),
    visit: (id: string) => {
      context.thread = id;
      tell("zorro-thread");
    },
    text: new Element("textarea"),
    thread: "main",
    atLatest: true,
    live: new Element(),
  };
  context.window = context;
  if (speaks) runInNewContext(language, context);
  runInNewContext(nav, context);
  await wait(5);

  const badges = () =>
    [get("show-archived"), header].flatMap((place) =>
      place.children.filter(({ className }) => className === "badge"),
    );
  return {
    get,
    badges,
    posted,
    title: () => document.title,
    visit: context.visit as (id: string) => void,
    language: () => context.zorroLanguage as { set(code: string): void },
    /** What the badges in the menu and above the archive say. */
    counts: () => badges().map(({ hidden, textContent }) => (hidden ? undefined : textContent)),
    inArchive: () => !get("archive").hidden,
    click: (id: string) => (get(id).onclick as () => void)(),
    receive: (threads: Chat[]) => tell("zorro-event", { type: "threads", threads }),
    /** Opens the menu of an archived chat, by its place in the list. */
    menu: (place: number) => (get("archived").children[place]!.children[1]!.onclick as () => void)(),
    /** Takes a choice in the sheet, which may lead to the next one. */
    async take(value: string) {
      get("sheet").returnValue = value;
      (get("sheet").onclose as () => void)();
      await wait(5);
    },
  };
}

test("archived chats have a count of their own, in the menu and above them, and are in no other", async () => {
  const page = await open([
    { ...MAIN, unread: 1 },
    chat("3", "Trips", 2),
    chat("4", "Garden", 3, true),
    chat("5", "Shed", 4, true),
    chat("6", "Attic", 0, true),
  ]);
  assert.deepEqual(page.counts(), ["7", "7"]);
  assert.deepEqual(
    page.badges().map(({ ariaLabel }) => ariaLabel),
    ["7 unread", "7 unread"],
  );
  assert.equal(page.get("show-archived").children[0]!.textContent, "Archived chats", "it keeps its name");
  assert.equal(page.title(), "(3) Zorro");
  page.click("side-chats");
  assert.deepEqual([page.get("side-unread").textContent, page.get("side-unread").hidden], ["2", false]);
  assert.deepEqual(
    page.get("archived").children.map(({ className }) => className),
    ["unread", "unread", ""],
    "the archive shows which chats it is",
  );

  page.receive([MAIN, chat("3", "Trips"), chat("4", "Garden", 120, true)]);
  assert.deepEqual(page.counts(), ["99+", "99+"]);
  assert.equal(page.badges()[0]!.ariaLabel, "120 unread");
  assert.equal(page.title(), "Zorro");
  assert.equal(page.get("side-unread").hidden, true);
});

test("without anything unread in the archive, nothing is added to the page", async () => {
  const page = await open([{ ...MAIN, unread: 1 }, chat("3", "Trips", 2), chat("4", "Garden", 0, true)]);
  page.click("show-archived");
  assert.deepEqual(page.badges(), []);
  assert.deepEqual(page.get("show-archived").children, []);
  assert.equal(page.get("show-archived").textContent, "Archived chats");
});

test("the count follows the event stream, on the same elements", async () => {
  const first = Promise.withResolvers<Chat[]>();
  const page = await open([], { threads: first.promise });
  page.receive([MAIN, chat("4", "Garden", 2, true)]);
  assert.deepEqual(page.counts(), ["2", "2"]);
  first.resolve([MAIN, chat("4", "Garden", 9, true)]);
  await wait(5);
  assert.deepEqual(page.counts(), ["2", "2"], "the first answer is older than the stream");

  const before = page.badges();
  page.receive([MAIN, chat("4", "Garden", 0, true)]);
  assert.deepEqual(page.counts(), [undefined, undefined], "read, maybe on another device");
  page.receive([MAIN, chat("4", "Garden", 5, true)]);
  assert.deepEqual(page.counts(), ["5", "5"]);
  const after = page.badges();
  assert.ok(after.length === 2 && after.every((badge, index) => badge === before[index]));

  // Restored, so what is unread in it counts with the other chats again.
  page.receive([MAIN, chat("4", "Garden", 5)]);
  assert.deepEqual([page.counts(), page.title()], [[undefined, undefined], "(5) Zorro"]);
});

test("the count stays right on the way in and back, and when chats are marked or deleted", async () => {
  const page = await open([MAIN, chat("4", "Garden", 0, true), chat("5", "Shed", 1, true)]);
  page.click("show-archived");
  assert.deepEqual([page.inArchive(), page.counts()], [true, ["1", "1"]]);
  page.click("back");
  assert.deepEqual([page.inArchive(), page.counts()], [false, ["1", "1"]]);

  page.click("show-archived");
  page.menu(0);
  await page.take("unread");
  assert.deepEqual(page.posted.splice(0), [{ path: "/threads/read", body: { id: "4", unread: true } }]);
  page.receive([MAIN, chat("4", "Garden", 1, true), chat("5", "Shed", 1, true)]);
  assert.deepEqual([page.inArchive(), page.counts()], [true, ["2", "2"]]);

  for (const [id, left] of [
    ["4", [chat("5", "Shed", 1, true)]],
    ["5", []],
  ] as const) {
    page.menu(0);
    await page.take("delete");
    await page.take("yes");
    assert.deepEqual(page.posted.splice(0), [{ path: "/threads/update", body: { id, deleted: true } }]);
    page.receive([MAIN, ...left]);
    assert.deepEqual(page.counts(), left.length ? ["1", "1"] : [undefined, undefined]);
  }
  assert.equal(page.inArchive(), false, "there is no archive to be in any more");
  assert.equal(page.get("show-archived").hidden, true);
});

test("the menu entry follows the language with a count beside it, as it does without", async () => {
  const page = await open([MAIN, chat("4", "Garden", 2, true)], { speaks: "es-ES" });
  const [words, badge] = page.get("show-archived").children;
  assert.deepEqual([words!.textContent, badge!.ariaLabel], ["Chats archivados", "2 sin leer"]);
  page.language().set("fr");
  assert.deepEqual([words!.textContent, badge!.ariaLabel], ["Discussions archivées", "2 non lus"]);
  assert.deepEqual(page.counts(), ["2", "2"]);
});

test("the title of the page names the open chat only when the owner asked for that", async () => {
  const chats = [{ ...MAIN, unread: 1 }, chat("3", "Trips", 2), chat("4", "Garden", 4, true)];
  for (const quiet of [{}, { stored: { "zorro:title-chat": "" } }, { blocked: true }]) {
    const page = await open(chats, quiet);
    page.visit("3");
    assert.equal(page.title(), "(3) Zorro", JSON.stringify(quiet));
  }

  const page = await open(chats, { stored: { "zorro:title-chat": "yes" } });
  assert.equal(page.title(), "(3) Main chat · Zorro");
  page.visit("4");
  assert.equal(page.title(), "(3) Garden · Zorro", "without what is unread in the archive");
  page.receive([MAIN, chat("3", "Trips"), chat("4", "Orchard", 0, true)]);
  assert.equal(page.title(), "Orchard · Zorro");
  page.receive([MAIN, chat("3", "Trips")]);
  assert.equal(page.title(), "Main chat · Zorro", "a deleted chat leaves the title too");
});

test("the count works by keyboard, on a desktop and on a phone", options, async (t) => {
  const { app, clean, openChat, page } = await fixture(t);
  await page.setViewportSize(DESKTOP);
  await openChat();
  const { id } = await save(app, "/threads", { title: "Garden" });
  await save(app, "/send", { thread: id, text: "When do the beans go out?" });
  await page.locator("#side-list li.unread", { hasText: "Garden" }).waitFor();
  await page.waitForFunction(() => document.title === "(1) Zorro");
  await save(app, "/threads/update", { id, archived: true });
  await page.waitForFunction(() => document.title === "Zorro");

  const inMenu = page.locator("#show-archived .badge");
  const above = page.locator("#archive .section .badge");
  const focused = (selector: string) => page.locator(`${selector}:focus`).waitFor();
  await page.locator("#list-options").focus();
  await page.keyboard.press("Enter");
  await inMenu.waitFor();
  assert.equal(await inMenu.textContent(), "1");
  await page.getByRole("button", { name: /^Archived chats\s*1 unread$/ }).waitFor();
  await usable(page, "#list-menu");
  await page.locator("#show-archived").focus();
  await page.keyboard.press("Enter");
  await focused("#back");
  await above.waitFor();
  assert.equal(await above.textContent(), "1");
  await usable(page, "#side");

  // Opening the chat reads it.
  await page.locator("#archived a", { hasText: "Garden" }).press("Enter");
  await heading(page, "Garden");
  await above.waitFor({ state: "hidden" });
  await page.goBack();
  await heading(page, "Main chat");

  await page.setViewportSize(PHONE);
  await page.getByRole("button", { name: "Chats and pages" }).click();
  await page.getByRole("button", { name: "Sidebar options" }).click();
  await page.locator("#show-archived").waitFor();
  assert.equal(await inMenu.isVisible(), false, "nothing is unread");
  await page.locator("#show-archived").click();
  const menu = page.locator('#archived button[aria-label="Options for Garden"]');
  const choose = async (name: string) => {
    await page.locator("#sheet").getByRole("button", { name, exact: true }).press("Enter");
  };
  await menu.press("Enter");
  await choose("Mark as unread");
  await above.waitFor();
  await usable(page, "#side");
  await page.locator("#back").press("Enter");
  await focused("#list-options");
  await page.keyboard.press("Enter");
  await inMenu.waitFor();
  await usable(page, "#list-menu");
  await page.locator("#show-archived").press("Enter");
  await focused("#back");

  await menu.press("Enter");
  await choose("Delete chat");
  await page.locator("#sheet h2", { hasText: "Delete “Garden”?" }).waitFor();
  await choose("Delete chat");
  await page.locator("#threads").waitFor();
  assert.equal(await page.locator("#archive").isVisible(), false);
  assert.equal(await page.locator("#show-archived").getAttribute("hidden"), "");
  assert.equal(await page.title(), "Zorro");
  await page.keyboard.press("Escape");
  await composer(page).waitFor();
  clean();
});
