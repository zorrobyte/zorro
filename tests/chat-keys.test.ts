/**
 * The shortcuts of keys.js: which key does what and when it is left alone, on a page of stand-ins, and the same on the
 * real chat and desk in the installed Chrome. Without macOS, Google Chrome or playwright-core the latter are skipped.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { runInNewContext } from "node:vm";
import { clientRoutes } from "../app/assets.ts";

const PUBLIC = join(import.meta.dirname, "../app/public");
const read = (file: string) => readFileSync(join(PUBLIC, file), "utf8");
const script = read("keys.js");

// ---- A page of stand-ins ----

interface Row {
  id: string;
  label: string;
  keys: string[];
  text: string;
  run(): void;
}

class Part {
  [property: string]: unknown;
  readonly name: string;
  readonly log: string[];
  tagName = "DIV";
  hidden = false;
  disabled = false;
  checked = false;
  value = "";
  selectionStart = 0;
  selectionEnd = 0;
  childElementCount = 0;
  offsetParent: object | null = {};
  dataset: Record<string, string> = {};
  classes = new Set<string>();
  classList = { contains: (name: string) => this.classes.has(name) };
  constructor(name: string, log: string[]) {
    this.name = name;
    this.log = log;
  }
  click() {
    this.log.push(`click ${this.name}`);
  }
  focus() {
    this.log.push(`focus ${this.name}`);
  }
  select() {}
  dispatchEvent({ type }: Event) {
    this.log.push(`${type} ${this.name}`);
  }
}

const press = (key: string, more: object = {}) => ({
  key,
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  isComposing: false,
  repeat: false,
  defaultPrevented: false,
  preventDefault() {
    this.defaultPrevented = true;
  },
  ...more,
});
type Press = ReturnType<typeof press>;
const cmd = (key: string, more: object = {}) => press(key, { metaKey: true, ...more });
const ctrl = (key: string, more: object = {}) => press(key, { ctrlKey: true, ...more });

const CHAT = ["form", "text", "go", "status", "words", "here", "menu", "collapse", "scrim", "replying"];
const ELECTRON = "Mozilla/5.0 Chrome/140.0.0.0 Electron/38.0.0 Safari/537.36";

/** Runs keys.js on a page. The chat starts with an answer being written, and with nothing in the way of stopping it. */
function open({
  path = "/",
  ids = path === "/" ? CHAT : [],
  platform = "MacIntel",
  userAgent = "Mozilla/5.0 Chrome/140.0.0.0 Safari/537.36",
  framed = false,
  globals = {},
}: {
  path?: string;
  ids?: string[];
  platform?: string;
  userAgent?: string;
  framed?: boolean;
  globals?: Record<string, unknown>;
} = {}) {
  const log: string[] = [];
  const parts = new Map(ids.map((id) => [id, new Part(id, log)]));
  const get = (id: string) => parts.get(id)!;
  if (parts.has("text")) {
    get("text").tagName = "TEXTAREA";
    get("words").tagName = "INPUT";
    get("go").classes.add("stop");
    get("status").dataset.state = "working";
    get("replying").hidden = true;
    get("menu").offsetParent = null;
  }
  /** Selectors for which the page has an element at this moment. */
  const showing = new Map<string, object>();
  const body = new Part("body", log);
  const document = {
    body,
    hidden: false,
    fullscreenElement: null as object | null,
    activeElement: (parts.get("text") ?? body) as Part,
    getElementById: (id: string) => parts.get(id) ?? null,
    querySelector: (selectors: string) =>
      selectors
        .split(", ")
        .map((selector) => showing.get(selector))
        .find(Boolean) ?? null,
  };
  const listeners: { run: (event: Press) => void; capture: boolean }[] = [];
  const selection = { text: "", toString: () => selection.text };
  const window: Record<string, unknown> = {
    addEventListener: (type: string, run: (event: Press) => void, capture = false) => {
      assert.equal(type, "keydown");
      listeners.push({ run, capture });
    },
    getSelection: () => selection,
    zorroSearch: () => log.push("search"),
    ...globals,
  };
  window.parent = framed ? {} : window;
  runInNewContext(script, {
    window,
    document,
    navigator: { platform, userAgent },
    location: { pathname: path, assign: (to: string) => log.push(`go ${to}`) },
    Event,
  });
  /** What happened since the last look. */
  const happened = () => log.splice(0);
  return {
    body,
    document,
    get,
    listeners,
    selection,
    showing,
    window,
    happened,
    /** Presses a key, which `others` hear of after the capture phase of the window. */
    press(event: Press, others: (event: Press) => void = () => {}) {
      for (const { run, capture } of listeners) if (capture) run(event);
      others(event);
      for (const { run, capture } of listeners) if (!capture) run(event);
      return { taken: event.defaultPrevented, did: happened() };
    },
    rows: () => [...(window.zorroKeys as { rows(): Row[] }).rows()],
  };
}

const LEFT = { taken: false, did: [] };
const STOPPED = { taken: true, did: ["click go"] };

test("Cmd+J leads to the chat, and in the chat to the message box", () => {
  const chat = open();
  assert.deepEqual(chat.press(cmd("j")), { taken: true, did: ["focus text"] });
  assert.deepEqual(chat.press(cmd("j", { repeat: true })), { taken: true, did: [] }, "once while it is held");
  chat.body.classes.add("browsing");
  assert.deepEqual(chat.press(cmd("j")).did, ["click scrim", "focus text"], "the drawer would cover it");

  const desk = open({ path: "/desk" });
  assert.deepEqual(desk.press(cmd("j")), { taken: true, did: ["go /"] });
  for (const tagName of ["INPUT", "TEXTAREA", "SELECT"]) {
    desk.document.activeElement.tagName = tagName;
    assert.deepEqual(desk.press(cmd("j")), LEFT, `what is written in a ${tagName} would be lost`);
  }
});

test("Cmd+Shift+K searches in the open chat, wherever the search box is", () => {
  const chat = open();
  const here = () => chat.press(cmd("K", { shiftKey: true }));
  assert.deepEqual(here(), { taken: true, did: ["focus words"] });
  assert.equal(chat.get("here").checked, true);

  chat.get("menu").offsetParent = {};
  assert.deepEqual(here().did, ["click menu", "focus words"], "a narrow screen opens the drawer");
  chat.body.classes.add("browsing");
  assert.deepEqual(here().did, ["focus words"], "and does not close it again");
  chat.body.classes.delete("browsing");
  chat.get("menu").offsetParent = null;
  chat.body.classes.add("side-closed");
  assert.deepEqual(here().did, ["click collapse", "focus words"], "a folded column opens");
  chat.body.classes.delete("side-closed");

  chat.get("here").checked = false;
  chat.get("words").value = "ferry";
  assert.deepEqual(here().did, ["change here", "focus words"], "hits from all chats are looked for again");
  assert.deepEqual(
    open({ path: "/desk" }).press(cmd("K", { shiftKey: true })),
    LEFT,
    "no chat is open there",
  );
});

test("Shift+Escape goes to the message box, also from a search or a selection", () => {
  const chat = open();
  chat.document.activeElement = chat.get("words");
  chat.get("words").value = "ferry";
  chat.selection.text = "noon";
  assert.deepEqual(chat.press(press("Escape", { shiftKey: true })), { taken: true, did: ["focus text"] });
  assert.deepEqual(open({ path: "/desk" }).press(press("Escape", { shiftKey: true })), LEFT);
});

test("Escape stops an answer only while one is being written", () => {
  const chat = open();
  const go = chat.get("go");
  const status = chat.get("status");
  assert.deepEqual(chat.press(press("Escape")), STOPPED);
  chat.document.activeElement = chat.body;
  assert.deepEqual(chat.press(press("Escape")), STOPPED, "the focus can be on nothing");
  assert.deepEqual(chat.press(press("Escape", { repeat: true })).did, [], "not again while it is held");

  for (const state of ["idle", "waiting"]) {
    status.dataset.state = state;
    assert.deepEqual(chat.press(press("Escape")), LEFT, state);
  }
  status.dataset.state = "working";
  go.classes.delete("stop");
  assert.deepEqual(chat.press(press("Escape")), LEFT, "with a draft the button sends");
  go.classes.add("stop");
  for (const property of ["hidden", "disabled"]) {
    go[property] = true;
    assert.deepEqual(chat.press(press("Escape")), LEFT, property);
    go[property] = false;
  }
  assert.deepEqual(chat.press(press("Escape")), STOPPED);
});

test("Escape stops nothing while it has something else to close, or the owner is busy with text", () => {
  const cases: Record<string, (chat: ReturnType<typeof open>) => void> = {
    "a selection in the page": ({ selection }) => {
      selection.text = "noon";
    },
    "a selection in the draft": ({ get }) => {
      get("text").selectionEnd = 3;
    },
    "a search that is typed": ({ get }) => {
      get("words").value = "ferry";
    },
    "the focus in the search box": ({ document, get }) => {
      document.activeElement = get("words");
    },
    "a reply that is prepared": ({ get }) => {
      get("replying").hidden = false;
    },
    "the full screen": ({ document }) => {
      document.fullscreenElement = {};
    },
    "a hidden page": ({ document }) => {
      document.hidden = true;
    },
    "the search of finder.js": ({ showing }) => {
      showing.set("zorro-finder", { shadowRoot: { querySelector: () => ({}) } });
    },
  };
  for (const selector of [
    "dialog[open]",
    "[popover]:popover-open",
    "details.menu[open]",
    "body.browsing",
    "#voice-ask:not([hidden])",
    "#voice-panel:not([hidden])",
    "#voice-mic.on",
    "#voice-live.on",
    "#zorro-call:not([hidden])",
  ])
    cases[selector] = ({ showing }) => void showing.set(selector, {});
  for (const [name, arrange] of Object.entries(cases)) {
    const chat = open();
    arrange(chat);
    assert.deepEqual(chat.press(press("Escape")), LEFT, name);
  }
  for (const more of [{ isComposing: true }, { keyCode: 229 }, { altKey: true }, { metaKey: true }])
    assert.deepEqual(open().press(press("Escape", more)), LEFT, JSON.stringify(more));
});

test("a key that another part handles is not used twice", () => {
  const handled = (event: Press) => event.preventDefault();
  for (const event of [cmd("j"), cmd("k", { shiftKey: true }), press("Escape")])
    assert.deepEqual(open().press(event, handled).did, []);

  // voice.js ends a dictation without saying so. Afterwards nothing shows that there was one.
  const chat = open();
  chat.showing.set("#voice-mic.on", {});
  const endDictation = () => void chat.showing.delete("#voice-mic.on");
  assert.deepEqual(chat.press(press("Escape"), endDictation), LEFT);
  assert.deepEqual(chat.press(press("Escape")), STOPPED, "the next one is free");
});

test("the keys of other parts, of text editing and of a covered page are left alone", () => {
  const chat = open({ userAgent: ELECTRON });
  for (const event of [
    cmd("k"),
    cmd("o", { shiftKey: true }),
    cmd("b"),
    cmd(","),
    ctrl("j"),
    ctrl("K", { shiftKey: true }),
    ctrl("p"),
    cmd("j", { shiftKey: true }),
    cmd("j", { altKey: true }),
    cmd("p", { shiftKey: true }),
    cmd("j", { ctrlKey: true }),
    press("j"),
    { ...press(""), key: undefined as unknown as string },
  ])
    assert.deepEqual(chat.press(event), LEFT, JSON.stringify(event));
  chat.showing.set("dialog[open]", {});
  for (const event of [cmd("j"), cmd("k", { shiftKey: true }), cmd("p")])
    assert.deepEqual(chat.press(event), LEFT, event.key);
});

test("Cmd+P prints in a browser, and finds files in the desktop app unless a document is on show", () => {
  assert.deepEqual(open().press(cmd("p")), LEFT);
  assert.deepEqual(open({ path: "/gallery" }).press(cmd("p")), LEFT);

  const app = open({ userAgent: ELECTRON });
  assert.deepEqual(app.press(cmd("p")), { taken: true, did: ["search"] });
  app.showing.set("iframe", {});
  assert.deepEqual(app.press(cmd("p")), LEFT);

  const gallery = open({ path: "/gallery", userAgent: ELECTRON });
  const field = new Part("find", []);
  let focused = 0;
  field.focus = () => void focused++;
  gallery.showing.set("input#find", field);
  assert.deepEqual(gallery.press(cmd("p")), { taken: true, did: [] });
  assert.equal(focused, 1);
  field.offsetParent = null;
  assert.deepEqual(gallery.press(cmd("p")).did, ["search"], "a file is open, and its search box hidden");
});

test("off the Mac the keys are the same with Ctrl", () => {
  const chat = open({ platform: "Win32" });
  assert.deepEqual(chat.press(ctrl("j")).did, ["focus text"]);
  assert.deepEqual(chat.press(ctrl("K", { shiftKey: true })).did, ["focus words"]);
  assert.deepEqual(chat.press(cmd("j")), LEFT);
  assert.deepEqual(chat.press(ctrl("j", { altKey: true })), LEFT, "AltGr writes a letter");
});

test("the rows name what works on the page, in its language, and do the same as the keys", () => {
  const texts = (page: ReturnType<typeof open>) => page.rows().map(({ id, text }) => [id, text]);
  const chat = open();
  assert.deepEqual(texts(chat), [
    ["chat", "⌘J"],
    ["here", "⇧⌘K"],
    ["compose", "⇧Esc"],
    ["stop", "Esc"],
  ]);
  assert.deepEqual([...chat.rows()[1]!.keys], ["⇧", "⌘", "K"]);
  assert.deepEqual(
    chat.rows().map(({ label }) => label),
    ["Open the chat", "Search in this chat", "Go to the message box", "Stop the answer"],
  );
  assert.deepEqual(texts(open({ platform: "Linux x86_64", userAgent: ELECTRON })), [
    ["chat", "Ctrl+J"],
    ["here", "Ctrl+Shift+K"],
    ["compose", "Shift+Esc"],
    ["stop", "Esc"],
    ["files", "Ctrl+P"],
  ]);
  assert.deepEqual(texts(open({ path: "/desk" })), [["chat", "⌘J"]]);

  const stop = chat.rows().at(-1)!;
  stop.run();
  assert.deepEqual(chat.happened(), ["click go"]);
  chat.get("go").classes.delete("stop");
  stop.run();
  assert.deepEqual(chat.happened(), [], "from a list it must not send the draft either");

  const known: Record<string, string> = { "key.shift": "Mayús", "shortcut.chat": "Abrir el chat" };
  const zorroLanguage = { t: (key: string) => known[key] ?? key };
  const spanish = open({ platform: "Win32", globals: { zorroLanguage } });
  assert.deepEqual([spanish.rows()[0]!.label, spanish.rows()[1]!.text], ["Abrir el chat", "Ctrl+Mayús+K"]);
  assert.equal(spanish.rows()[1]!.label, "Search in this chat");
});

test("a frame gets no shortcuts, and a page that loads the file twice gets them once", () => {
  const framed = open({ framed: true });
  assert.deepEqual([framed.listeners.length, framed.window.zorroKeys], [0, undefined]);
  const again = open({ globals: { zorroKeys: {} } });
  assert.equal(again.listeners.length, 0);
});

// ---- The real pages ----

const playwright = await import("playwright-core").catch(() => undefined);
const program = "Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const chrome = [join("/", program), join(homedir(), program)].find((path) => existsSync(path));
const skip =
  process.platform !== "darwin"
    ? "needs macOS"
    : !chrome
      ? "Google Chrome is not installed"
      : !playwright
        ? "playwright-core is not installed"
        : false;
const options = { skip, timeout: 60_000 };

const SHELL = '<script src="/shell.js" defer></script>';
const KEYS = '<script src="/keys.js" defer></script>';
const history = {
  type: "history",
  messages: [{ id: "1", role: "zorro", text: "The ferry leaves at noon.", at: 1 }],
  older: false,
  marks: { deleted: [], hidden: [], reactions: {}, checks: {} },
};
const answers: Record<string, unknown> = {
  "/threads": {
    threads: [{ id: "main", title: "Main chat", pinned: false, archived: false, busy: false, unread: 0 }],
  },
  "/search": { results: [], more: false },
};

/** Opens a page of the app with keys.js, from a small server. */
async function visit(t: TestContext, path: string) {
  const pages = clientRoutes();
  const searches: string[] = [];
  const stops: unknown[] = [];
  const streams = new Set<ServerResponse>();
  const respond = async (method: string, url: URL, body: string): Promise<Response> => {
    if (url.pathname === "/keys.js")
      return new Response(script, { headers: { "content-type": "text/javascript; charset=utf-8" } });
    if (method === "POST" && url.pathname === "/stop") {
      stops.push(JSON.parse(body));
      return Response.json({});
    }
    const page = method === "GET" ? pages[`GET ${url.pathname}`] : undefined;
    if (page) {
      const response = page();
      if (!response.headers.get("content-type")?.startsWith("text/html")) return response;
      const html = await response.text();
      // The pages load the file themselves once it is in place.
      const whole = html.includes(KEYS) ? html : html.replace(SHELL, `${KEYS}\n${SHELL}`);
      assert.ok(whole.includes(KEYS));
      return new Response(whole, { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    if (method !== "GET" || !Object.hasOwn(answers, url.pathname))
      return new Response("Not found", { status: 404 });
    if (url.pathname === "/search") searches.push(url.search);
    return Response.json(answers[url.pathname]);
  };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/events") {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify(history)}\n\n`);
      streams.add(response);
      response.on("close", () => streams.delete(response));
      return;
    }
    let body = "";
    for await (const chunk of request) body += chunk;
    const answer = await respond(request.method ?? "GET", url, body);
    const bytes = Buffer.from(await answer.arrayBuffer());
    if (!response.destroyed) response.writeHead(answer.status, Object.fromEntries(answer.headers)).end(bytes);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;

  const browser = await playwright!.chromium.launch({ executablePath: chrome, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(origin + path);
  await page.waitForFunction("typeof window.zorroKeys === 'object'");
  return {
    errors,
    origin,
    page,
    searches,
    stops,
    focused: () => page.evaluate("document.activeElement.id"),
    has: (name: string) => page.evaluate(`document.body.classList.contains(${JSON.stringify(name)})`),
    /** Tells the chat how the answer is coming along, and waits until its header shows it. */
    async live(busy: boolean) {
      const event = { type: "live", busy, text: busy ? "Let me" : "", tools: [], waiting: false };
      for (const stream of streams) stream.write(`data: ${JSON.stringify(event)}\n\n`);
      await page.locator(`#status[data-state=${busy ? "working" : "idle"}]`).waitFor();
    },
  };
}

test("in the browser the keys reach the message box and the search in the open chat", options, async (t) => {
  const { errors, focused, has, page, searches } = await visit(t, "/");
  await page.getByText("The ferry leaves at noon.").waitFor();
  await page.evaluate("document.getElementById('collapse').click()");
  assert.equal(await has("side-closed"), true);
  await page.keyboard.press("ControlOrMeta+Shift+K");
  assert.deepEqual([await has("side-closed"), await focused()], [false, "words"]);
  await page.keyboard.insertText("ferry");
  await page.getByText("No messages found.").waitFor();
  assert.deepEqual(searches, ["?q=ferry&thread=main"]);

  await page.keyboard.press("Shift+Escape");
  assert.equal(await focused(), "text");
  assert.equal(await page.locator("#words").inputValue(), "ferry", "the search stays");
  await page.locator("#menu, #options").last().focus();
  await page.keyboard.press("ControlOrMeta+j");
  assert.equal(await focused(), "text");

  await page.setViewportSize({ width: 390, height: 800 });
  await page.keyboard.press("ControlOrMeta+Shift+K");
  assert.deepEqual([await has("browsing"), await focused()], [true, "words"]);
  await page.keyboard.press("ControlOrMeta+j");
  assert.deepEqual([await has("browsing"), await focused()], [false, "text"]);
  assert.deepEqual(errors, []);
});

test("in the browser Escape first closes what is open, and then stops the answer", options, async (t) => {
  const { errors, live, page, stops } = await visit(t, "/");
  await page.getByText("The ferry leaves at noon.").waitFor();
  await page.locator("#text").focus();
  await page.keyboard.press("Escape");
  await live(true);

  const search = page.getByRole("dialog", { name: "Search", exact: true });
  await page.keyboard.press("ControlOrMeta+k");
  await search.waitFor();
  await page.keyboard.press("Escape");
  await search.waitFor({ state: "hidden" });

  await page.locator("#list-options").click();
  await page.locator("#list-menu").waitFor();
  await page.keyboard.press("Escape");
  await page.locator("#list-menu").waitFor({ state: "hidden" });

  await page.locator("#voice-more").click();
  await page.locator("#voice-panel").waitFor();
  await page.keyboard.press("Escape");
  await page.locator("#voice-panel").waitFor({ state: "hidden" });

  await page.evaluate("getSelection().selectAllChildren(document.getElementById('log'))");
  await page.keyboard.press("Escape");
  await page.evaluate("getSelection().removeAllRanges()");

  await page.locator("#text").fill("One more thing");
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#text").inputValue(), "One more thing");
  await page.locator("#text").fill("");

  const stopped = page.waitForResponse((response) => response.url().endsWith("/stop"));
  await page.keyboard.press("Escape");
  await stopped;
  assert.deepEqual(stops, [{ thread: "main" }], "none of the earlier ones stopped it");

  await live(false);
  await page.keyboard.press("Escape");
  await page.keyboard.press("ControlOrMeta+k");
  await search.waitFor();
  assert.equal(stops.length, 1);
  assert.deepEqual(errors, []);
});

test("in the browser Cmd+J leads from the desk to the chat", options, async (t) => {
  const { errors, origin, page } = await visit(t, "/desk");
  await page.keyboard.press("ControlOrMeta+Shift+K");
  assert.equal(new URL(page.url()).pathname, "/desk");
  await page.keyboard.press("ControlOrMeta+j");
  await page.waitForURL(`${origin}/`);
  await page.locator("#text").waitFor();
  assert.deepEqual(errors, []);
});
