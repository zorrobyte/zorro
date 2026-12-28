/** The settings window: its script runs here on a small stand-in for the browser, with canned answers. */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { runInNewContext } from "node:vm";

const ROOT = join(import.meta.dirname, "..");
const script = readFileSync(join(ROOT, "app/public/settings.js"), "utf8");

interface Happening {
  type: string;
  target?: Element;
  key?: string;
  prevented?: boolean;
  stopped?: boolean;
  [property: string]: unknown;
}

let focused: Element | undefined;

/** Just enough of an element: a tree, attributes, focus and events that bubble. */
class Element {
  [property: string]: unknown;
  readonly tagName: string;
  parent: Element | undefined;
  children: Element[] = [];
  own = "";
  id = "";
  className = "";
  hidden = false;
  open = false;
  scrollTop = 0;
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  listeners: [string, (event: Happening) => unknown][] = [];

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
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
      const child = typeof kid === "string" ? new Element("#text") : kid;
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
  async dispatchEvent(event: Happening) {
    event.target ??= this;
    const results: unknown[] = [];
    for (let node: Element | undefined = this; node && !event.stopped; node = node.parent) {
      const handler = node[`on${event.type}`];
      if (typeof handler === "function") results.push(handler.call(node, event));
      for (const [type, listener] of node.listeners) if (type === event.type) results.push(listener(event));
    }
    await Promise.all(results);
    return !event.prevented;
  }
  click() {
    return this.dispatchEvent(happening("click"));
  }
  focus() {
    focused = this;
  }
  scrollIntoView() {}
  showModal() {
    assert.equal(this.open, false, "showModal throws on an open dialog");
    this.open = true;
  }
  close() {
    this.open = false;
    void this.dispatchEvent(happening("close"));
  }
  all(test: (element: Element) => boolean): Element[] {
    return this.children.flatMap((child) => [...(test(child) ? [child] : []), ...child.all(test)]);
  }
}

function happening(type: string, more: Record<string, unknown> = {}): Happening {
  const event: Happening = {
    type,
    ...more,
    preventDefault() {
      event.prevented = true;
    },
    stopPropagation() {
      event.stopped = true;
    },
  };
  return event;
}

type Answer = unknown | ((body: unknown) => unknown);

interface Options {
  /** Routes, keyed "/path". Anything else is served by no plugin. */
  answers?: Record<string, Answer>;
  stored?: Record<string, string>;
  protocol?: string;
  phone?: boolean;
  /** The page has a dark look only. */
  darkOnly?: boolean;
  /** What the owner says when asked. */
  agrees?: boolean;
  window?: Record<string, unknown>;
  navigator?: Record<string, unknown>;
}

function start(options: Options = {}) {
  const { answers = {}, stored = {}, protocol = "http:", phone = false, darkOnly = false } = options;
  focused = undefined;
  const storage = new Map(Object.entries(stored));
  const session = new Map<string, string>();
  const sent: { path: string; body: unknown }[] = [];
  const asked: string[] = [];
  const visited: string[] = [];
  const downloads: Blob[] = [];
  const html = new Element("html");
  const head = new Element("head");
  const body = new Element("body");
  html.append(head, body);
  const look = () => head.children.find((child) => child.id === "zorro-look")!.textContent;
  const document = {
    head,
    body,
    get activeElement() {
      return focused ?? body;
    },
    createElement: (tag: string) => new Element(tag),
    getElementById: (id: string) => html.all((element) => element.id === id)[0] ?? null,
    addEventListener: (type: string, listener: (event: Happening) => unknown) =>
      html.addEventListener(type, listener),
  };
  const context: Record<string, unknown> = {
    document,
    navigator: { language: "en-US", languages: ["en-US"], platform: "MacIntel", ...options.navigator },
    location: { protocol, assign: (to: string) => visited.push(to) },
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    },
    sessionStorage: { setItem: (key: string, value: string) => session.set(key, value) },
    addEventListener() {},
    matchMedia: () => ({ matches: phone }),
    getComputedStyle: () => ({
      backgroundColor: !darkOnly && look().includes("color-scheme: light ") ? "white" : "black",
    }),
    confirm: (question: string) => {
      asked.push(question);
      return options.agrees ?? true;
    },
    setTimeout: () => 0,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    Blob,
    Event: class {
      type: string;
      constructor(type: string) {
        this.type = type;
      }
    },
    URL: {
      createObjectURL: (blob: Blob) => {
        downloads.push(blob);
        return "blob:chats";
      },
      revokeObjectURL() {},
    },
    fetch: async (path: string, init?: { method?: string; body?: string }) => {
      const parsed: unknown = init?.body === undefined ? undefined : JSON.parse(init.body);
      if (init?.method === "POST") sent.push({ path, body: parsed });
      if (!Object.hasOwn(answers, path)) return new Response("Not found", { status: 404 });
      if (init?.method === "HEAD") return new Response(null);
      const answer = answers[path];
      const result: unknown = typeof answer === "function" ? answer(parsed) : answer;
      return result instanceof Response ? result : Response.json(result);
    },
    ...options.window,
  };
  context.window = context;
  runInNewContext(script, context);

  const settings = context.zorroSettings as (route?: string) => Promise<void> | undefined;
  const dialog = () => document.getElementById("zorro-settings")!;
  const byClass = (name: string) => dialog().all((element) => element.className.split(" ").includes(name));
  const content = () => byClass("zs-body")[0]!;
  /** The row with this label. */
  const row = (label: string) => {
    const found = content().all(
      (element) =>
        element.className.split(" ").includes("zs-row") &&
        element.all(({ tagName }) => tagName === "B")[0]?.own === label,
    )[0];
    assert.ok(found, `There is no setting ${label} in: ${content().textContent}`);
    return found;
  };
  const control = (label: string, tag = "BUTTON") => {
    const node = row(label);
    const found = node.tagName === tag ? node : node.all(({ tagName }) => tagName === tag)[0];
    assert.ok(found, `${label} has no ${tag}`);
    return found;
  };
  return {
    settings,
    dialog,
    content,
    row,
    control,
    look,
    storage,
    session,
    sent,
    asked,
    visited,
    downloads,
    body,
    context,
    title: () => document.getElementById("zorro-settings-title")!.textContent,
    status: () => byClass("zs-status")[0]!.textContent,
    back: () => byClass("zs-back")[0]!,
    closeButton: () => byClass("zs-close")[0]!,
    categories: () => byClass("zs-list")[0]!,
    results: () => byClass("zs-list")[1]!,
    search: async (words: string) => {
      const input = dialog().all((element) => element.type === "search")[0]!;
      input.value = words;
      await input.dispatchEvent(happening("input"));
      return input;
    },
    choose: async (label: string, value: string) => {
      const select = control(label, "SELECT");
      select.value = value;
      await select.dispatchEvent(happening("change"));
    },
    press: async (key: string, on: Element = dialog(), more: Record<string, unknown> = {}) => {
      const event = happening("keydown", { key, ...more });
      await on.dispatchEvent(event);
      return event;
    },
  };
}

const preferences = {
  name: "Zorro",
  persona: "Be brief.",
  model: "local/small",
  thinking: "low",
  customized: false,
  warnings: [],
  models: [
    {
      id: "local/small",
      provider: "local",
      name: "Small",
      levels: ["off", "low"],
      images: false,
      context: 64000,
    },
    { id: "local/large", provider: "local", name: "Large", levels: ["high"], images: true, context: 128000 },
  ],
  links: [],
};
const capability = {
  kind: "calendar_create",
  description: "Adds an event.",
  standing: true,
  available: true,
  connector: "local",
  attended: "ask",
  unattended: "ask",
};
const actions = {
  actions: [],
  capabilities: [capability, { ...capability, kind: "email_send", standing: false }],
  permissions: [
    { id: "p1", kind: "calendar_create", connector: "local", scope: "Home", active: true, createdAt: 1 },
    { id: "p2", kind: "calendar_create", connector: "local", scope: "Old", active: false, createdAt: 1 },
  ],
  settings: { pendingHours: 72 },
  changes: [],
};
const computer = {
  enabled: true,
  open: true,
  control: "zorro",
  tasks: [{ id: "t1", text: "Find a boat", status: "running", at: 1 }],
  permissions: [{ id: "s1", site: "example.com", createdAt: 1 }],
};

const CATEGORIES = [
  "General",
  "Browser",
  "Connectors",
  "Computer use",
  "File system",
  "Dictation",
  "Wallet",
  "Passwords",
  "Permissions",
  "Messaging channels",
  "Devices",
  "Data controls",
  "Voice and avatar",
  "Help",
  "Log out",
];

test("the window is a labelled dialog with every category, and opens at the one asked for", async () => {
  const page = start({ answers: { "/preferences/state": preferences } });
  await page.settings();
  assert.equal(page.dialog().tagName, "DIALOG");
  assert.equal(page.dialog().open, true);
  assert.equal(page.dialog().getAttribute("aria-labelledby"), "zorro-settings-title");
  assert.deepEqual(
    page.categories().children.map((button) => button.textContent),
    CATEGORIES,
  );
  assert.equal(page.title(), "General");

  for (const [route, title] of [
    ["permissions", "Permissions"],
    ["Computer use", "Computer use"],
    ["connections", "Connectors"],
    ["general/shortcuts", "Keyboard shortcuts"],
    ["general/constructor", "General"],
    ["nonsense", "General"],
  ] as const) {
    await page.settings(route);
    assert.equal(page.title(), title, route);
  }
  // Opening again does not build a second window.
  assert.equal(page.body.all(({ id }) => id === "zorro-settings").length, 1);
  const current = page
    .categories()
    .children.filter((button) => button.getAttribute("aria-current") === "page");
  assert.deepEqual(
    current.map((button) => button.textContent),
    ["General"],
  );
});

test("every category opens with all plugins off, and has no control that does nothing", async () => {
  const page = start();
  await page.settings();
  for (const [index, label] of CATEGORIES.entries()) {
    await page.categories().children[index]!.click();
    await sleep(1);
    assert.equal(page.title(), label);
    const parts = page.content().all(() => true);
    assert.ok(
      !page.content().textContent.includes("Try again"),
      `${label} failed: ${page.content().textContent}`,
    );
    assert.ok(parts.length > 2, `${label} is empty`);
    for (const part of parts) {
      if (part.tagName === "BUTTON" && part.type !== "submit")
        assert.equal(typeof part.onclick, "function", `${label}: ${part.textContent}`);
      if (part.tagName === "SELECT") assert.equal(typeof part.onchange, "function", label);
      // Links to pages that nothing serves have become a note.
      if (part.tagName === "A") assert.match(String(part.href), /^\/desk/, label);
    }
  }
});

test("what has no feature behind it is marked as unavailable", async () => {
  const page = start({ answers: { "/preferences/state": preferences } });
  for (const [route, label] of [
    ["general", "Your account"],
    ["general", "Interface language"],
    ["wallet", "Wallet and payments"],
    ["passwords", "Saved passwords"],
    ["computer", "Control of your screen"],
    ["files", "Other folders on your computer"],
    ["devices", "Signed-in devices"],
    ["voice", "Picture or talking face"],
    ["logout", "Log out"],
  ] as const) {
    await page.settings(route);
    assert.match(page.row(label).textContent, /Unavailable/, label);
    assert.equal(page.row(label).all(({ tagName }) => tagName === "BUTTON").length, 0, label);
  }
});

test("Escape goes back before it closes, and stays away from the page below", async () => {
  const page = start({ answers: { "/preferences/state": preferences } });
  await page.settings("general/personality");
  assert.equal(page.back().getAttribute("aria-label"), "Back to General");
  let reached = 0;
  page.body.addEventListener("keydown", () => reached++);
  const event = await page.press("Escape");
  await sleep(1);
  assert.equal(page.title(), "General");
  assert.equal(page.dialog().open, true);
  assert.equal(event.prevented, true);
  await page.press("Escape");
  assert.equal(page.dialog().open, false);
  assert.equal(reached, 0);

  await page.settings("help");
  await page.closeButton().click();
  assert.equal(page.dialog().open, false);
});

test("a press outside closes the window, but not a selection that ends there", async () => {
  const page = start();
  await page.settings("help");
  await page.content().dispatchEvent(happening("pointerdown"));
  await page.dialog().click();
  assert.equal(page.dialog().open, true);
  await page.dialog().dispatchEvent(happening("pointerdown"));
  await page.dialog().click();
  assert.equal(page.dialog().open, false);
});

test("on a phone the categories come first and Back returns to them", async () => {
  const page = start({ phone: true });
  await page.settings();
  assert.equal(page.dialog().dataset.view, "list");
  await page.categories().children[13]!.click();
  assert.equal(page.dialog().dataset.view, "page");
  await page.back().click();
  assert.equal(page.dialog().dataset.view, "list");
  assert.equal(focused?.textContent, "Help");
  await page.press("Escape");
  assert.equal(page.dialog().open, false);
  await page.settings("wallet");
  assert.equal(page.dialog().dataset.view, "page");
});

test("search finds settings by other words and opens the page they are on", async () => {
  const page = start({ answers: { "/preferences/state": preferences } });
  await page.settings();
  const input = await page.search("dark");
  assert.equal(page.categories().hidden, true);
  assert.match(page.results().textContent, /1 found.*Theme.*General/);
  await page.press("Enter", input);
  await sleep(1);
  assert.match(page.row("Theme").className, /zs-found/);

  await page.search("hotkeys");
  await page.results().children[1]!.click();
  assert.equal(page.title(), "Keyboard shortcuts");
  await page.search("zzz");
  assert.match(page.results().textContent, /No settings found/);
  // Escape clears the search first.
  await page.press("Escape", input);
  assert.equal(page.categories().hidden, false);
  assert.equal(page.dialog().open, true);
});

test("only the changed preference is sent, and unsaved text is not lost by accident", async () => {
  const saved = { ...preferences };
  const page = start({
    agrees: false,
    answers: {
      "/preferences/state": () => saved,
      "/preferences": (body: unknown) => Object.assign(saved, body),
    },
  });
  await page.settings("general/name");
  const input = page.content().all(({ tagName }) => tagName === "INPUT")[0]!;
  const form = page.content().all(({ tagName }) => tagName === "FORM")[0]!;
  const save = form.all(({ type }) => type === "submit")[0]!;
  assert.equal(save.disabled, true);
  input.value = "Diego";
  await input.dispatchEvent(happening("input"));
  assert.equal(save.disabled, false);

  await page.back().click();
  assert.equal(page.title(), "Name");
  await page.closeButton().click();
  assert.equal(page.dialog().open, true);
  assert.equal(page.asked.length, 2);

  await form.dispatchEvent(happening("submit"));
  assert.deepEqual(page.sent, [{ path: "/preferences", body: { name: "Diego" } }]);
  assert.equal(page.status(), "Saved.");
  await page.back().click();
  assert.match(page.row("Name").textContent, /Diego/);
  assert.equal(page.asked.length, 2);
});

test("another model brings its own thinking levels", async () => {
  const page = start({ answers: { "/preferences/state": preferences, "/preferences": preferences } });
  await page.settings("general/model");
  const [model, thinking] = page.content().all(({ tagName }) => tagName === "SELECT");
  assert.equal(thinking!.value, "low");
  model!.value = "local/large";
  await model!.dispatchEvent(happening("change"));
  assert.equal(thinking!.value, "high");
  await page
    .content()
    .all(({ tagName }) => tagName === "FORM")[0]!
    .dispatchEvent(happening("submit"));
  assert.deepEqual(page.sent, [{ path: "/preferences", body: { model: "local/large", thinking: "high" } }]);
});

test("appearance is applied with CSS, kept in the browser and restored on the next page", async () => {
  const page = start();
  assert.equal(page.look(), "");
  await page.settings();
  assert.equal(page.look(), "", "trying the looks leaves nothing behind");
  await page.choose("Theme", "dark");
  await page.choose("Text size", "1.15");
  await page.control("Reduce motion").click();
  assert.equal(page.control("Reduce motion").getAttribute("aria-checked"), "true");
  for (const rule of [/color-scheme: dark !important/, /zoom: 1\.15/, /animation: none/])
    assert.match(page.look(), rule);
  const next = start({ stored: Object.fromEntries(page.storage) });
  assert.equal(next.look(), page.look());

  const dark = start({ darkOnly: true });
  await dark.settings();
  assert.match(dark.row("Theme").textContent, /Unavailable/);
  const odd = start({ stored: { "zorro.look.size": "9} body {display:none", "zorro.look.theme": "odd" } });
  assert.equal(odd.look(), "");
});

test("permission scopes: unattended work is never looser, and allowing asks first", async () => {
  const state = structuredClone(actions);
  const answers = {
    "/actions": () => state,
    "/actions/rule": (body: unknown) => {
      Object.assign(state.capabilities[0]!, body);
      return state;
    },
    "/actions/revoke": state,
    "/actions/settings": state,
    "/computer/state": computer,
  };
  const page = start({ answers });
  await page.settings("permissions");
  await page.choose("Unanswered requests expire after", "24");
  await page.control("Create calendar events").click();
  assert.equal(page.title(), "Create calendar events");
  await page.choose("When you ask for it", "deny");
  assert.deepEqual(page.sent, [
    { path: "/actions/settings", body: { pendingHours: 24 } },
    {
      path: "/actions/rule",
      body: { kind: "calendar_create", connector: "local", attended: "deny", unattended: "deny" },
    },
  ]);
  assert.equal(page.control("In unattended work", "SELECT").value, "deny");
  await page.choose("In unattended work", "allow");
  assert.equal(page.asked.length, 1);
  assert.equal(page.control("When you ask for it", "SELECT").value, "allow");

  await page.back().click();
  await page.control("Send email").click();
  const modes = page.control("When you ask for it", "SELECT").children.map(({ value }) => value);
  assert.deepEqual(modes, ["ask", "deny"]);

  await page.settings("permissions/grants");
  assert.ok(!page.content().textContent.includes("Old"));
  await page.control("Home").click();
  assert.deepEqual(page.sent.at(-1), { path: "/actions/revoke", body: { id: "p1" } });

  const refused = start({ answers, agrees: false });
  await refused.settings("permissions");
  await refused.control("Create calendar events").click();
  const select = refused.control("When you ask for it", "SELECT");
  const before = select.value;
  select.value = before === "allow" ? "ask" : "allow";
  if (select.value === "allow") {
    await select.dispatchEvent(happening("change"));
    assert.equal(select.value, before);
    assert.deepEqual(refused.sent, []);
  }
});

test("a choice the owner takes back, or the server refuses, does not stick", async () => {
  const page = start({
    agrees: false,
    answers: {
      "/actions": structuredClone(actions),
      "/actions/settings": () =>
        Response.json({ error: "Requests can wait between 1 and 168 hours." }, { status: 400 }),
    },
  });
  await page.settings("permissions");
  await page.choose("Unanswered requests expire after", "24");
  assert.equal(page.control("Unanswered requests expire after", "SELECT").value, "72");
  assert.equal(page.status(), "Requests can wait between 1 and 168 hours.");
  await page.control("Create calendar events").click();
  await page.choose("When you ask for it", "allow");
  assert.equal(page.control("When you ask for it", "SELECT").value, "ask");
  assert.equal(page.sent.length, 1);
});

test("the browser page stops work, revokes sites and only clears logins after asking", async () => {
  const answers = {
    "/computer": {},
    "/computer/state": computer,
    "/computer/stop": { ok: true },
    "/computer/clear": { ok: true },
    "/computer/revoke": { ok: true },
  };
  const page = start({ answers });
  await page.settings("browser");
  assert.match(page.row("Status").textContent, /Find a boat/);
  await page.control("Status").click();
  await page.control("Logins and browsing data").click();
  await page.control("Allowed websites").click();
  await page.control("example.com").click();
  assert.deepEqual(
    page.sent.map(({ path }) => path),
    ["/computer/stop", "/computer/clear", "/computer/revoke"],
  );
  assert.equal(page.asked.length, 1);

  const careful = start({ answers, agrees: false });
  await careful.settings("browser");
  await careful.control("Logins and browsing data").click();
  assert.deepEqual(careful.sent, []);

  const off = start({ answers: { "/computer/state": { enabled: false, problem: "Chrome is missing." } } });
  await off.settings("browser");
  assert.match(off.row("Browser").textContent, /Chrome is missing\..*Unavailable/);
});

test("connectors offer the sign-in as a link, and refuse an address that is not HTTPS", async () => {
  let url = "https://connect.example/start";
  const page = start({
    answers: {
      "/connections/state": {
        apps: [
          { toolkit: "gmail", name: "Gmail", connected: true, managed: true, status: "ACTIVE" },
          { toolkit: "slack", name: "Slack", connected: false, managed: false, status: "NONE" },
        ],
        requests: [],
      },
      "/connections/connect": () => ({ url }),
      "/connections/disconnect": { disconnected: true },
    },
  });
  await page.settings("connectors");
  await page.control("Slack").click();
  assert.equal(page.control("Slack", "A").href, url);
  await page.control("Gmail").click();
  url = "javascript:alert(1)";
  await page.control("Slack").click();
  assert.equal(page.status(), "The sign-in address is not valid.");
  assert.equal(page.row("Slack").all(({ tagName }) => tagName === "A").length, 0);
  assert.deepEqual(
    page.sent.map(({ path }) => path),
    ["/connections/connect", "/connections/disconnect", "/connections/connect"],
  );
});

test("channels send the Telegram owner, and lead to Connectors when the app is not connected", async () => {
  const page = start({
    answers: {
      "/api/channels": {
        channels: [
          {
            name: "telegram",
            title: "Telegram",
            about: "Chat.",
            enabled: false,
            connected: true,
            paused: false,
            owner: "",
          },
          { name: "gmail", title: "Gmail", about: "Mail.", enabled: false, connected: false, paused: false },
        ],
      },
    },
  });
  await page.settings("channels");
  page.control("Your numeric Telegram user ID", "INPUT").value = " 42 ";
  await page.control("Use Telegram").click();
  assert.deepEqual(page.sent, [
    { path: "/api/channels", body: { channel: "telegram", enabled: true, owner: "42" } },
  ]);
  await page.control("Connect Gmail first").click();
  assert.equal(page.title(), "Connectors");
});

test("voices and speed are stored where voice.js reads them, and online voices are never automatic", async () => {
  const spoken: { voice?: { voiceURI: string }; rate: number }[] = [];
  const voices = [
    { voiceURI: "cloud", name: "Cloud", lang: "en-US", localService: false },
    { voiceURI: "ana", name: "Ana", lang: "es-ES", localService: true },
  ];
  class SpeechSynthesisUtterance {
    rate = 1;
  }
  const page = start({
    window: {
      SpeechSynthesisUtterance,
      speechSynthesis: {
        getVoices: () => voices,
        cancel() {},
        speak: (utterance: { rate: number }) => spoken.push(utterance),
      },
    },
  });
  await page.settings("voice");
  await page.control("Preview").click();
  assert.match(page.status(), /No voice for your language/);
  assert.equal(spoken.length, 0);
  await page.choose("Voice", "cloud");
  const speed = page.control("Speed", "INPUT");
  speed.value = "1.3";
  await speed.dispatchEvent(happening("input"));
  assert.match(page.row("Speed").textContent, /1\.3×/);
  await page.control("Preview").click();
  assert.equal(spoken[0]!.voice!.voiceURI, "cloud");
  assert.equal(spoken[0]!.rate, 1.3);
  const voiceScript = readFileSync(join(ROOT, "app/public/voice.js"), "utf8");
  assert.match(voiceScript, /`zorro\.voice\.\$\{key\}`/);
  for (const [key, value] of [
    ["voice", "cloud"],
    ["rate", "1.3"],
  ] as const) {
    assert.equal(page.storage.get(`zorro.voice.${key}`), value);
    assert.ok(voiceScript.includes(`store.get("${key}")`), key);
  }
});

test("the microphone test uses the chosen device and lets go of it when the page is left", async () => {
  let stopped = 0;
  const wanted: unknown[] = [];
  const page = start({
    navigator: {
      mediaDevices: {
        enumerateDevices: async () => [
          { kind: "audioinput", deviceId: "usb", label: "USB microphone" },
          { kind: "videoinput", deviceId: "cam", label: "Camera" },
        ],
        getUserMedia: async (constraints: unknown) => {
          wanted.push(constraints);
          return { getTracks: () => [{ stop: () => stopped++ }] };
        },
      },
    },
    window: {
      AudioContext: class {
        createAnalyser = () => ({
          fftSize: 4,
          getByteTimeDomainData: (samples: Uint8Array) => samples.fill(192),
        });
        createMediaStreamSource = () => ({ connect() {} });
        close = async () => {};
      },
    },
  });
  await page.settings("dictation");
  await sleep(1);
  const devices = page.control("Microphone", "SELECT");
  assert.deepEqual(
    devices.children.map((option) => option.textContent),
    ["Browser default", "USB microphone"],
  );
  devices.value = "usb";
  await page.control("Microphone test").click();
  assert.equal(JSON.stringify(wanted), '[{"audio":{"deviceId":{"exact":"usb"}}}]');
  assert.equal(page.control("Microphone test", "METER").value, 1);
  assert.equal(page.control("Microphone test").textContent, "Stop");
  await page.closeButton().click();
  assert.equal(stopped, 1);
});

test("a blocked microphone says what to do", async () => {
  const page = start({
    navigator: {
      mediaDevices: {
        enumerateDevices: async () => [],
        getUserMedia: async () => {
          throw Object.assign(new Error("denied"), { name: "NotAllowedError" });
        },
      },
    },
  });
  await page.settings("dictation");
  await page.control("Microphone test").click();
  assert.match(page.status(), /Microphone blocked/);
  assert.equal(page.control("Microphone test").textContent, "Test");
});

test("the chat download reads every page of every chat", async () => {
  const page = start({
    answers: {
      "/threads": {
        threads: [
          { id: "main", title: "Main chat" },
          { id: "7", title: "Boats", archived: true },
        ],
      },
      "/history?limit=200&thread=main": { messages: [{ id: "3" }, { id: "4" }], older: true },
      "/history?limit=200&thread=main&before=3": { messages: [{ id: "1" }, { id: "2" }], older: false },
      "/history?limit=200&thread=7": { messages: [], older: false },
    },
  });
  await page.settings("data");
  await page.control("Download chats").click();
  assert.equal(page.status(), "Your chats are downloaded.");
  const { chats } = JSON.parse(await page.downloads[0]!.text());
  assert.deepEqual(
    chats.map((chat: { title: string; messages: { id: string }[] }) => [
      chat.title,
      chat.messages.map(({ id }) => id),
    ]),
    [
      ["Main chat", ["1", "2", "3", "4"]],
      ["Boats", []],
    ],
  );
});

test("data controls lead to the memory importer, unless its plugin is off", async () => {
  const label = "Import from another assistant";
  const page = start({ answers: { "/import-memory": {} } });
  await page.settings("data");
  await sleep(1);
  const link = page.control(label, "A");
  assert.equal(link.href, "/import-memory");
  assert.doesNotMatch(page.row(label).textContent, /Unavailable/);
  assert.equal(page.content().all(({ own }) => own === label).length, 1);
  await link.click();
  assert.equal(page.dialog().open, false);
  // Opening the page is all that settings do: nothing is imported from here.
  assert.deepEqual(page.sent, []);

  const off = start();
  await off.settings("data");
  await sleep(1);
  assert.match(off.row(label).textContent, /The plugin for this is off\..*Unavailable/);
  assert.equal(off.row(label).all(({ tagName }) => tagName === "A").length, 0);

  await page.settings();
  await page.search("migrate");
  await page.results().children[1]!.click();
  assert.equal(page.title(), "Data controls");
  assert.match(page.row(label).className, /zs-found/);
});

test("the desktop and phone apps are described, not marked as missing", async () => {
  const page = start();
  await page.settings("devices");
  const apps = page.row("Desktop and phone apps");
  assert.doesNotMatch(apps.textContent, /Unavailable/);
  assert.match(apps.textContent, /desktop and mobile folders/);
  await page.settings("dictation");
  assert.doesNotMatch(page.content().textContent, /Zorro does not have/);
});

test("a question is drafted, never sent", async () => {
  const page = start();
  await page.settings("help");
  await page.control("Ask Zorro").click();
  assert.equal(page.session.get("zorro:draft"), "How do I ");
  assert.deepEqual(page.visited, ["/"]);
  assert.deepEqual(page.sent, []);

  const drafts: string[] = [];
  const shell = start({ window: { zorroDraft: (text: string) => drafts.push(text) } });
  await shell.settings("help");
  await shell.control("Ask Zorro").click();
  assert.deepEqual(drafts, ["How do I "]);
  assert.deepEqual(shell.visited, []);
  assert.equal(shell.dialog().open, false);
});

test("logging out posts to the gateway, where there is a sign-in", async () => {
  const page = start({ protocol: "https:" });
  await page.settings("logout");
  const form = page.content().all(({ tagName }) => tagName === "FORM")[0]!;
  assert.equal(form.action, "/logout");
  assert.equal(form.method, "post");
  assert.equal(form.all(({ type }) => type === "submit")[0]!.textContent, "Log out");
});

test("the shortcut opens settings until it is switched off", async () => {
  const page = start();
  await page.press(",", page.body);
  assert.equal(page.context.document && page.body.all(({ id }) => id === "zorro-settings").length, 0);
  const event = await page.press(",", page.body, { metaKey: true });
  assert.equal(event.prevented, true);
  assert.equal(page.dialog().open, true);
  await page.settings("shortcuts");
  await page.control("Shortcut for settings").click();
  await page.settings("help");
  await page.press("Escape");
  await page.press(",", page.body, { metaKey: true });
  assert.equal(page.dialog().open, false);
});

test("a failing page can be tried again, and a late answer does not replace another page", async () => {
  let works = false;
  const page = start({
    answers: {
      "/connections/state": () =>
        works ? { apps: [], requests: [] } : Response.json({ error: "Composio is away." }, { status: 500 }),
    },
  });
  await page.settings("connectors");
  assert.match(page.content().textContent, /Composio is away/);
  works = true;
  await page
    .content()
    .all(({ textContent }) => textContent === "Try again")[0]!
    .click();
  assert.match(page.content().textContent, /No apps are listed/);

  const slow = page.settings("connectors");
  await page.settings("wallet");
  await slow;
  assert.equal(page.title(), "Wallet");
  assert.match(page.content().textContent, /Wallet and payments/);
});

test("settings only use addresses that a plugin serves", () => {
  const folder = join(ROOT, "plugins");
  const sources = readdirSync(folder, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts"))
    .map((file) => readFileSync(join(folder, file), "utf8"))
    .join("\n");
  const served = new Set(Array.from(sources.matchAll(/"(?:GET|POST) (\/[^"]*)"/g), ([, path]) => path!));
  // The computer plugin names these one by one in routes.ts, so they are in the sources too.
  const calls = Array.from(script.matchAll(/(?:call|optional)\(["`](\/[^"`?]+)/g), ([, path]) => path!);
  const links = Array.from(script.matchAll(/"(\/[a-z-]+)(?:#[a-z]+)?"\)/g), ([, path]) => path!);
  assert.ok(calls.length > 15);
  assert.ok(links.length > 10);
  assert.ok(links.includes("/import-memory"));
  const missing = [...calls, ...links].filter((path) => path !== "/desk" && !served.has(path));
  assert.deepEqual(missing, []);
});
