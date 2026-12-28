/**
 * The chat list beside the conversation. The first tests run nav.js on made-up elements. The last ones use the real app
 * in the installed Chrome, with a temporary home and a scripted model, and are skipped where browser-fixture.ts says so.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { runInNewContext } from "node:vm";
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
  append(...children: Element[]) {
    this.children.push(...children);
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

/** Runs nav.js with these chats, in a browser that remembers what is in `localStorage`. */
async function list(threads: Chat[], localStorage: object = storage()) {
  const elements = new Map<string, Element>();
  const get = (id: string) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id)!;
  };
  const listeners = new Map<string, Listener[]>();
  const visited: string[] = [];
  let tick = () => {};
  const lists = ["main-chat", "side-list", "archived"];
  runInNewContext(nav, {
    document: {
      body: new Element("body"),
      getElementById: get,
      createElement: (tag: string) => new Element(tag),
      querySelector: () => null,
      querySelectorAll: (selector: string) =>
        selector === "#chats .when"
          ? lists.flatMap((id) => get(id).all()).filter(({ className }) => className === "when")
          : [],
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
      path === "/threads" ? { threads: [...threads] } : { results: [], more: false },
    post: async () => Response.json({ id: "9" }),
    say: (message: string) => assert.fail(message),
    visit: (id: string) => visited.push(id),
    text: new Element("textarea"),
    thread: "main",
  });
  await wait(5);
  const part = (row: Element, match: (element: Element) => boolean) => row.all().find(match)?.textContent;
  return {
    get,
    visited,
    tick: () => tick(),
    names: (id: string) => get(id).children.map((row) => part(row, ({ tag }) => tag === "b")),
    snippets: (id: string) => get(id).children.map((row) => part(row, ({ tag }) => tag === "small")),
    of: (id: string, className: string) =>
      get(id).children.map((row) => part(row, (element) => element.className === className)),
    /** Which of the two views shows. */
    shown: () => ["threads", "archive"].filter((id) => !get(id).hidden),
    receive: (chats: Chat[]) => {
      for (const listener of listeners.get("zorro-event") ?? [])
        listener({ detail: { type: "threads", threads: [...chats] } });
    },
  };
}

test("the main chat stands alone, and side chats show their number, unread messages and age", async () => {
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
  assert.equal(String(page.get("side-count").textContent), "4", "without archived and main chat");
  assert.deepEqual(page.of("main-chat", "when"), ["now"]);
  assert.deepEqual(page.of("side-list", "when"), ["5m", "3h", "2d", undefined]);
  assert.deepEqual(page.of("side-list", "badge"), ["99+", undefined, undefined, undefined]);
  assert.deepEqual(page.snippets("side-list"), ["Fine", "Working… · You: Fine", "Fine", "Nothing yet"]);

  // Every side chat has a menu. That of the main chat is in the header.
  const menus = (id: string) =>
    page.get(id).children.map((row) => row.children[1]?.getAttribute("aria-label"));
  assert.deepEqual(menus("main-chat"), [undefined]);
  assert.equal(menus("side-list")[0], "Options for Trips");

  // The page can stay open for hours without anything new.
  const time = page
    .get("main-chat")
    .all()
    .find(({ className }) => className === "when")!;
  time.dataset.at = String(Date.now() - 3.5 * 60 * minute);
  page.tick();
  assert.equal(time.textContent, "3h");
});

test("snippets have no Markdown around the words, also when it was cut off", async () => {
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
  const page = await list([
    MAIN,
    ...cases.map(([text], index) => chat(String(index + 1), "Chat", { last: { role: "zorro", text } })),
  ]);
  assert.deepEqual(
    page.snippets("side-list"),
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
  assert.deepEqual([width(), get("grip").getAttribute("aria-valuenow")], ["216px", "216"]);
  press("ArrowRight", { metaKey: true });
  press("a");
  assert.equal(width(), "216px");
  press("Home");
  press("ArrowLeft");
  assert.equal(width(), "196px");
  press("End");
  press("ArrowRight");
  assert.equal(width(), "320px");
  assert.equal(width((await list([MAIN], kept)).get), "320px");
  press("Enter");
  assert.equal(width(), "208px");
  assert.equal(width((await list([MAIN], kept)).get), undefined);

  get("grip").tell("pointermove", { clientX: 900 });
  assert.equal(width(), "208px", "the pointer only passes over it");
  get("grip").tell("pointerdown", { button: 0, pointerId: 1, clientX: 270 });
  get("grip").tell("pointermove", { clientX: 300 });
  get("grip").tell("lostpointercapture");
  get("grip").tell("pointermove", { clientX: 310 });
  assert.deepEqual([width(), kept.values.get("zorro:side-width")], ["238px", "238"]);
  get("grip").tell("dblclick");
  assert.equal(width(), "208px");

  const blocked = () => {
    throw new Error("Storage is blocked");
  };
  const without = await list([MAIN], { getItem: blocked, setItem: blocked });
  without.get("grip").tell("keydown", { key: "End" });
  without.get("side-chats").click();
  assert.deepEqual([width(without.get), without.get("side-list").hidden], ["320px", true]);
});

test("on a desktop the list is slim, in order, and works by keyboard", options, async (t) => {
  const { app, clean, openChat, page } = await fixture(t);
  for (const title of ["Trips", "Garden"]) await save(app, "/threads", { title });
  await page.setViewportSize(DESKTOP);
  await openChat();
  const box = async (selector: string) => (await page.locator(selector).boundingBox())!;
  const width = async () => Math.round((await box("#side")).width);
  assert.equal(await width(), 208);
  const tops = [];
  for (const selector of ["#words", "#main-chat li", "#side-chats", "#side-list li >> nth=0", "#pages"])
    tops.push((await box(selector)).y);
  assert.deepEqual(
    tops,
    tops.toSorted((a, b) => a - b),
  );
  await usable(page, "#side");

  const grip = page.getByRole("separator", { name: "Width of the chat list" });
  await grip.focus();
  await page.keyboard.press("ArrowRight");
  assert.equal(await width(), 216);
  await page.reload();
  await page.locator("#side-list a", { hasText: "Garden" }).waitFor();
  assert.equal(await width(), 216);
  await grip.dblclick();
  assert.equal(await width(), 208);

  // Its menu shows when a chat has the focus, and archiving the chat does not lose that.
  const row = page.locator("#side-list li", { hasText: "Garden" });
  const menu = row.getByRole("button", { name: "Options for Garden" });
  const opacity = () => menu.evaluate((button) => getComputedStyle(button).opacity);
  await composer(page).hover();
  assert.equal(await opacity(), "0");
  await row.getByRole("link").focus();
  await page.keyboard.press("Tab");
  assert.equal(await opacity(), "1");
  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "Archive", exact: true }).click();
  await row.waitFor({ state: "detached" });
  await page.locator("#side-chats:focus").waitFor();
  assert.equal((await page.locator("#side-count").textContent())?.trim(), "1");

  await page.locator("#show-archived").click();
  await page.locator("#back:focus").waitFor();
  await page.locator("#archived a", { hasText: "Garden" }).waitFor();
  assert.equal(await page.locator("#threads").isVisible(), false);
  await usable(page, "#side");
  await page.keyboard.press("Escape");
  await page.locator("#show-archived:focus").waitFor();
  assert.equal(await page.locator("#archive").isVisible(), false);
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
