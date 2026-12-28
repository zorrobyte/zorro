/**
 * The chat list beside the conversation. The first tests run nav.js on made-up elements. The last ones use the real app
 * in the installed Chrome, with a temporary home and a scripted model, and are skipped where browser-fixture.ts says so.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import type { Page } from "playwright-core";
import { bubble, composer, fixture, heading, options, send } from "./browser-fixture.ts";
import { DESKTOP, PHONE, save, usable } from "./fixtures/ui-smoke.ts";

const nav = readFileSync(new URL("../app/public/nav.js", import.meta.url), "utf8");

type Listener = (event: object) => void;

/** Just enough of an element for nav.js to draw the list. */
class Element {
  [property: string]: unknown;
  readonly tag: string;
  children: Element[] = [];
  hidden = false;
  value = "";
  textContent: unknown = "";
  className = "";
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  listeners = new Map<string, Listener[]>();
  styles = new Map<string, string>();
  style = { setProperty: (name: string, value: string) => void this.styles.set(name, value) };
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
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  addEventListener(type: string, listener: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  tell(type: string, event: object = {}) {
    for (const listener of this.listeners.get(type) ?? []) listener({ preventDefault() {}, ...event });
  }
  click() {
    return (this.onclick as () => unknown)();
  }
  querySelector() {
    return new Element();
  }
  remove() {}
  before() {}
  focus() {}
  setPointerCapture() {}
  all(): Element[] {
    return this.children.flatMap((child) => [child, ...child.all()]);
  }
}

interface Chat {
  id: string;
  title: string;
  unread: number;
  archived?: boolean;
  pinned?: boolean;
  busy?: boolean;
  last?: { role: "owner" | "zorro"; text: string; at?: number };
}
const chat = (id: string, title: string, more: Partial<Chat> = {}): Chat => ({
  id,
  title,
  unread: 0,
  ...more,
});
const MAIN = chat("main", "Main chat");

function storage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
}

/** What the server answers, where a test does not want the usual. A promise holds the answer back. */
interface Answers {
  /** To the first request for the list. */
  threads?: Promise<Chat[]>;
  /** The id of a new chat. */
  id?: Promise<string>;
  /** Messages a search finds. */
  results?: object[];
}

/** Runs nav.js with these chats, in a browser that remembers what is in `localStorage`. */
async function list(threads: Chat[], localStorage: object = storage(), answers: Answers = {}) {
  const elements = new Map<string, Element>();
  const get = (id: string) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id)!;
  };
  const listeners = new Map<string, Listener[]>();
  const visited: string[] = [];
  let tick = () => {};
  const lists = ["main-chat", "side-list", "archived"];
  const everything = () => lists.flatMap((id) => get(id).all());
  const tell = (type: string, detail: object = {}) => {
    for (const listener of listeners.get(type) ?? []) listener({ detail });
  };
  const context: Record<string, unknown> = {
    document: {
      body: new Element("body"),
      getElementById: get,
      createElement: (tag: string) => new Element(tag),
      querySelector: () => null,
      querySelectorAll: (selector: string) =>
        selector === "#chats .when" ? everything().filter(({ className }) => className === "when") : [],
      addEventListener() {},
    },
    window: {
      addEventListener: (type: string, listener: Listener) =>
        void listeners.set(type, [...(listeners.get(type) ?? []), listener]),
    },
    localStorage,
    setInterval: (run: () => void) => {
      tick = run;
    },
    setTimeout,
    clearTimeout,
    queueMicrotask,
    fetch: async () => new Response(null, { status: 404 }),
    // Copies, as over the network: nav.js adds a new chat to the list it has.
    get: async (path: string) =>
      path === "/threads"
        ? { threads: [...((await answers.threads) ?? threads)] }
        : { results: answers.results ?? [], more: false },
    post: async () => Response.json({ id: (await answers.id) ?? "9" }),
    say: (message: string) => assert.fail(message),
    // As the page does it: another chat is open, and everyone hears of it.
    visit: (id: string) => {
      visited.push(id);
      context.thread = id;
      tell("zorro-thread");
    },
    text: new Element("textarea"),
    thread: "main",
    // The end of the conversation, where messages on their way go when a chat opens.
    atLatest: true,
    live: new Element(),
  };
  runInNewContext(nav, context);
  await wait(5);
  const part = (row: Element, match: (element: Element) => boolean) => row.all().find(match)?.textContent;
  return {
    get,
    visited,
    tick: () => tick(),
    names: (id: string) => get(id).children.map((row) => part(row, ({ tag }) => tag === "b")),
    /** Where the links of all chats lead, and those of the chats marked as open. */
    links: () => everything().flatMap(({ tag, href }) => (tag === "a" ? [href] : [])),
    open: () =>
      everything().flatMap((element) => (element.getAttribute("aria-current") ? [element.href] : [])),
    of: (id: string, className: string) =>
      get(id).children.map((row) => part(row, (element) => element.className === className)),
    /** Which of the two views shows. */
    shown: () => ["threads", "archive"].filter((id) => !get(id).hidden),
    receive: (chats: Chat[]) => tell("zorro-event", { type: "threads", threads: [...chats] }),
  };
}

test("a chat is its title, and says the rest to screen readers or when it is pointed at", async () => {
  const minute = 60_000;
  const last = (age: number) => ({ role: "zorro" as const, text: "Fine", at: Date.now() - age });
  const page = await list([
    chat("3", "Trips", { pinned: true, unread: 120, last: last(5.5 * minute) }),
    { ...MAIN, last: last(1_000) },
    chat("4", "", { busy: true, last: { ...last(3.5 * 60 * minute), role: "owner" } }),
    chat("5", "Garden", { last: last(2.5 * 24 * 60 * minute) }),
    chat("6", "Old", { archived: true, last: last(minute) }),
    chat("7", "Empty"),
  ]);
  assert.deepEqual(page.names("main-chat"), ["Main chat"]);
  assert.deepEqual(page.names("side-list"), ["Trips", "New chat", "Garden", "Empty"]);
  assert.deepEqual(page.of("main-chat", "when"), [undefined], "the main chat is only its title");
  assert.deepEqual(page.of("side-list", "when"), ["5m", "3h", "2d", undefined]);
  assert.deepEqual(page.of("side-list", "badge spoken"), ["99+", undefined, undefined, undefined]);
  assert.deepEqual(page.of("side-list", "spoken"), ["Pinned", "Working…", undefined, undefined]);
  const words = ["main-chat", "side-list"].flatMap((id) =>
    page
      .get(id)
      .all()
      .map(({ textContent }) => textContent),
  );
  assert.equal(words.includes("Fine"), false, "no words of a message");

  // Every side chat has a menu. That of the main chat is in the header.
  const menus = (id: string) =>
    page.get(id).children.map((row) => row.children[1]?.getAttribute("aria-label"));
  assert.deepEqual(menus("main-chat"), [undefined]);
  assert.equal(menus("side-list")[0], "Options for Trips");

  // The page can stay open for hours without anything new.
  const time = page
    .get("side-list")
    .all()
    .find(({ className }) => className === "when")!;
  time.dataset.at = String(Date.now() - 3.5 * 60 * minute);
  page.tick();
  assert.equal(time.textContent, "3h");
});

test("a new chat is in the list once and stays open, whatever the server says first", async () => {
  const before = [MAIN, chat("3", "Trips")];
  const after = [MAIN, chat("9", ""), chat("3", "Trips")];
  const steps = ["answer", "first list", "old event", "new event"];
  const orders = (left: string[]): string[][] =>
    left.length
      ? left.flatMap((step) => orders(left.filter((other) => other !== step)).map((rest) => [step, ...rest]))
      : [[]];
  // Events come in the order they were sent. The two answers can come at any time.
  const possible = orders(steps).filter((order) => order.indexOf("old event") < order.indexOf("new event"));
  assert.equal(possible.length, 12);
  for (const order of possible) {
    const id = Promise.withResolvers<string>();
    const threads = Promise.withResolvers<Chat[]>();
    const page = await list([], storage(), { id: id.promise, threads: threads.promise });
    const creating = page.get("new").click();
    const run: Record<string, () => void> = {
      answer: () => id.resolve("9"),
      "first list": () => threads.resolve(before),
      "old event": () => page.receive(before),
      "new event": () => page.receive(after),
    };
    let created = false;
    for (const step of order) {
      run[step]!();
      await wait(5);
      created ||= step === "answer";
      const now = `${step} of ${order.join(", ")}`;
      const links = page.links();
      assert.equal(new Set(links).size, links.length, `every chat once, after ${now}`);
      if (created) assert.deepEqual(page.open(), ["#thread/9"], `one open chat, after ${now}`);
    }
    await creating;
    assert.deepEqual(page.names("side-list"), ["New chat", "Trips"], order.join(", "));
    assert.deepEqual(page.visited, ["9"], order.join(", "));

    // The server has listed it by now, so a list without it means that it was deleted.
    page.receive(before);
    assert.deepEqual([page.visited, page.open()], [["9", "main"], ["#thread/main"]]);
    assert.deepEqual(page.names("side-list"), ["Trips"]);
  }
});

test("the first list does not undo what the event stream said, and a repeated list changes nothing", async () => {
  const threads = Promise.withResolvers<Chat[]>();
  const page = await list([], storage(), { threads: threads.promise });
  const news = [MAIN, chat("3", "Island trip")];
  page.receive(news);
  threads.resolve([MAIN, chat("3", "Trips"), chat("4", "Deleted since")]);
  await wait(5);
  assert.deepEqual(page.names("side-list"), ["Island trip"]);
  page.receive([...news, ...news]);
  assert.deepEqual([page.names("main-chat"), page.names("side-list")], [["Main chat"], ["Island trip"]]);
});

test("search results have no Markdown around the words, also when it was cut off", async () => {
  const cases = [
    ["Take the ferry and stay **two nights**.", "Take the ferry and stay two nights."],
    ["**Bold**, *soft*, ~~old~~ and `snake_case **kept**`", "Bold, soft, old and snake_case **kept**"],
    ["# Plan - [ ] Milk - [x] Eggs", "Plan Milk Eggs"],
    ["> Quoted _words_", "Quoted words"],
    ["| Day | Stay | | --- | :-: | | Sat | Camp |", "Day Stay Sat Camp"],
    ["[Cafe](https://example.com/a) is open.[^1]", "Cafe is open."],
    ["Which one? [[Yes]] [[No, later]]", "Which one? Yes No, later"],
    ["stay **two nig…", "stay two nig…"],
    ["stay **two nights*…", "stay two nights…"],
    ["See [the timetable](https://example.com/tim…", "See the timetable"],
    ["See [the timet…", "See the timet…"],
    ["2 * 3 * 4 is not file_name_here", "2 * 3 * 4 is not file_name_here"],
    ["https://example.com/a_b_c", "https://example.com/a_b_c"],
    ["<b>Not a tag</b>", "<b>Not a tag</b>"],
  ] as const;
  const results = cases.map(([text], index) => ({ thread: "main", id: String(index), role: "zorro", text }));
  const { get } = await list([MAIN], storage(), { results });
  get("words").value = "unmarked";
  (get("find").onsubmit as Listener)({ preventDefault() {} });
  await wait(5);
  const found = get("results")
    .all()
    .filter(({ tag }) => tag === "small");
  assert.deepEqual(
    found.map((small) =>
      small
        .all()
        .map(({ textContent }) => textContent)
        .join(""),
    ),
    cases.map(([, words]) => words),
  );
});

test("the side chats fold away, still say what is unread, and stay folded", async () => {
  const chats = [
    { ...MAIN, unread: 5 },
    chat("3", "Trips", { unread: 2 }),
    chat("4", "Garden", { unread: 1 }),
    chat("5", "Old", { unread: 7, archived: true }),
  ];
  const kept = storage();
  const first = await list(chats, kept);
  const state = ({ get }: typeof first) => [
    get("side-chats").getAttribute("aria-expanded"),
    get("side-list").hidden,
    get("side-unread").hidden ? undefined : get("side-unread").textContent,
  ];
  assert.deepEqual(state(first), ["true", false, undefined]);
  first.get("side-chats").click();
  assert.deepEqual(state(first), ["false", true, "3"]);
  assert.deepEqual(first.names("main-chat"), ["Main chat"]);

  const second = await list(chats, kept);
  assert.deepEqual(state(second), ["false", true, "3"]);
  second.receive(chats.map((chat) => ({ ...chat, unread: 0 })));
  assert.deepEqual(state(second), ["false", true, undefined]);
  second.get("side-chats").click();
  assert.deepEqual(state(await list(chats, kept)), ["true", false, undefined]);
});

test("archived chats have a view of their own, which search and a new chat leave", async () => {
  const chats = [MAIN, chat("3", "Trips"), chat("4", "Garden", { archived: true })];
  const page = await list(chats);
  const { get, shown } = page;
  assert.deepEqual([shown(), get("show-archived").hidden], [["threads"], false]);
  get("show-archived").click();
  assert.deepEqual([shown(), page.names("archived")], [["archive"], ["Garden"]]);
  // An unread message in it changes the badge of its row and the menu, not which view shows or the count of side chats.
  page.receive(chats.map((chat) => ({ ...chat, unread: chat.archived ? 2 : 0 })));
  assert.deepEqual([shown(), page.of("archived", "badge spoken")], [["archive"], ["2"]]);
  assert.deepEqual(
    get("show-archived").children.map(({ textContent }) => textContent),
    ["Archived chats", "2"],
  );
  assert.equal(get("side-unread").textContent, "0");
  page.receive(chats);
  get("back").click();
  assert.deepEqual(shown(), ["threads"]);

  get("show-archived").click();
  const search = async (words: string) => {
    get("words").value = words;
    (get("find").onsubmit as Listener)({ preventDefault() {} });
    await wait(5);
  };
  await search("ferry");
  assert.deepEqual([shown(), get("results").hidden], [[], false]);
  page.receive(chats);
  assert.deepEqual(shown(), [], "news about the chats does not end a search");
  await search("");
  assert.deepEqual([shown(), get("results").hidden], [["archive"], true]);

  // Restored, maybe on another device.
  page.receive(chats.map((chat) => ({ ...chat, archived: false })));
  assert.deepEqual([shown(), get("show-archived").hidden], [["threads"], true]);

  page.receive(chats);
  get("side-chats").click();
  get("show-archived").click();
  await get("new").click();
  assert.deepEqual(page.visited, ["9"]);
  page.receive([...chats, chat("9", "")]);
  assert.deepEqual([shown(), get("side-list").hidden], [["threads"], false]);
  assert.deepEqual(page.names("side-list"), ["Trips", "New chat"]);
});

test("the list gets wider and narrower within limits, is remembered, and goes back to normal", async () => {
  const kept = storage();
  const { get } = await list([MAIN], kept);
  const width = (page = get) => page("side").styles.get("--side-width");
  const press = (key: string, more: object = {}) => get("grip").tell("keydown", { key, ...more });
  assert.equal(width(), undefined, "the style sheet decides until the owner does");
  press("ArrowRight");
  assert.deepEqual([width(), get("grip").getAttribute("aria-valuenow")], ["248px", "248"]);
  press("ArrowRight", { metaKey: true });
  press("a");
  assert.equal(width(), "248px");
  press("Home");
  press("ArrowLeft");
  assert.equal(width(), "196px");
  press("End");
  press("ArrowRight");
  assert.equal(width(), "320px");
  assert.equal(width((await list([MAIN], kept)).get), "320px");
  press("Enter");
  assert.equal(width(), "240px");
  assert.equal(width((await list([MAIN], kept)).get), undefined);

  get("grip").tell("pointermove", { clientX: 900 });
  assert.equal(width(), "240px", "the pointer only passes over it");
  get("grip").tell("pointerdown", { button: 0, pointerId: 1, clientX: 270 });
  get("grip").tell("pointermove", { clientX: 300 });
  get("grip").tell("lostpointercapture");
  get("grip").tell("pointermove", { clientX: 310 });
  assert.deepEqual([width(), kept.values.get("zorro:side-width")], ["270px", "270"]);
  get("grip").tell("dblclick");
  assert.equal(width(), "240px");

  const blocked = () => {
    throw new Error("Storage is blocked");
  };
  const without = await list([MAIN], { getItem: blocked, setItem: blocked });
  without.get("grip").tell("keydown", { key: "End" });
  without.get("side-chats").click();
  assert.deepEqual([width(without.get), without.get("side-list").hidden], ["320px", true]);
});

/**
 * Computed styles of the first match. The list is drawn anew with every event, so an element that was looked up in an
 * earlier step may be gone. This looks it up and reads it in one step.
 */
const style = (page: Page, selector: string, ...names: string[]) =>
  page.evaluate(
    ({ selector, names }) => {
      const computed = getComputedStyle(document.querySelector(selector)!);
      return names.map((name) => computed.getPropertyValue(name));
    },
    { selector, names },
  );

test("on a desktop the list is slim, in order, and works by keyboard", options, async (t) => {
  const { app, clean, openChat, page } = await fixture(t);
  const long = "Everything to pack for two weeks on the islands";
  for (const title of ["Trips", "Garden", long]) await save(app, "/threads", { title });
  await page.setViewportSize(DESKTOP);
  await openChat();
  const width = async () => Math.round((await page.locator("#side").boundingBox())!.width);
  assert.equal(await width(), 240);
  const rows = [1, 2, 3].map((place) => `#side-list li:nth-child(${place})`);
  for (const row of rows) await page.locator(row).waitFor();
  // All in one step, for the same reason as in `style`.
  const tops = await page.evaluate(
    (selectors) => selectors.map((selector) => document.querySelector(selector)!.getBoundingClientRect().top),
    ["#words", "#main-chat li", "#side-chats", ...rows],
  );
  assert.deepEqual(
    tops,
    tops.toSorted((a, b) => a - b),
  );
  assert.deepEqual([tops[4]! - tops[3]!, tops[5]! - tops[4]!], [37, 37]);
  await usable(page, "#side");

  await composer(page).hover();
  assert.deepEqual(await style(page, "#side", "background-color", "border-right-width"), [
    "rgb(24, 24, 24)",
    "1px",
  ]);
  assert.deepEqual(await style(page, "#rail", "border-right-width"), ["1px"], "the divider on the left");
  assert.deepEqual(await style(page, "#words", "background-color", "border-top-color"), [
    "rgb(49, 49, 49)",
    "rgb(80, 80, 80)",
  ]);
  const open = "#main-chat li:has([aria-current])";
  assert.deepEqual(await style(page, open, "background-color", "border-top-left-radius", "height"), [
    "rgb(38, 38, 38)",
    "12px",
    "36px",
  ]);
  assert.deepEqual(await style(page, "#main-chat b", "color", "font-size", "font-weight"), [
    "rgb(255, 255, 255)",
    "14px",
    "400",
  ]);
  const title = `#side-list a[title="${long}"] b`;
  const cut = await page.evaluate((selector) => {
    const { clientWidth, scrollWidth } = document.querySelector(selector)!;
    return scrollWidth > clientWidth;
  }, title);
  assert.ok(cut, "a long title is cut off");
  assert.deepEqual(await style(page, title, "text-overflow"), ["ellipsis"]);

  // The other pages wait behind the three dots beside the search.
  const dots = page.getByRole("button", { name: "Sidebar options" });
  const pages = page.locator("#pages");
  assert.equal(await pages.isVisible(), false);
  await dots.focus();
  await page.keyboard.press("Enter");
  await pages.getByRole("link", { name: "Tasks", exact: true }).waitFor();
  assert.equal(await page.locator("#show-archived").isVisible(), false, "nothing is archived");
  await usable(page, "#list-menu");
  await page.keyboard.press("Escape");
  await pages.waitFor({ state: "hidden" });
  await page.locator("#list-options:focus").waitFor();

  const grip = page.getByRole("separator", { name: "Width of the chat list" });
  await grip.focus();
  await page.keyboard.press("ArrowRight");
  assert.equal(await width(), 248);
  await page.reload();
  await page.locator("#side-list a", { hasText: "Garden" }).waitFor();
  assert.equal(await width(), 248);
  await grip.dblclick();
  assert.equal(await width(), 240);

  // Its menu shows when a chat has the focus, and archiving the chat does not lose that.
  const row = page.locator("#side-list li", { hasText: "Garden" });
  const menu = '#side-list button[aria-label="Options for Garden"]';
  await composer(page).hover();
  assert.deepEqual(await style(page, menu, "opacity"), ["0"]);
  await row.getByRole("link").focus();
  await page.keyboard.press("Tab");
  await page.locator(`${menu}:focus`).waitFor();
  assert.deepEqual(await style(page, menu, "opacity"), ["1"]);
  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "Archive", exact: true }).click();
  await row.waitFor({ state: "detached" });
  await page.locator("#side-chats:focus").waitFor();
  assert.equal(await page.locator("#side-list li").count(), 2);

  await dots.click();
  await page.getByRole("button", { name: "Archived chats" }).click();
  await pages.waitFor({ state: "hidden" });
  await page.locator("#back:focus").waitFor();
  await page.locator("#archived a", { hasText: "Garden" }).waitFor();
  assert.equal(await page.locator("#threads").isVisible(), false);
  await usable(page, "#side");
  await page.keyboard.press("Escape");
  await page.locator("#list-options:focus").waitFor();
  assert.equal(await page.locator("#archive").isVisible(), false);
  clean();
});

test("a new chat that the event stream brings first opens once, and drafts stay", options, async (t) => {
  const { clean, openChat, page } = await fixture(t);
  await page.setViewportSize(DESKTOP);
  await openChat();
  await composer(page).fill("Half a thought");
  const added = page.locator("#side-list a", { hasText: "New chat" });
  const open = page.locator("#threads a[aria-current]");
  // The server has made the chat, and its answer is slower than the news about it.
  await page.route(
    "**/threads",
    async (route) => {
      const response = await route.fetch();
      await added.waitFor();
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  await page.getByRole("button", { name: "New chat", exact: true }).click();
  await page.waitForURL(/#thread\/\d+$/);
  await page.locator("#side-list a[aria-current]").waitFor();
  assert.deepEqual([await added.count(), await open.count()], [1, 1]);
  assert.equal(await composer(page).inputValue(), "");
  await composer(page).fill("When does the ferry leave?");

  await page.locator("#main-chat a").click();
  await heading(page, "Main chat");
  assert.equal(await composer(page).inputValue(), "Half a thought");
  await page.goBack();
  await heading(page, "New chat");
  await page.reload();
  await page.locator("#side-list a[aria-current]").waitFor();
  assert.deepEqual([await added.count(), await open.count()], [1, 1]);
  assert.equal(await composer(page).inputValue(), "When does the ferry leave?");

  // The time of the last message shows with the menu, while the chat is pointed at.
  await send(page, "When does the ferry leave?");
  await bubble(page, "zorro", "Nothing to add.").waitFor();
  const row = page.locator("#side-list li", { hasText: "When does the ferry leave?" });
  const time = row.locator(".when");
  await time.waitFor({ state: "attached" });
  await composer(page).hover();
  await time.waitFor({ state: "hidden" });
  await row.hover();
  await time.waitFor();
  // Waits, because a row that is drawn anew counts as pointed at only a moment later.
  await page.waitForFunction(() =>
    [...document.querySelectorAll("#side-list li > button")].some(
      (button) => getComputedStyle(button).opacity === "1",
    ),
  );
  clean();
});

test("on a phone an archived chat opens from the drawer, and drafts stay", options, async (t) => {
  const { app, clean, openChat, page } = await fixture(t);
  const { id } = await save(app, "/threads", { title: "Garden" });
  await save(app, "/threads/update", { id, archived: true });
  await page.setViewportSize(DESKTOP);
  await openChat();
  await page.setViewportSize(PHONE);
  await composer(page).fill("Half a thought");
  const menu = page.getByRole("button", { name: "Chats and pages" });
  await menu.click();
  await page.locator("#new:focus").waitFor();
  assert.equal(await page.locator("#grip").isVisible(), false);
  await page.getByRole("button", { name: "Sidebar options" }).click();
  await usable(page, "#list-menu");
  await page.locator("#show-archived").click();
  await usable(page, "#side");
  await page.locator("#archived a", { hasText: "Garden" }).click();
  await page.locator("#side").waitFor({ state: "hidden" });
  await page.locator("#menu:focus").waitFor();
  await heading(page, "Garden");
  assert.equal(await composer(page).inputValue(), "");

  // The drawer opens with the chats again, not where it was left.
  await menu.click();
  await page.locator("#new:focus").waitFor();
  await page.locator("#threads a", { hasText: "Main chat" }).click();
  await heading(page, "Main chat");
  assert.equal(await composer(page).inputValue(), "Half a thought");
  clean();
});

test("a wide table scrolls by itself, by keyboard too, and shows that there is more", options, async (t) => {
  const columns = Array.from({ length: 9 }, (_, index) => `Measurement${index + 1}`);
  const row = (cells: string[]) => `| ${cells.join(" | ")} |`;
  const table = [columns, columns.map(() => "---"), columns.map(() => "steady")].map(row).join("\n");
  const { clean, openChat, page } = await fixture(t, { "the numbers": `Here they are.\n\n${table}` });
  // The chat list, which openChat waits for, is in the closed drawer on a phone.
  await openChat();
  await page.setViewportSize(PHONE);
  await send(page, "Show me the numbers");
  const region = bubble(page, "zorro", "Here they are.").getByRole("region", { name: "Table" });
  await region.waitFor();
  const beyond = (part: typeof region) => part.evaluate((node) => node.scrollWidth - node.clientWidth);
  assert.ok((await beyond(region)) > 50, "the table is wider than its place");
  assert.ok((await beyond(page.locator("#log"))) <= 1, "the chat itself does not scroll sideways");
  // The covers move with the table, and the light at its edges does not.
  assert.equal(
    await region.evaluate((node) => getComputedStyle(node).backgroundAttachment),
    "local, local, scroll, scroll",
  );
  await region.focus();
  await page.keyboard.press("ArrowRight");
  await page.waitForFunction("document.querySelector('.zorro .table').scrollLeft > 0");
  clean();
});
