/**
 * Messages on their way, and which message from the server takes the place of which. The server can name the id that a
 * message was posted with, as `clientId`. The first tests run the script of page.html and nav.js together on made-up
 * elements, against a made-up server. The last one uses the real app in the installed Chrome, with a temporary home, and
 * is skipped where browser-fixture.ts says so.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { createContext, runInContext } from "node:vm";
import { bubble, composer, fixture, options } from "./browser-fixture.ts";
import { save } from "./fixtures/ui-smoke.ts";

const read = (file: string) => readFileSync(new URL(`../app/public/${file}`, import.meta.url), "utf8");
const pageScript = read("page.html").split("<script>")[1]!.split("</script>")[0]!;
const nav = read("nav.js");

interface Posted {
  id: string;
  text: string;
  thread?: string;
}
interface Message {
  id: string;
  role: "owner" | "zorro";
  text: string;
  clientId?: string;
}
type Listener = (event: object) => void;

/** Just enough of an element for both scripts, with the children where they were put. */
class Element {
  [property: string]: unknown;
  children: Element[] = [];
  parent: Element | undefined;
  hidden = false;
  value = "";
  className = "";
  textContent: unknown = "";
  scrollHeight = 0;
  scrollTop = 0;
  clientHeight = 0;
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  classList = { contains: () => false, toggle() {}, add() {} };
  append(...children: Element[]) {
    for (const child of children) {
      child.remove();
      child.parent = this;
      this.children.push(child);
    }
  }
  replaceChildren(...children: Element[]) {
    for (const child of [...this.children]) child.remove();
    this.append(...children);
  }
  before(...siblings: Element[]) {
    const { parent } = this;
    assert.ok(parent);
    for (const sibling of siblings) {
      sibling.remove();
      sibling.parent = parent;
      parent.children.splice(parent.children.indexOf(this), 0, sibling);
    }
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this);
    this.parent = undefined;
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  querySelector(selector: string) {
    return selector === "time" ? null : new Element();
  }
  /** Knows selectors like `[data-id]`, which is how the page finds its rows. */
  querySelectorAll(selector: string): Element[] {
    const name = /^\[data-([a-z]+)\]$/.exec(selector)?.[1];
    if (!name) return [];
    return this.children.flatMap((child) => [
      ...(name in child.dataset ? [child] : []),
      ...child.querySelectorAll(selector),
    ]);
  }
  focus() {}
  addEventListener() {}
}

/** Everything a reader, or someone who looks at the elements, can find below an element. */
const contents = (element: Element): string[] => [
  ...Object.values(element).filter((value) => typeof value === "string"),
  ...Object.values(element.dataset),
  ...element.attributes.values(),
  ...element.children.flatMap(contents),
];

/** Opens the main chat with these messages. There is one side chat, "3". */
async function open(...messages: Message[]) {
  let address = "";
  const elements = new Map<string, Element>();
  const get = (id: string) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id)!;
  };
  const log = get("log");
  log.append(get("live"));
  const listeners = new Map<string, Listener[]>();
  const dispatchEvent = (event: CustomEvent) => {
    for (const listener of listeners.get(event.type) ?? []) listener(event);
  };
  const streams: { onmessage?: (event: { data: string }) => void }[] = [];
  const posted: Posted[] = [];
  const server = {
    /** The answer to the next messages. What the server knows about one cannot be asked. */
    answer: async () => Response.json({ ok: true }),
  };
  const context: Record<string, unknown> = {
    document: {
      body: new Element(),
      getElementById: get,
      createElement: () => new Element(),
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
    requestAnimationFrame: (draw: () => void) => draw(),
    setInterval() {},
    setTimeout,
    clearTimeout,
    queueMicrotask,
    async fetch(path: string, init?: { method?: string; body?: string }) {
      if (path === "/send") {
        posted.push(JSON.parse(init!.body!) as Posted);
        return server.answer();
      }
      if (path.startsWith("/threads?"))
        return Response.json({
          threads: [
            { id: "main", title: "Main chat", unread: 0 },
            { id: "3", title: "Trips", unread: 0 },
          ],
        });
      return new Response(null, { status: init?.method === "POST" ? 200 : 404 });
    },
  };
  createContext(context);
  runInContext(pageScript, context);
  runInContext(nav, context);

  const receive = async (event: object) => {
    streams.at(-1)!.onmessage!({ data: JSON.stringify(event) });
    await wait(5);
  };
  const history = (...list: Message[]) =>
    receive({
      type: "history",
      messages: list,
      marks: { deleted: [], hidden: [], reactions: {}, checks: {} },
      older: false,
    });
  await history(...messages);
  const isWaiting = (row: Element) => row.className === "owner sending";
  return {
    log,
    posted,
    server,
    history,
    message: (message: Message) => receive({ type: "message", message }),
    box: () => get("text").value,
    /** Sends these words as the owner does. Resolves once the page has dealt with the answer. */
    async send(words: string) {
      get("text").value = words;
      (get("text").oninput as () => void)();
      await (get("form").onsubmit as (event: object) => Promise<void>)({ preventDefault() {} });
      await wait(5);
    },
    async visit(id: string) {
      (context.visit as (id: string) => void)(id);
      await wait(10);
    },
    /** The messages on their way in the open chat, as words and label. */
    waiting: () =>
      log.children
        .filter(isWaiting)
        .map((row) => [row.children[0]!.textContent, row.children[1]!.children[0]!.textContent]),
    /** The whole chat from top to bottom: ids of what the server sent, and "waiting" for the rest. */
    order: () =>
      log.children
        .filter((row) => row !== get("live"))
        .map((row) => (isWaiting(row) ? "waiting" : row.dataset.id)),
  };
}

const UUID = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/;
const SENT = ["Yes", "Sent"];
const SENDING = ["Yes", "Sending…"];
const own = (id: string, text: string, clientId?: string): Message => ({
  id,
  role: "owner",
  text,
  ...(clientId ? { clientId } : {}),
});

test("of two equal messages the one that arrived leaves, also before its answer", async () => {
  const page = await open();
  await page.send("Yes");
  const answer = Promise.withResolvers<Response>();
  page.server.answer = () => answer.promise;
  const second = page.send("Yes");
  await wait(5);
  assert.deepEqual(page.waiting(), [SENT, SENDING]);
  const [first, last] = page.posted as [Posted, Posted];
  assert.notEqual(first.id, last.id);
  for (const { id } of page.posted) assert.match(id, UUID);

  await page.message(own("6", "Yes", last.id));
  assert.deepEqual(page.waiting(), [SENT], "the first one is still on its way");
  assert.deepEqual(page.order(), ["6", "waiting"]);
  answer.resolve(Response.json({ ok: true }));
  await second;
  assert.deepEqual(page.waiting(), [SENT], "a late answer neither brings it back nor takes the other one");
  await page.message(own("7", "Yes", first.id));
  assert.deepEqual(page.order(), ["6", "7"]);
});

test("the same words from another device leave a message on its way", async () => {
  const page = await open();
  const answer = Promise.withResolvers<Response>();
  page.server.answer = () => answer.promise;
  const sending = page.send("Yes");
  await wait(5);
  const other = own("6", "Yes", randomUUID());
  await page.message(other);
  assert.deepEqual(page.waiting(), [SENDING]);
  answer.resolve(Response.json({ ok: true }));
  await sending;
  assert.deepEqual(page.waiting(), [SENT], "also when the answer comes after it");

  const another = own("7", "Yes", randomUUID());
  await page.history(other, another);
  assert.deepEqual(page.order(), ["6", "7", "waiting"], "also after a reconnect");
  await page.history(other, another, own("8", "Yes", page.posted[0]!.id));
  assert.deepEqual(page.order(), ["6", "7", "8"]);
});

test("a message waits in its own chat while another one is open", async () => {
  const page = await open(own("5", "Hello"));
  const answer = Promise.withResolvers<Response>();
  page.server.answer = () => answer.promise;
  const sending = page.send("Yes");
  await wait(5);
  const { id, thread } = page.posted[0]!;
  assert.equal(thread, undefined);

  await page.visit("3");
  await page.history(own("1", "Yes", randomUUID()));
  assert.deepEqual(page.order(), ["1"]);
  answer.resolve(Response.json({ ok: true }));
  await sending;
  // An id counts within one chat.
  await page.message(own("2", "Yes", id));
  assert.deepEqual(page.order(), ["1", "2"]);

  await page.visit("main");
  assert.deepEqual(page.waiting(), [SENT]);
  const [hello, other] = [own("5", "Hello"), own("6", "Yes", randomUUID())];
  await page.history(hello, other);
  assert.deepEqual(page.order(), ["5", "6", "waiting"]);
  await page.visit("3");
  await page.history(own("1", "Yes", randomUUID()));
  await page.visit("main");
  await page.history(hello, other, own("7", "Yes", id));
  assert.deepEqual(page.order(), ["5", "6", "7"], "it arrived while the other chat was open");
});

test("a message sent again is known by its id, whatever was sent in between", async () => {
  const page = await open();
  page.server.answer = async () => new Response(null, { status: 502 });
  await page.send("Yes");
  assert.deepEqual(page.waiting(), []);
  assert.equal(page.box(), "Yes");
  page.server.answer = async () => Response.json({ ok: true });
  await page.send("And bread");
  const [lost, between] = page.posted as [Posted, Posted];
  // The first one had arrived. Only its answer was lost.
  await page.message(own("6", "Yes", lost.id));
  await page.message(own("7", "And bread", between.id));
  assert.deepEqual(page.waiting(), []);

  const answer = Promise.withResolvers<Response>();
  page.server.answer = () => answer.promise;
  const again = page.send("Yes");
  await wait(5);
  assert.equal(page.posted[2]!.id, lost.id);
  assert.deepEqual(page.waiting(), [SENDING]);
  answer.resolve(Response.json({ ok: true }));
  await again;
  assert.deepEqual(page.order(), ["6", "7"], "its copy is in the chat already and will not come again");

  // Confirmed, so the same words are a new message, and the copy of the old one is not that of the new one.
  await page.send("Yes");
  assert.notEqual(page.posted[3]!.id, lost.id);
  await page.history(own("6", "Yes", lost.id), own("7", "And bread", between.id));
  assert.deepEqual(page.waiting(), [SENT]);
  await page.message(own("8", "Yes", page.posted[3]!.id));
  assert.deepEqual(page.waiting(), []);
});

test("without an id from the server, newer messages are told by their words", async () => {
  const before = own("5", "Yes");
  const page = await open(before);
  await page.send("Yes");
  await page.history(before);
  await page.message(own("6", "No"));
  await page.message({ id: "7", role: "zorro", text: "Yes" });
  assert.deepEqual(page.waiting(), [SENT]);
  await page.message(own("8", "Yes"));
  assert.deepEqual(page.order(), ["5", "6", "7", "8"]);

  // Two of them take one copy each.
  await page.send("Yes");
  await page.send("Yes");
  await page.message(own("9", "Yes"));
  assert.deepEqual(page.waiting(), [SENT]);
  await page.message(own("10", "Yes"));
  assert.deepEqual(page.waiting(), []);
});

test("the id shows nowhere in the chat", async () => {
  const page = await open();
  await page.send("Yes");
  const other = randomUUID();
  await page.message(own("6", "Yes", other));
  const { id } = page.posted[0]!;
  const absent = () => {
    const all = contents(page.log);
    assert.ok(all.includes("Yes"));
    assert.deepEqual(
      all.filter((value) => value.includes(id) || value.includes(other)),
      [],
    );
  };
  assert.deepEqual(page.order(), ["6", "waiting"]);
  absent();
  await page.message(own("7", "Yes", id));
  assert.deepEqual(page.order(), ["6", "7"]);
  absent();
});

test("in the real app a message that overtakes its answer is there once", options, async (t) => {
  const { app, clean, openChat, page } = await fixture(t);
  await openChat();
  const answer = Promise.withResolvers<void>();
  await page.route(
    (url) => url.pathname === "/send",
    async (route) => {
      const accepted = await save(app, "/send", route.request().postDataJSON() as Posted);
      await answer.promise;
      await route.fulfill({ json: accepted });
    },
    { times: 1 },
  );
  const waiting = page.locator("#log .sending");
  await composer(page).fill("Buy milk");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await bubble(page, "owner", "Buy milk").waitFor();
  await waiting.waitFor({ state: "detached" });
  answer.resolve();
  await page.waitForFunction("!document.getElementById('go').disabled");
  assert.equal(await waiting.count(), 0);
  assert.equal(await bubble(page, "owner", "Buy milk").count(), 1);
  clean();
});
