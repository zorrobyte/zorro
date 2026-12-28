/**
 * New side chats that nothing was written in: they leave the list, and "New chat" uses them again. The first tests run
 * the script of page.html and nav.js together on made-up elements, against a made-up server. The last ones use the real
 * app in the installed Chrome, with a temporary home, and are skipped where browser-fixture.ts says so.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { createContext, runInContext } from "node:vm";
import { composer, fixture, heading, options } from "./browser-fixture.ts";
import { DESKTOP, PHONE } from "./fixtures/ui-smoke.ts";

const read = (file: string) => readFileSync(new URL(`../app/public/${file}`, import.meta.url), "utf8");
const pageScript = read("page.html").split("<script>")[1]!.split("</script>")[0]!;
const nav = read("nav.js");

interface Chat {
  id: string;
  title: string;
  unread: number;
  archived?: boolean;
  pinned?: boolean;
  busy?: boolean;
  last?: { role: "owner" | "zorro"; text: string; at?: number };
}
const chat = (id: string, title = "", more: Partial<Chat> = {}): Chat => ({ id, title, unread: 0, ...more });
const MAIN = chat("main", "Main chat");
const TRIPS = chat("3", "Trips");

type Listener = (event: object) => void;
let focused: Element | undefined;

/** Just enough of an element for both scripts. */
class Element {
  [property: string]: unknown;
  readonly tag: string;
  children: Element[] = [];
  hidden = false;
  value = "";
  textContent: unknown = "";
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  classes = new Set<string>();
  classList = {
    contains: (name: string) => this.classes.has(name),
    toggle: (name: string, on: boolean) => void (on ? this.classes.add(name) : this.classes.delete(name)),
  };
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
  querySelector() {
    return new Element();
  }
  querySelectorAll() {
    return [];
  }
  focus() {
    focused = this;
  }
  addEventListener() {}
  before() {}
  remove() {}
}

function storage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
}

/** The chats a server has, and what it was asked to change. New chats get the ids 101, 102 and so on. */
function server(...chats: Chat[]) {
  const state = {
    chats,
    /** Chats with a message that the list does not tell of yet. */
    written: new Set<string>(),
    changes: [] as string[],
    /** Runs before a change is answered. What it returns takes the place of the answer. */
    answer: async (_path: string): Promise<Response | undefined> => undefined,
    created: 0,
    async fetch(address: string, init?: { method?: string }): Promise<Response> {
      const { pathname, searchParams } = new URL(address, "http://localhost");
      if (init?.method === "POST") {
        state.changes.push(pathname);
        const id = String(101 + state.created);
        if (pathname === "/threads") {
          state.created++;
          state.chats = [MAIN, chat(id), ...state.chats.filter((other) => other.id !== "main")];
        }
        return (await state.answer(pathname)) ?? Response.json({ id });
      }
      if (pathname === "/threads") return Response.json({ threads: state.chats });
      if (pathname !== "/history") return new Response(null, { status: 404 });
      const id = searchParams.get("thread")!;
      if (!state.chats.some((chat) => chat.id === id)) return new Response("No such thread", { status: 404 });
      return Response.json({
        messages: state.written.has(id) ? [{ id: "1", role: "owner", text: "Hi" }] : [],
      });
    },
  };
  return state;
}

/** Opens the chat page in a tab that remembers what is in `session`. */
async function open(backend: ReturnType<typeof server>, { hash = "", session = storage() } = {}) {
  focused = undefined;
  let address = hash;
  const elements = new Map<string, Element>();
  const get = (id: string) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id)!;
  };
  const listeners = new Map<string, Listener[]>();
  const dispatchEvent = (event: CustomEvent) => {
    for (const listener of listeners.get(event.type) ?? []) listener(event);
  };
  const streams: { onmessage?: (event: { data: string }) => void }[] = [];
  const context: Record<string, unknown> = {
    document: {
      body: new Element("body"),
      get activeElement() {
        return focused;
      },
      getElementById: get,
      createElement: (tag: string) => new Element(tag),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
    },
    window: {
      dispatchEvent,
      addEventListener: (type: string, listener: Listener) =>
        void listeners.set(type, [...(listeners.get(type) ?? []), listener]),
    },
    dispatchEvent,
    location: {
      get hash() {
        return address;
      },
      // The browser tells of a new address a little later.
      set hash(next: string) {
        address = next;
        setTimeout(() => (context.onhashchange as () => void)(), 0);
      },
    },
    EventSource: class {
      onmessage?: (event: { data: string }) => void;
      constructor() {
        streams.push(this);
      }
      close() {}
    },
    CustomEvent,
    crypto,
    sessionStorage: session,
    setInterval() {},
    setTimeout,
    clearTimeout,
    queueMicrotask,
    fetch: backend.fetch,
  };
  createContext(context);
  runInContext(pageScript, context);
  runInContext(nav, context);
  await wait(10);
  const links = (id: string) => get(id).children.map((row) => String(row.children[0]!.href).split("/")[1]);
  return {
    get,
    /** The ids of the side chats in the list, and of those in the archive. */
    side: () => links("side-list"),
    archived: () => links("archived"),
    thread: () => runInContext("thread", context) as string,
    browsing: () => (context.document as { body: Element }).body.classes.has("browsing"),
    focused: () => [...elements].find(([, element]) => element === focused)?.[0],
    text: () => get("text").value,
    write(words: string) {
      get("text").value = words;
      (get("text").oninput as () => void)();
    },
    submit: () => (get("form").onsubmit as (event: object) => Promise<void>)({ preventDefault() {} }),
    async plus() {
      await (get("new").onclick as () => Promise<void>)();
      await wait(10);
    },
    async visit(id: string) {
      (context.visit as (id: string) => void)(id);
      await wait(10);
    },
    /** The event stream brings this list. */
    receive: (threads = backend.chats) =>
      streams.at(-1)!.onmessage!({ data: JSON.stringify({ type: "threads", threads }) }),
  };
}

test("an empty new chat shows while it is open, leaves the list after that, and is used again", async () => {
  const backend = server(MAIN, TRIPS);
  const page = await open(backend);
  await page.plus();
  assert.deepEqual([page.thread(), page.side()], ["101", ["3", "101"]], "before the server has listed it");
  page.receive();
  assert.deepEqual(page.side(), ["101", "3"]);
  assert.equal(page.focused(), "text");

  await page.visit("main");
  assert.deepEqual(page.side(), ["3"]);
  page.receive();
  assert.deepEqual(page.side(), ["3"], "also when the server lists it again");
  for (let round = 0; round < 3; round++) {
    await page.plus();
    assert.deepEqual([page.thread(), page.side()], ["101", ["101", "3"]]);
    assert.equal(page.get("title").textContent, "New chat");
    // Once more while it is open, and from another chat.
    await page.plus();
    assert.equal(page.thread(), "101");
    await page.visit("3");
  }
  assert.deepEqual(backend.changes, ["/threads"], "one was made, and none was deleted or changed");

  // Its address still opens it, and then it is in the list.
  const again = await open(backend, { hash: "#thread/101" });
  assert.deepEqual([again.thread(), again.side()], ["101", ["101", "3"]]);
});

test("a chat that has anything at all stays in the list", async () => {
  const last = { role: "owner" as const, text: "" };
  const backend = server(
    MAIN,
    chat("10"),
    chat("11", "Named"),
    chat("12", "", { pinned: true }),
    chat("13", "", { last }), // a message that is only a file gives the chat no name
    chat("14", "", { busy: true }),
    chat("15", "", { unread: 1, last }),
    chat("16"),
    chat("17", "", { archived: true }),
    chat("18"),
  );
  const session = storage({ "zorro:drafts": JSON.stringify({ 16: "Half a thought" }) });
  const page = await open(backend, { session });
  assert.deepEqual(page.side(), ["11", "12", "13", "14", "15", "16"]);
  assert.deepEqual(page.archived(), ["17"]);
  await page.plus();
  assert.equal(page.thread(), "10");
  assert.deepEqual(page.side(), ["10", "11", "12", "13", "14", "15", "16"]);
  assert.deepEqual(backend.changes, []);
  await page.visit("16");
  assert.equal(page.text(), "Half a thought");
});

test("a chat with a draft keeps its place and its words, and the next new chat is another one", async () => {
  const backend = server(MAIN, TRIPS);
  const page = await open(backend);
  page.write("For the main chat");
  await page.plus();
  page.receive();
  assert.equal(page.text(), "");
  page.write("When does the ferry leave?");
  await page.plus();
  page.receive();
  assert.deepEqual([page.thread(), page.text()], ["102", ""]);
  assert.deepEqual(page.side(), ["102", "101", "3"]);

  await page.visit("main");
  assert.deepEqual([page.side(), page.text()], [["101", "3"], "For the main chat"]);
  await page.visit("101");
  assert.equal(page.text(), "When does the ferry leave?");
  page.write("");
  await page.visit("main");
  assert.deepEqual(page.side(), ["3"], "without the draft it is empty again");
  assert.deepEqual(backend.changes, ["/threads", "/threads"]);
});

test("a chat stays in the list while its first message is on its way, and after that failed", async () => {
  const backend = server(MAIN, TRIPS);
  const page = await open(backend);
  await page.plus();
  page.receive();
  const lost = Promise.withResolvers<void>();
  backend.answer = async (path) => {
    if (path !== "/send") return undefined;
    await lost.promise;
    return new Response(null, { status: 502 });
  };
  page.write("Is there a morning train?");
  const sending = page.submit();
  await page.visit("main");
  assert.deepEqual(page.side(), ["101", "3"]);
  await page.plus();
  assert.equal(page.thread(), "102", "a chat with a message on its way is not used again");
  await page.visit("main");
  lost.resolve();
  await sending;
  page.receive();
  assert.deepEqual(page.side(), ["101", "3"]);
  await page.visit("101");
  assert.equal(page.text(), "Is there a morning train?");
});

test("an old list does not make a used or deleted chat the new one", async () => {
  const written = server(MAIN, chat("10"), TRIPS);
  const first = await open(written);
  written.written.add("10"); // on another device
  await first.plus();
  assert.equal(first.thread(), "101");

  const deleted = server(MAIN, chat("10"), TRIPS);
  const second = await open(deleted);
  deleted.chats = [MAIN, TRIPS];
  await second.plus();
  assert.equal(second.thread(), "101");
  assert.deepEqual([written.changes, deleted.changes], [["/threads"], ["/threads"]]);

  // Such chats do not keep an empty one from being used.
  const both = server(MAIN, chat("10"), chat("11"), chat("12"));
  const third = await open(both);
  both.written.add("10");
  both.chats = [MAIN, chat("10"), chat("12")];
  await third.plus();
  assert.deepEqual([third.thread(), both.changes], ["12", []]);
});

test("a chat whose making got no answer is the next new chat", async () => {
  const backend = server(MAIN, TRIPS);
  const page = await open(backend);
  let meanwhile: unknown;
  backend.answer = async () => {
    page.receive();
    meanwhile = page.side();
    return new Response(null, { status: 502 });
  };
  await page.plus();
  assert.deepEqual(meanwhile, ["101", "3"], "the event stream may be faster than the answer");
  assert.deepEqual([page.thread(), page.side()], ["main", ["3"]]);
  assert.match(String(page.get("state").textContent), /didn’t go through/);
  assert.equal(page.get("new").disabled, false);
  await page.plus();
  assert.deepEqual([page.thread(), page.side()], ["101", ["101", "3"]]);
  assert.deepEqual(backend.changes, ["/threads"]);
});

test("New chat leaves the drawer, the archive and the fold, also when the empty chat is open", async () => {
  const backend = server(MAIN, chat("10"), chat("17", "Old", { archived: true }));
  const page = await open(backend, { hash: "#thread/10" });
  (page.get("show-archived").onclick as () => void)();
  assert.equal(page.get("threads").hidden, true);
  await page.plus(); // with the shortcut, as the button is out of sight
  assert.deepEqual([page.thread(), page.get("threads").hidden], ["10", false]);

  (page.get("side-chats").onclick as () => void)();
  (page.get("menu").onclick as () => void)();
  assert.deepEqual([page.browsing(), page.focused(), page.get("side-list").hidden], [true, "new", true]);
  await page.plus();
  assert.equal(page.thread(), "10");
  assert.deepEqual([page.browsing(), page.focused(), page.get("side-list").hidden], [false, "text", false]);
});

test("in the browser, empty chats do not pile up, and drafts and files are kept", options, async (t) => {
  const { app, clean, openChat, page } = await fixture(t);
  await page.setViewportSize(DESKTOP);
  await openChat();
  const plus = page.getByRole("button", { name: "New chat", exact: true });
  const main = page.locator("#main-chat a");
  const rows = page.locator("#side-list li");
  const opened = page.locator("#side-list a[aria-current]");
  const address = () => new URL(page.url()).hash;
  const stored = async () => {
    const response = await app.fetch(new Request("http://localhost/threads"));
    return ((await response.json()) as { threads: Chat[] }).threads.length - 1;
  };

  await plus.click();
  await opened.waitFor();
  await page.locator("#text:focus").waitFor();
  const first = address();
  await main.click();
  await heading(page, "Main chat");
  await opened.waitFor({ state: "detached" });
  assert.equal(await rows.count(), 0);
  await plus.click();
  await opened.waitFor();
  assert.deepEqual([address(), await stored()], [first, 1]);

  // A draft keeps the chat in the list, also after a reload.
  await composer(page).fill("When does the ferry leave?");
  await main.click();
  await heading(page, "Main chat");
  await page.reload();
  const kept = page.locator(`#side-list a[href="${first}"]`);
  await kept.waitFor();
  await plus.click();
  await opened.waitFor();
  assert.notEqual(address(), first);
  assert.deepEqual([await composer(page).inputValue(), await rows.count(), await stored()], ["", 2, 2]);

  // A file waits in the chat it was added to, like a draft, and also keeps that chat in the list.
  const second = address();
  const files = page.locator("#media-list li");
  await page
    .getByLabel("Files to attach")
    .setInputFiles([{ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("Noon.") }]);
  await files.getByText("5 B", { exact: true }).waitFor();
  /** Opens a chat from the list. Returns its draft, the name and size of each file that waits in it, and the rows. */
  const visit = async (chat: string) => {
    await page.locator(`#side-list a[href="${chat}"]`).click();
    await page.locator(`#side-list a[href="${chat}"][aria-current]`).waitFor();
    return [
      await composer(page).inputValue(),
      await files.locator("strong, span").allTextContents(),
      await rows.count(),
    ];
  };
  assert.deepEqual(await visit(first), ["When does the ferry leave?", [], 2]);
  assert.deepEqual(await visit(second), ["", ["notes.txt", "5 B"], 2]);
  assert.deepEqual(await visit(first), ["When does the ferry leave?", [], 2]);
  assert.equal(await stored(), 2);
  clean();
});

test("on a phone, New chat leaves the drawer for the empty chat that is open", options, async (t) => {
  const { clean, openChat, page } = await fixture(t);
  await page.setViewportSize(DESKTOP);
  await openChat();
  await page.setViewportSize(PHONE);
  const drawer = page.locator("#side");
  const plus = async () => {
    await page.getByRole("button", { name: "Chats and pages" }).click();
    await page.locator("#new:focus").waitFor();
    await page.locator("#new").click();
    await drawer.waitFor({ state: "hidden" });
    await heading(page, "New chat");
    await page.locator("#text:focus").waitFor();
    return page.url();
  };
  assert.equal(await plus(), await plus());
  clean();
});
