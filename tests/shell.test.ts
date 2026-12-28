/** The frame around the app's pages: what they load, the rail, drafts, and messages that are on their way. */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { clientRoutes } from "../app/assets.ts";
import { clientPages } from "../src/server.ts";

const PUBLIC = join(import.meta.dirname, "../app/public");
const read = (file: string) => readFileSync(join(PUBLIC, file), "utf8");
const page = read("page.html");

type Listener = (event: object) => void;

/** Just enough of an element for the scripts to build and change the page. */
class Element {
  [property: string]: unknown;
  readonly tag: string;
  children: Element[] = [];
  parent: Element | undefined;
  hidden = false;
  open = false;
  value = "";
  textContent = "";
  className = "";
  style = {};
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  listeners = new Map<string, Listener[]>();
  classes = new Set<string>();
  classList = {
    add: (name: string) => void this.classes.add(name),
    contains: (name: string) => this.classes.has(name),
    toggle: (name: string, on: boolean) => void (on ? this.classes.add(name) : this.classes.delete(name)),
  };
  constructor(tag = "div") {
    this.tag = tag;
  }
  append(...children: Element[]) {
    for (const child of children) child.parent = this;
    this.children.push(...children);
  }
  replaceChildren(...children: Element[]) {
    this.children = [];
    this.append(...children);
  }
  /** Moves the elements to right before this one. */
  before(...elements: Element[]) {
    for (const element of elements) element.remove();
    for (const element of elements) element.parent = this.parent;
    this.parent?.children.splice(this.parent.children.indexOf(this), 0, ...elements);
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this);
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
  addEventListener(type: string, listener: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  dispatchEvent(event: { type: string }) {
    for (const listener of this.listeners.get(event.type) ?? []) listener(event);
  }
  querySelector() {
    return new Element();
  }
  querySelectorAll() {
    return [];
  }
  focus() {}
  showModal() {
    this.open = true;
  }
  close() {
    this.open = false;
  }
  setSelectionRange() {}
  all(): Element[] {
    return this.children.flatMap((child) => [child, ...child.all()]);
  }
}

class CustomEvent {
  readonly type: string;
  readonly detail: unknown;
  constructor(type: string, { detail }: { detail?: unknown } = {}) {
    this.type = type;
    this.detail = detail;
  }
}

function storage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
}

/**
 * Runs shell.js at an address. `served` answers what the server has; anything else is a 404. A promise there is a slow
 * answer, and an error a connection that is lost.
 */
async function open(
  address: string,
  {
    ids = [],
    served = {},
    session = storage(),
    globals = {},
    navigator = { platform: "MacIntel" },
  }: {
    ids?: string[];
    served?: Record<string, unknown>;
    session?: ReturnType<typeof storage>;
    globals?: Record<string, unknown>;
    navigator?: { platform: string; userAgent?: string };
  } = {},
) {
  const elements = new Map(["rail", ...ids].map((id) => [id, new Element()]));
  const url = new URL(address, "http://localhost");
  const went: string[] = [];
  const asked: string[] = [];
  /** The same requests, as "HEAD /path". */
  const requests: string[] = [];
  const window: Record<string, unknown> = { addEventListener() {}, ...globals };
  const body = new Element("body");
  const onDocument = new Map<string, () => void>();
  const document = {
    hidden: false,
    body,
    getElementById: (id: string) => elements.get(id) ?? null,
    createElement: (tag: string) => new Element(tag),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (type: string, listener: () => void) => void onDocument.set(type, listener),
  };
  const { pathname, search, hash, href } = url;
  runInNewContext(read("shell.js"), {
    window,
    document,
    location: { pathname, search, hash, href, assign: (to: string) => went.push(to) },
    sessionStorage: session,
    localStorage: storage(),
    navigator,
    URL,
    Event: CustomEvent,
    fetch: async (path: string, { method = "GET" }: { method?: string } = {}) => {
      asked.push(path);
      requests.push(`${method} ${path}`);
      if (!Object.hasOwn(served, path)) return new Response(null, { status: 404 });
      const answer = await served[path];
      if (answer instanceof Error) throw answer;
      return Response.json(answer);
    },
  });
  await setTimeout(5);
  const items = () =>
    elements
      .get("rail")!
      .all()
      .filter(({ className }) => className === "item")
      .map((element) => {
        let hidden = false;
        for (let at: Element | undefined = element; at; at = at.parent) hidden ||= at.hidden;
        return { element, hidden, label: element.getAttribute("aria-label")! };
      });
  return {
    get: (id: string) => elements.get(id)!,
    went,
    asked,
    session,
    call: (name: string, ...args: unknown[]) => (window[name] as (...args: unknown[]) => void)(...args),
    shown: () => items().flatMap(({ hidden, label }) => (hidden ? [] : [label])),
    current: () =>
      items().flatMap(({ element, label }) => (element.getAttribute("aria-current") ? [label] : [])),
    item: (label: string) => items().find((item) => item.label === label)!.element,
    requests,
    /** The owner comes back to the page after a while. */
    comeBack: async () => {
      onDocument.get("visibilitychange")!();
      await setTimeout(5);
    },
    /** Opens the shortcuts from the rail. */
    shortcuts() {
      (items().find(({ label }) => label === "Shortcuts")!.element.onclick as () => void)();
      const dialog = body.children.at(-1)!;
      const buttons = dialog.children.filter(({ tag }) => tag === "button");
      const labels = buttons.map((button) => button.children[0]!.textContent);
      return {
        dialog,
        labels,
        /** The keys beside each name. A line without keys has none. */
        keys: () => buttons.map((button) => button.children[1]?.textContent),
        choose: (label: string) => (buttons[labels.indexOf(label)]!.onclick as () => void)(),
      };
    },
  };
}

const everything = {
  "/intelligence": {},
  "/goals": {},
  // Not a part of Zorro any more: even a server that has it gets no link to it.
  "/network": {},
  "/gallery": {},
  "/spaces": {},
  "/spaces/list": {
    spaces: [
      { id: "a&b", title: "Garden", icon: "🌱", updatedAt: 2 },
      { id: "2", title: "trips", icon: "map", updatedAt: 1 },
    ],
  },
};

test("the pages load the parts of the shell in order, and the desk's own parts only on the desk", () => {
  const deferred = (html: string) =>
    Array.from(html.matchAll(/<script src="([^"]+)" defer><\/script>/g), ([, path]) => path);
  const shared = ["/finder.js", "/agent.js", "/settings.js"];
  // shell.js lists what keys.js has.
  const last = ["/call.js", "/keys.js", "/shell.js"];
  // nav.js looks for the count that approvals.js keeps.
  assert.deepEqual(deferred(page), [
    "/voice.js",
    "/approvals.js",
    "/nav.js",
    "/media.js",
    ...shared,
    ...last,
  ]);
  assert.deepEqual(deferred(read("desk.html")), [...shared, "/outcomes.js", "/stream.js", ...last]);
});

test("a part without a file has no address, and the pages do not ask for it", async () => {
  const routes = clientRoutes();
  for (const [where, ...names] of [
    ["/", "approvals", "keys"],
    ["/desk", "finder", "agent", "settings", "outcomes", "stream", "call", "keys"],
  ] as const) {
    const html = await routes[`GET ${where}`]!().text();
    for (const name of names) {
      const path = `/${name}.js`;
      const present = existsSync(join(PUBLIC, path));
      assert.equal(`GET ${path}` in routes, present, path);
      assert.equal(html.includes(`src="${path}"`), present, path);
    }
  }
  for (const [path, type] of [
    ["/shell.css", "text/css"],
    ["/shell.js", "text/javascript"],
    ["/", "text/html"],
    ["/mark.svg", "image/svg+xml"],
  ])
    assert.equal(routes[`GET ${path}`]!().headers.get("content-type"), `${type}; charset=utf-8`);
});

test("the rail shows what the server has, with the spaces, and marks where the owner is", async () => {
  const full = await open("/desk#goals?goal=7", { served: everything });
  assert.deepEqual(full.shown(), [
    "Zorro",
    "Chat",
    "Search",
    "Feed",
    "Ideas",
    "Goals",
    "Library",
    "Garden",
    "trips",
    "Add a space",
    "Settings",
    "Shortcuts",
  ]);
  assert.deepEqual(full.current(), ["Goals"]);
  assert.ok(full.asked.includes("/goals") && !full.asked.includes("/network"), full.asked.join(" "));
  assert.equal(full.item("Library").href, "/gallery");
  assert.equal(full.item("Garden").href, "/spaces?id=a%26b");
  // The name of an icon is not a sign to show.
  assert.deepEqual([full.item("Garden").textContent, full.item("trips").textContent], ["🌱", "T"]);

  const bare = await open("/desk");
  assert.deepEqual(bare.shown(), ["Zorro", "Chat", "Search", "Settings", "Shortcuts"]);
  assert.deepEqual((await open("/desk", { served: everything })).current(), ["Feed"]);
  assert.deepEqual((await open("/#thread/4", { served: everything })).current(), ["Chat"]);
});

const HELP = "Help & support";

test("the shortcuts lead to help where the server has it, and the rail stays as it is", async () => {
  const page = await open("/", { served: { ...everything, "/help": {} } });
  assert.deepEqual(page.shown(), (await open("/", { served: everything })).shown());
  const { choose, dialog, labels } = page.shortcuts();
  assert.deepEqual(labels, ["Search", "New chat", "Settings", HELP]);
  assert.equal(dialog.open, true);
  assert.deepEqual(
    page.requests.filter((request) => request.endsWith(" /help")),
    ["HEAD /help"],
    "asking whether it is there does not open it",
  );
  choose(HELP);
  assert.equal(dialog.open, false);
  assert.deepEqual(page.went, ["/help"]);
  assert.ok(!page.requests.some((request) => request.startsWith("POST ")), page.requests.join(" "));
});

test("the shortcuts have no dead link to help, also when its plugin is switched on or off meanwhile", async () => {
  const waiting = await open("/", { served: { "/help": new Promise(() => {}) } });
  assert.ok(!waiting.shortcuts().labels.includes(HELP), "not before the server has answered");

  const served: Record<string, unknown> = {};
  const page = await open("/", { served });
  const offered = () => page.shortcuts().labels.includes(HELP);
  assert.equal(offered(), false);
  served["/help"] = {};
  await page.comeBack();
  assert.equal(offered(), true);
  served["/help"] = new Error("offline");
  await page.comeBack();
  assert.equal(offered(), true, "a lost connection says nothing about the plugin");
  delete served["/help"];
  await page.comeBack();
  assert.equal(offered(), false);
});

/** Stands in for keys.js, with a language that can change. */
function moreKeys() {
  const ran: string[] = [];
  const names = { chat: "Open the chat", stop: "Stop the answer" };
  const row = (id: "chat" | "stop", text: string) => ({
    id,
    label: names[id],
    keys: [text],
    text,
    run: () => void ran.push(id),
  });
  return { ran, names, zorroKeys: { rows: () => [row("chat", "⌘J"), row("stop", "Esc")] } };
}

test("the shortcuts of keys.js come after the others, written as keys.js writes them", async () => {
  const { names, ran, zorroKeys } = moreKeys();
  const writers: (() => void)[] = [];
  const addEventListener = (type: string, run: () => void) => {
    if (type === "zorro-language") writers.push(run);
  };
  const page = await open("/", { globals: { addEventListener, zorroKeys } });
  const { choose, dialog, keys, labels } = page.shortcuts();
  assert.deepEqual(labels, ["Search", "New chat", "Settings", "Open the chat", "Stop the answer"]);
  assert.deepEqual(keys(), ["⌘K", "⇧⌘O", "⌘,", "⌘J", "Esc"]);

  names.stop = "Detener la respuesta";
  for (const run of writers) run();
  assert.equal(dialog.children.at(-1)!.children[0]!.textContent, "Detener la respuesta", "also while open");

  choose("Stop the answer");
  assert.deepEqual([dialog.open, ran], [false, ["stop"]]);
});

test("off the Mac a browser keeps Ctrl+J for its downloads, and the desktop app uses it", async () => {
  /** Tells whether anything after shell.js hears of a key. The key stays the browser's: nothing prevents it. */
  const visit = async (platform: string, userAgent: string) => {
    const early: Listener[] = [];
    const addEventListener = (type: string, run: Listener, capture = false) => {
      if (type === "keydown" && capture) early.push(run);
    };
    const page = await open("/", {
      globals: { addEventListener, zorroKeys: moreKeys().zorroKeys },
      navigator: { platform, userAgent },
    });
    const heard = (event: object) => {
      let passed = true;
      for (const run of early)
        run({
          key: "j",
          ctrlKey: true,
          preventDefault: () => assert.fail("the browser could not show its downloads"),
          stopImmediatePropagation: () => {
            passed = false;
          },
          ...event,
        });
      return passed;
    };
    return { heard, shown: page.shortcuts().keys().slice(-2) };
  };
  const windows = await visit("Win32", "Chrome/140.0.0.0 Safari/537.36");
  assert.equal(windows.heard({}), false);
  const others = [{ key: "k" }, { shiftKey: true }, { altKey: true }, { ctrlKey: false }, { key: undefined }];
  for (const other of others) assert.equal(windows.heard(other), true, JSON.stringify(other));
  assert.deepEqual(windows.shown, [undefined, "Esc"], "the list promises no key that does something else");

  for (const [platform, userAgent] of [
    ["Win32", "Chrome/140.0.0.0 Electron/38.0.0 Safari/537.36"],
    ["MacIntel", "Chrome/140.0.0.0 Safari/537.36"],
  ] as const) {
    const { heard, shown } = await visit(platform, userAgent);
    assert.deepEqual([heard({}), shown], [true, ["⌘J", "Esc"]], platform);
  }
});

test("no page or script of the client offers an invitation or leads to a network of people", () => {
  const files = readdirSync(PUBLIC).filter((file) => /\.(?:html|js|css)$/.test(file));
  assert.ok(files.includes("page.html") && files.includes("shell.js") && files.includes("settings.js"));
  for (const file of files) assert.doesNotMatch(read(file), /\binvit(?:e|ation)|["'`]\/network\b/i, file);
});

test("the call button has a name and a finger's size on every screen", () => {
  assert.match(page, /<button [^>]*id="call"[^>]* aria-label="Call"[^>]*><span>Call<\/span><\/button>/);
  assert.match(page, /\n {2}#call \{[^}]*min-height: 44px/);
  // Only the icon is left on a phone, so the button gets a width of its own.
  assert.match(page, /@media \(max-width: 820px\) \{[^@]*#call span \{ display: none; \}/);
  assert.match(page, /@media \(max-width: 480px\) \{[^@]*#call \{ min-width: 44px; padding: 0; \}/);
});

test("the header offers a call only when there is something behind it", async () => {
  const ids = ["call", "agent", "agent-name"];
  const without = await open("/", { ids });
  assert.equal(without.get("call").hidden, true);

  let calls = 0;
  const served = { ...everything, "/preferences/state": { name: "Nova" } };
  const shell = await open("/", { ids, served, globals: { zorroCall: () => calls++ } });
  assert.equal(shell.get("call").hidden, false);
  (shell.get("call").onclick as () => void)();
  assert.equal(calls, 1);
  assert.equal(shell.get("agent-name").textContent, "Nova");
});

test("the panel and settings use the parts that offer them, or else the desk", async () => {
  const plain = await open("/", { ids: ["agent"] });
  (plain.get("agent").onclick as () => void)();
  plain.call("zorroSettings");
  assert.deepEqual(plain.went, ["/desk#activity", "/desk#settings"]);

  const opened: string[] = [];
  const globals = {
    zorroPanel: () => opened.push("panel"),
    zorroSettings: () => opened.push("settings"),
    zorroSearch: () => opened.push("search"),
  };
  const shell = await open("/", { ids: ["agent"], globals });
  for (const label of ["Zorro", "Search", "Settings"]) (shell.item(label).onclick as () => void)();
  assert.deepEqual(opened, ["panel", "search", "settings"]);
  assert.deepEqual(shell.went, []);
});

test("a draft from another page waits unsent in the chat, after what was being written", async () => {
  const desk = await open("/desk");
  desk.call("zorroDraft", "  ");
  assert.deepEqual(desk.went, []);
  desk.call("zorroDraft", "Remind me to ");
  assert.deepEqual(desk.went, ["/"]);
  assert.equal(desk.session.values.get("zorro:draft"), "Remind me to ");

  const chat = await open("/", { ids: ["form", "text"], session: desk.session });
  assert.equal(chat.get("text").value, "Remind me to ");
  assert.equal(desk.session.values.has("zorro:draft"), false);
  let inputs = 0;
  chat.get("text").addEventListener("input", () => inputs++);
  chat.call("zorroDraft", "Second idea");
  assert.equal(chat.get("text").value, "Remind me to\nSecond idea");
  assert.equal(inputs, 1, "the page hears about it, as if it was typed");
  assert.deepEqual(chat.went, []);
});

/** Runs the chat's own script, which nav.js shares its names with. */
function chat(session: ReturnType<typeof storage>, hash = "", send = () => Promise.resolve(new Response())) {
  const names = ["form", "text", "log", "live", "state", "go", "older", "welcome", "status", "latest"];
  const elements = new Map(names.map((id) => [id, new Element()]));
  const events: CustomEvent[] = [];
  const dispatchEvent = (event: CustomEvent) => void events.push(event);
  const context = {
    document: { getElementById: (id: string) => elements.get(id), createElement: () => new Element() },
    window: { dispatchEvent },
    dispatchEvent,
    location: { hash },
    EventSource: class {
      close() {}
    },
    CustomEvent,
    crypto,
    sessionStorage: session,
    fetch: send,
  };
  runInNewContext(page.split("<script>")[1]!.split("</script>")[0]!, context);
  const text = elements.get("text")!;
  return {
    text,
    events,
    go: elements.get("go")!,
    openThread: (id: string) => (context as unknown as { openThread(id: string): void }).openThread(id),
    receive: (event: object) => (context as unknown as { receive(event: object): void }).receive(event),
    state: elements.get("state")!,
    type(value: string) {
      text.value = value;
      (text.oninput as () => void)();
    },
    submit: () =>
      (elements.get("form")!.onsubmit as (event: object) => Promise<void>)({ preventDefault() {} }),
  };
}

test("each chat keeps its own draft, also when the page is loaded again", async () => {
  const session = storage();
  const first = chat(session);
  first.type("for the main chat");
  first.openThread("7");
  assert.equal(first.text.value, "");
  first.type("for the side chat");
  first.openThread("main");
  assert.equal(first.text.value, "for the main chat");

  const second = chat(session, "#thread/7");
  assert.equal(second.text.value, "for the side chat");
  await second.submit();
  assert.equal(second.text.value, "");
  assert.equal(chat(session, "#thread/7").text.value, "");
  assert.equal(chat(session).text.value, "for the main chat");
  assert.equal(chat(storage({ "zorro:drafts": "not json" })).text.value, "");
});

test("the chat says when a message leaves and whether it was accepted", async () => {
  const session = storage();
  const good = chat(session, "#thread/7");
  good.type("Hello");
  await good.submit();
  assert.deepEqual(
    good.events.map(({ type }) => type),
    ["zorro-sending", "zorro-accepted", "zorro-sent"],
  );
  const { id, ...message } = good.events[0]!.detail as { id: string };
  assert.deepEqual(message, { thread: "7", text: "Hello", attachments: 0 });
  assert.equal((good.events[1]!.detail as { id: string }).id, id);

  const bad = chat(session, "", () => Promise.reject(new Error("offline")));
  bad.type("Hello");
  await bad.submit();
  assert.deepEqual(
    bad.events.map(({ type }) => type),
    ["zorro-sending", "zorro-unsent"],
  );
  assert.equal(chat(session).text.value, "Hello", "what was not sent is still a draft");
});

test("the button stops a reply, and dots show only while there is nothing else to show", () => {
  const { go, receive, state, type } = chat(storage());
  const live = {
    type: "live",
    busy: true,
    text: "",
    tools: [] as string[],
    waiting: false,
    compacting: false,
  };
  receive(live);
  assert.deepEqual([go.textContent, go.className], ["Stop", "stop"]);
  assert.equal(state.textContent, "Thinking…");
  assert.ok(state.classes.has("thinking"));
  type("One more thing");
  assert.deepEqual([go.textContent, go.className], ["Send", ""]);
  for (const change of [{ tools: ["web_search"] }, { text: "Well" }, { busy: false }]) {
    receive({ ...live, ...change });
    assert.ok(!state.classes.has("thinking"), JSON.stringify(change));
  }
});

/** Runs nav.js on a page that has every element it asks for, except those in `without`. */
async function nav({
  answer = () => new Response(null, { status: 404 }),
  approvals,
  without = [],
  globals = {},
}: {
  answer?: (path: string) => Response;
  approvals?: { served: boolean; count: number };
  without?: string[];
  globals?: Record<string, unknown>;
} = {}) {
  const listeners = new Map<string, Listener[]>();
  const elements = new Map([["approvals-page", new Element("a")]]);
  elements.get("approvals-page")!.setAttribute("href", "/approvals");
  const get = (id: string) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id)!;
  };
  const asked: string[] = [];
  const window: Record<string, unknown> = {
    zorroApprovals: approvals,
    addEventListener: (type: string, listener: Listener) =>
      void listeners.set(type, [...(listeners.get(type) ?? []), listener]),
  };
  let tick = () => {};
  runInNewContext(read("nav.js"), {
    document: {
      body: new Element(),
      getElementById: (id: string) => (without.includes(id) ? null : get(id)),
      createElement: () => new Element(),
      querySelectorAll: () => [],
      addEventListener() {},
    },
    window,
    setInterval: (run: () => void) => {
      tick = run;
    },
    queueMicrotask,
    get: () => new Promise(() => {}),
    fetch: async (path: string) => {
      asked.push(path);
      return answer(path);
    },
    ...globals,
  });
  await setTimeout(5);
  const tell = async (type: string, detail: object = {}) => {
    for (const listener of listeners.get(type) ?? []) listener({ detail });
    await setTimeout(5);
  };
  return {
    asked,
    get,
    tell,
    tick: async () => {
      tick();
      await setTimeout(5);
    },
    /** What approvals.js does when its count changes. */
    count: (served: boolean, count: number) => {
      window.zorroApprovals = { served, count };
      return tell("zorro-approvals");
    },
    menu: () => [get("approvals").textContent, get("approvals-page").textContent],
    line: () => (get("waiting").hidden ? undefined : [get("waiting").textContent, get("waiting").href]),
  };
}

const oneAction = (path: string) =>
  path === "/actions"
    ? Response.json({ actions: [{ status: "pending" }, { status: "denied" }] })
    : new Response(null, { status: 404 });

test("the menu and the line below the chat follow the count of all approvals without asking for it", async () => {
  const page = await nav({ answer: oneAction, approvals: { served: true, count: 3 } });
  assert.deepEqual(page.menu(), ["Actions", "Approvals (3)"]);
  assert.deepEqual(page.line(), ["3 requests need your approval", "/approvals"]);
  const urgent = () => ["approvals", "approvals-page"].filter((id) => page.get(id).className === "urgent");
  assert.deepEqual(urgent(), ["approvals-page"], "only the link with the count stands out");
  await page.count(true, 1);
  assert.deepEqual(page.menu(), ["Actions", "Approvals (1)"]);
  assert.deepEqual(page.line(), ["1 request needs your approval", "/approvals"]);
  await page.count(true, 0);
  assert.deepEqual([page.menu(), page.line()], [["Actions", "Approvals"], undefined]);
  assert.deepEqual(urgent(), []);
  await page.tick();
  await page.tell("zorro-event", { type: "message", message: { role: "zorro" } });
  assert.deepEqual(page.asked, []);
  assert.equal(page.get("approvals-page").hidden, false);

  // Switched off while the page was open, or before nav.js had loaded.
  await page.count(false, 0);
  const late = await nav({ answer: oneAction, approvals: { served: false, count: 0 } });
  for (const off of [page, late]) {
    assert.deepEqual(off.menu(), ["Actions (1)", "Approvals"]);
    assert.deepEqual(off.line(), ["1 action needs your approval", "/desk#actions"]);
    assert.equal(off.get("approvals-page").hidden, true);
  }
});

test("without the approvals page the menu has no link to it, and local actions are still counted", async () => {
  const menuWith = async (served: boolean) => {
    const client = clientPages(clientRoutes(), (path) => served || path !== "/approvals");
    const html = await (await client(new Request("http://localhost/")))!.text();
    const menu = /<nav id="pages"[\s\S]*?<\/nav>/.exec(html)![0];
    return Array.from(menu.matchAll(/href="([^"]+)"/g), ([, href]) => href);
  };
  const all = await menuWith(true);
  assert.ok(all.includes("/approvals") && all.includes("/desk#actions"));
  assert.deepEqual(
    await menuWith(false),
    all.filter((href) => href !== "/approvals"),
  );

  // As when approvals.js is not installed either.
  const page = await nav({ answer: oneAction, without: ["approvals-page"] });
  assert.deepEqual(page.asked, ["/actions"]);
  assert.equal(page.get("approvals").textContent, "Actions (1)");
  assert.deepEqual(page.line(), ["1 action needs your approval", "/desk#actions"]);
  await page.tick();
  assert.deepEqual(page.asked, ["/actions", "/actions"]);
});

test("a sent message shows at once and gives way to the server's copy, not to an older one", async () => {
  const log = new Element();
  const live = new Element();
  log.append(live);
  const { tell } = await nav({
    globals: { thread: "main", items: new Map([["5", {}]]), atLatest: true, live, log },
  });
  const shown = () => log.children.filter((row) => row !== live).map((row) => row.children[0]!.textContent);
  const owner = (id: string, text: string) => ({ id, role: "owner", text });

  await tell("zorro-sending", { id: "a", thread: "main", text: "Yes", attachments: 0 });
  await tell("zorro-sending", { id: "b", thread: "main", text: "", attachments: 2 });
  assert.deepEqual(shown(), ["Yes", "2 files"]);
  assert.equal(log.children.at(-1), live, "they come before the answer being written");
  await tell("zorro-accepted", { id: "a" });
  assert.equal(log.children[0]!.children[1]!.children[0]!.textContent, "Sent");

  // The same words, from before.
  await tell("zorro-event", { type: "history", marks: {}, messages: [owner("4", "Yes")] });
  assert.deepEqual(shown(), ["Yes", "2 files"]);
  // What the page makes up when it opens another chat.
  await tell("zorro-event", { type: "history", messages: [owner(String(Number.MAX_SAFE_INTEGER), "")] });
  assert.deepEqual(shown(), ["Yes", "2 files"]);
  await tell("zorro-event", { type: "message", message: owner("6", "Yes") });
  assert.deepEqual(shown(), ["2 files"]);
  await tell("zorro-unsent", { id: "b" });
  assert.deepEqual(shown(), []);
});
