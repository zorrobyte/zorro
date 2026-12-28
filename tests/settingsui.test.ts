/**
 * The settings window: its script runs here on a small stand-in for the browser, with canned answers, or with those of a
 * real Zorro in a temporary home.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { constants, runInNewContext } from "node:vm";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { clientRoutes } from "../app/assets.ts";
import { gateway } from "../app/gateway.ts";
import help from "../plugins/help/index.ts";
import memory from "../plugins/memory/index.ts";
import type { Capture, MemoryStatus, StandingPages } from "../plugins/memory/types.ts";
import status, { type Report } from "../plugins/status/index.ts";
import type { Amount, ModelAmount, Period } from "../plugins/usage/ledger.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";

const ROOT = join(import.meta.dirname, "..");
const SCRIPT = join(ROOT, "app/public/settings.js");
const script = readFileSync(SCRIPT, "utf8");
const appearance = readFileSync(join(ROOT, "app/public/appearance.js"), "utf8");
const servicePages = readFileSync(join(ROOT, "app/public/service-settings.js"), "utf8");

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
  scrollHeight = 0;
  style: Record<string, string> = {};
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
  /** Answers every request instead of `answers`. */
  server?: (request: Request) => Response | Promise<Response>;
  stored?: Record<string, string>;
  protocol?: string;
  phone?: boolean;
  /** The page does not load appearance.js, so it has one look only. */
  plain?: boolean;
  /** What the owner says when asked. */
  agrees?: boolean;
  window?: Record<string, unknown>;
  navigator?: Record<string, unknown>;
}

function start(options: Options = {}) {
  const { answers = {}, stored = {}, protocol = "http:", phone = false, plain = false } = options;
  focused = undefined;
  const storage = new Map(Object.entries(stored));
  const session = new Map<string, string>();
  const sent: { path: string; body: unknown }[] = [];
  /** Every request, as "GET /path". */
  const requests: string[] = [];
  const asked: string[] = [];
  const visited: string[] = [];
  const downloads: Blob[] = [];
  const html = new Element("html");
  const head = new Element("head");
  const body = new Element("body");
  html.append(head, body);
  const root = {
    dataset: html.dataset,
    style: {
      setProperty: (name: string, value: string) => {
        html.style[name] = value;
      },
    },
  };
  /** What appearance.css goes by. */
  const look = () => ({ ...html.dataset, ...html.style });
  const document = {
    documentElement: root,
    querySelector: () => null,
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
    matchMedia: (query: string) => ({ matches: phone && query.includes("max-width") }),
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
      requests.push(`${init?.method ?? "GET"} ${path}`);
      if (init?.method === "POST") sent.push({ path, body: parsed });
      if (options.server) {
        const { method = "GET", body } = init ?? {};
        return options.server(
          new Request(`http://localhost${path}`, { method, ...(body === undefined ? {} : { body }) }),
        );
      }
      if (!Object.hasOwn(answers, path)) return new Response("Not found", { status: 404 });
      if (init?.method === "HEAD") return new Response(null);
      const answer = answers[path];
      const result: unknown = await (typeof answer === "function" ? answer(parsed) : answer);
      return result instanceof Response ? result : Response.json(result);
    },
    ...options.window,
  };
  context.window = context;
  // The pages load it first, in their head.
  if (!plain) runInNewContext(appearance, context);
  // With its real address, so that it finds the file it imports as a browser would.
  runInNewContext(script, context, {
    filename: SCRIPT,
    importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
  });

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
    requests,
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
  "Server status",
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
  "Help & support",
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
    ["payments", "Wallet"],
    ["help", "Help & support"],
    ["support", "Help & support"],
    ["Help & support", "Help & support"],
    ["billing", "General"],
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

test("settings are for one owner, without an account, plan, invitation or network", async () => {
  for (const phone of [false, true]) {
    const page = start({
      phone,
      answers: {
        "/preferences/state": preferences,
        "/connections/state": { apps: [], requests: [] },
        // Even a server that has this page gets no link to it.
        "/network": {},
      },
    });
    await page.settings();
    for (const [index, label] of CATEGORIES.entries()) {
      await page.categories().children[index]!.click();
      await sleep(1);
      assert.equal(page.title(), label);
      assert.doesNotMatch(
        page.content().textContent,
        /\binvit|\bnetwork\b|other people|your account|subscri|billing|\bplans?\b|upgrade/i,
        label,
      );
      const links = page.content().all(({ tagName }) => tagName === "A");
      assert.ok(!links.some(({ href }) => String(href).startsWith("/network")), label);
    }
    assert.ok(!page.requests.some((request) => request.includes("/network")), "it is not even looked for");
    for (const words of ["invite", "network", "billing", "subscribe", "account"]) {
      await page.search(words);
      assert.match(page.results().textContent, /No settings found/, words);
    }
    // General begins with real settings.
    await page.settings("general");
    assert.match(page.row("Name").textContent, /Zorro/);
    assert.match(page.row("Model and thinking").textContent, /Small/);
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
  await page.categories().children[CATEGORIES.indexOf("Help & support")]!.click();
  assert.equal(page.dialog().dataset.view, "page");
  await page.back().click();
  assert.equal(page.dialog().dataset.view, "list");
  assert.equal(focused?.textContent, "Help & support");
  await page.press("Escape");
  assert.equal(page.dialog().open, false);
  await page.settings("wallet");
  assert.equal(page.dialog().dataset.view, "page");
});

test("on a phone, Back from a search result returns to the results and keeps the search", async () => {
  const page = start({ phone: true, answers: { "/preferences/state": preferences } });
  await page.settings();
  const input = await page.search("hotkeys");
  const result = page.results().children[1]!;
  await result.click();
  assert.equal(page.title(), "Keyboard shortcuts");
  // The page covers the search, so Escape and the back gesture must not spend themselves on clearing it.
  await page.press("Escape");
  await sleep(1);
  assert.equal(page.title(), "General");
  assert.equal(input.value, "hotkeys");
  await page.dialog().dispatchEvent(happening("cancel"));
  assert.equal(page.dialog().dataset.view, "list");
  assert.equal(page.results().hidden, false);
  assert.equal(focused, result);
  await page.press("Escape");
  assert.equal(input.value, "");
  assert.equal(page.dialog().open, true);
});

test("Back returns to the place and the row that were left, on every level", async () => {
  const page = start({
    answers: {
      "/actions": actions,
      "/actions/rule": actions,
      "/computer/state": computer,
      "/preferences/state": preferences,
    },
  });
  await page.settings("general");
  page.content().scrollHeight = 900;
  page.content().scrollTop = 320;
  await page.control("Keyboard shortcuts").click();
  assert.equal(page.title(), "Keyboard shortcuts");
  assert.equal(page.content().scrollTop, 0, "a new page begins at its top");
  await page.back().click();
  assert.equal(page.content().scrollTop, 320);
  assert.equal(focused, page.control("Keyboard shortcuts"));

  // The same page opened again begins at its top, and so does another category.
  await page.control("Keyboard shortcuts").click();
  assert.equal(page.content().scrollTop, 0);
  await page.settings("permissions");
  assert.equal(page.content().scrollTop, 0);
  page.content().scrollTop = 40;
  await page.control("Send email").click();
  page.content().scrollTop = 15;
  await page.choose("When you ask for it", "deny");
  assert.equal(page.content().scrollTop, 15, "a change leaves the page where it is");
  await page.press("Escape");
  for (let tries = 0; tries < 200 && page.content().scrollTop !== 40; tries++) await sleep(5);
  assert.equal(page.content().scrollTop, 40);
  assert.equal(focused, page.control("Send email"));
});

test("a page whose parts still load keeps its height until they are there", async () => {
  const slow = Promise.withResolvers<unknown>();
  let first = true;
  const answers = {
    ...operations,
    "/status/data": () => {
      if (!first) return slow.promise;
      first = false;
      return report;
    },
  };
  const page = start({ answers });
  await page.settings("status");
  await until(page, "Usage", /local\/small/);
  page.content().scrollHeight = 2_400;
  page.content().scrollTop = 1_500;
  await page.control("Usage and limits").click();
  await page.back().click();
  const drawn = page.content().children[0]!;
  assert.equal(page.content().scrollTop, 1_500);
  assert.equal(drawn.style.minHeight, "2400px");
  await until(page, "Usage", /local\/small/);
  assert.equal(drawn.style.minHeight, "2400px", "one part still loads");
  page.content().scrollTop = 1_200;
  slow.resolve(report);
  await until(page, "Server health", /running for 2 hours/);
  await sleep(5);
  assert.equal(drawn.style.minHeight, "");
  assert.equal(page.content().scrollTop, 1_200, "the owner scrolled on meanwhile");
  assert.equal(focused, page.control("Usage and limits"));
});

test("one choice out of several is a named native control, and a switch tells its state", async () => {
  const page = start({
    answers: {
      "/actions": actions,
      "/computer/state": computer,
      "/preferences/state": preferences,
      "/notify": { configured: true, enabled: true },
    },
  });
  const seen = { SELECT: 0, switch: 0 };
  for (const route of ["general", "general/model", "general/notifications", "permissions", "dictation"]) {
    await page.settings(route);
    const parts = page.content().all(() => true);
    for (const part of parts) {
      const role = part.getAttribute("role");
      // Buttons that only look like radios would need their arrow keys and checked state made by hand.
      assert.ok(role !== "radio" && role !== "radiogroup", route);
      if (part.tagName === "SELECT") {
        seen.SELECT++;
        const label = part.getAttribute("aria-labelledby");
        assert.ok(
          parts.some((other) => (label ? other.id === label : other.htmlFor === part.id && part.id !== "")),
          `${route}: a choice has no name`,
        );
      }
      if (role === "switch") {
        seen.switch++;
        assert.match(String(part.getAttribute("aria-checked")), /^(?:true|false)$/, route);
        assert.ok(part.getAttribute("aria-labelledby"), `${route}: a switch has no name`);
      }
    }
  }
  assert.ok(seen.SELECT >= 5 && seen.switch >= 3, JSON.stringify(seen));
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

test("appearance is applied at once, kept in the browser, restored on the next page and reset", async () => {
  const defaults = {
    zorroTheme: "dark",
    zorroAccent: "blue",
    zorroMotion: "full",
    zorroSize: "1",
    "--zorro-size": "1",
  };
  const page = start();
  assert.deepEqual(page.look(), defaults);
  await page.settings();
  assert.deepEqual(page.look(), defaults, "opening the settings changes nothing");
  assert.deepEqual(
    ["Theme", "Accent colour", "Text size"].map((label) => page.control(label, "SELECT").value),
    ["dark", "blue", ""],
  );
  assert.deepEqual(
    page.control("Accent colour", "SELECT").children.map(({ textContent }) => textContent),
    ["Blue", "Green", "Purple", "Orange", "Pink"],
    "every accent has a name, not only a colour",
  );
  await page.choose("Theme", "light");
  assert.equal(page.look().zorroTheme, "light");
  assert.equal(page.status(), "Saved.");
  await page.choose("Accent colour", "green");
  await page.choose("Text size", "1.15");
  await page.control("Reduce motion").click();
  assert.equal(page.control("Reduce motion").getAttribute("aria-checked"), "true");
  const chosen = {
    zorroTheme: "light",
    zorroAccent: "green",
    zorroMotion: "less",
    zorroSize: "1.15",
    "--zorro-size": "1.15",
  };
  assert.deepEqual(page.look(), chosen);

  const next = start({ stored: Object.fromEntries(page.storage) });
  assert.deepEqual(next.look(), chosen);
  await next.settings();
  assert.equal(next.control("Theme", "SELECT").value, "light");
  assert.equal(next.control("Reduce motion").getAttribute("aria-checked"), "true");
  await next.settings("devices");
  await next.control("Choices kept in this browser").click();
  assert.deepEqual(next.look(), defaults);
  // The look is a matter of this browser alone.
  assert.deepEqual([page.sent, next.sent], [[], []]);

  const plain = start({ plain: true });
  await plain.settings();
  assert.match(plain.row("Theme").textContent, /Unavailable/);
  assert.equal(plain.row("Theme").all(({ tagName }) => tagName === "SELECT").length, 0);
});

const GUIDE = "Guide and problem report";

test("Help leads to the help page where it is served, and says so where it is not", async () => {
  const page = start({ answers: { "/help": {} } });
  await page.settings("help");
  await sleep(1);
  const link = page.control(GUIDE, "A");
  assert.equal(link.href, "/help");
  assert.doesNotMatch(page.row(GUIDE).textContent, /Unavailable/);
  // The page has a report, but nobody who receives it.
  assert.match(page.row("Support team").textContent, /nobody to write to.*Unavailable/);
  for (const { href } of page.content().all(({ tagName }) => tagName === "A"))
    assert.match(String(href), /^\/[a-z]/, "every link stays on this server");
  assert.deepEqual(
    page.requests.filter((request) => request.endsWith(" /help")),
    ["HEAD /help"],
    "asking whether they are there does not open them",
  );
  await link.click();
  assert.equal(page.dialog().open, false);
  assert.deepEqual(page.sent, []);

  const off = start();
  await off.settings("help");
  await sleep(1);
  assert.match(off.row(GUIDE).textContent, /has no help pages.*Unavailable/);
  assert.equal(off.row(GUIDE).all(({ tagName }) => tagName === "A").length, 0);
});

test("search finds the help page by what the owner needs it for", async () => {
  const page = start({ phone: true, answers: { "/help": {} } });
  await page.settings();
  for (const words of ["bug", "problem", "help pages", "support guide"]) {
    await page.search(words);
    const found = page.results().children.filter(({ textContent }) => textContent.includes(GUIDE));
    assert.equal(found.length, 1, words);
    await found[0]!.click();
    assert.equal(page.title(), "Help & support");
    assert.match(page.row(GUIDE).className, /zs-found/);
    await page.press("Escape");
    assert.equal(page.dialog().dataset.view, "list", "Back returns to the search");
    assert.equal(focused?.textContent, found[0]!.textContent);
  }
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
  // The page is not told whether the browser saved the file.
  assert.equal(page.status(), "Download requested. Check your downloads.");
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
  assert.match(apps.textContent, /phone app needs remote mode, with an HTTPS address/);
  await page.settings("dictation");
  assert.doesNotMatch(page.content().textContent, /Zorro does not have/);
});

// ---- Devices, with the app's real gateway ----

const ORIGIN = "https://zorro.example.com";
const ACCESS_KEY = "settings-test-key-".repeat(3);
const AGENTS = {
  mac: "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/140.0 Safari/537.36",
  linux: "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0",
  phone: "Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 Version/19.0 Safari/604.1",
};

/** A gateway in remote mode. Nothing listens behind it, so whatever is not its own answers 503. */
function remoteApp() {
  const app = gateway(1, ORIGIN, ACCESS_KEY);
  const signIn = async (agent: string) => {
    const response = await app(
      new Request(`${ORIGIN}/session`, {
        method: "POST",
        headers: { origin: ORIGIN, "user-agent": agent },
        body: new URLSearchParams({ key: ACCESS_KEY }),
      }),
    );
    assert.equal(response.status, 303);
    return response.headers.get("set-cookie")!.split(";")[0]!;
  };
  /** Answers a page as the browser with this cookie. */
  const as = (cookie: string) => async (request: Request) => {
    const { pathname, search } = new URL(request.url);
    const { method } = request;
    const body = method === "POST" ? { body: await request.text() } : {};
    return app(
      new Request(ORIGIN + pathname + search, { method, headers: { cookie, origin: ORIGIN }, ...body }),
    );
  };
  const signedIn = async (cookie: string) =>
    (await as(cookie)(new Request("http://localhost/devices/data"))).status === 200;
  return { signIn, as, signedIn };
}

test("Devices lists the app's sign-ins and ends one or all others, but only after asking", async () => {
  const { signIn, as, signedIn } = remoteApp();
  const linux = await signIn(AGENTS.linux);
  const phone = await signIn(AGENTS.phone);
  const mac = await signIn(AGENTS.mac);
  const options = { protocol: "https:", server: as(mac), agrees: false };
  const page = start(options);
  await page.settings("devices");
  assert.match(page.row("Signed-in devices").textContent, /3 signed in/);
  assert.match(page.row("Chrome on Mac (this device)").textContent, /Signed in .* · last request .* · ends /);
  // The backend is away, which hides neither the list nor the rest of the page.
  assert.match(page.content().textContent, /Zorro is not running right now/);
  assert.match(page.row("Desktop and phone apps").textContent, /optional/);
  assert.equal(page.control("Devices page", "A").href, "/devices");
  for (const cookie of [linux, phone, mac])
    assert.ok(!page.content().textContent.includes(cookie.split("=")[1]!), "no session key is shown");

  await page.control("Firefox on Linux").click();
  await page.control("All other devices").click();
  assert.match(page.asked[0]!, /^Sign out Firefox on Linux, signed in .*\?/);
  assert.match(page.asked[1]!, /^Sign out every device but this one\?/);
  assert.deepEqual(page.sent, []);
  assert.ok((await signedIn(linux)) && (await signedIn(phone)));

  options.agrees = true;
  await page.control("Firefox on Linux").click();
  assert.equal(page.status(), "Firefox on Linux is signed out.");
  assert.doesNotMatch(page.content().textContent, /Firefox/);
  assert.match(page.row("Signed-in devices").textContent, /2 signed in/);
  assert.equal(await signedIn(linux), false);
  assert.equal(await signedIn(phone), true);

  await signIn(AGENTS.linux);
  await button(page, "Signed-in devices", "Refresh").click();
  assert.match(page.row("Signed-in devices").textContent, /3 signed in/);
  await page.control("All other devices").click();
  assert.equal(page.status(), "The other devices are signed out.");
  assert.match(page.row("Signed-in devices").textContent, /1 signed in/);
  assert.doesNotMatch(page.content().textContent, /All other devices|iPhone|Firefox/);
  assert.equal(await signedIn(phone), false);
  assert.equal(await signedIn(mac), true);

  await page.control("Chrome on Mac (this device)").click();
  assert.equal(page.dialog().open, false);
  assert.deepEqual(page.visited, ["/"]);
  assert.equal(await signedIn(mac), false);
  for (const { path, body } of page.sent) {
    assert.equal(path, "/devices/revoke");
    assert.equal((body as { confirm: unknown }).confirm, true);
  }
});

test("a device that was signed out meanwhile leaves the list, and an ended sign-in is told", async () => {
  const { signIn, as } = remoteApp();
  const linux = await signIn(AGENTS.linux);
  const mac = await signIn(AGENTS.mac);
  const page = start({ protocol: "https:", server: as(mac) });
  await page.settings("devices");
  const other = start({ protocol: "https:", server: as(linux) });
  await other.settings("devices");
  await other.control("Firefox on Linux (this device)").click();
  assert.deepEqual(other.visited, ["/"]);

  await page.control("Firefox on Linux").click();
  assert.equal(page.status(), "Firefox on Linux is signed out.");
  assert.doesNotMatch(page.content().textContent, /Firefox/);

  // Refused, because this sign-in is over as well.
  await other.settings("devices");
  assert.match(other.content().textContent, /The list could not be read\..*Your sign-in has ended/);
});

test("Devices tells local mode, a missing list and a failing one apart", async () => {
  const page = start({ server: gateway(1) });
  await page.settings("devices");
  const local = page.row("Signed-in devices");
  assert.match(local.textContent, /local mode: only this computer can open it, and nobody signs in/);
  assert.doesNotMatch(local.textContent, /Unavailable/);
  assert.equal(local.all(({ tagName }) => tagName === "BUTTON").length, 0);

  // The combined service has no such route.
  const absent = start();
  await absent.settings("devices");
  assert.match(absent.row("Signed-in devices").textContent, /keeps no sign-ins.*Unavailable/);
  assert.doesNotMatch(absent.row("Signed-in devices").textContent, /plugin/);

  const answers: Record<string, unknown> = {
    "/devices/data": () => Response.json({ error: "Try later." }, { status: 500 }),
  };
  const failing = start({ answers });
  await failing.settings("devices");
  assert.match(failing.content().textContent, /The list could not be read\..*Try later\./);
  assert.match(failing.row("Choices kept in this browser").textContent, /Reset/);
  answers["/devices/data"] = { odd: true };
  await failing.control("Signed-in devices").click();
  assert.match(failing.content().textContent, /a form that this page does not know/);
  answers["/devices/data"] = { remote: false, devices: [] };
  await failing.control("Signed-in devices").click();
  assert.match(failing.row("Signed-in devices").textContent, /local mode/);

  // Without the route, nothing may claim that a device was signed out.
  const device = {
    id: "a",
    label: "Edge on Windows",
    current: false,
    signedIn: 1,
    lastRequest: 1,
    expires: 1,
  };
  const gone = start({ answers: { "/devices/data": { remote: true, devices: [device] } } });
  await gone.settings("devices");
  await gone.control("Edge on Windows").click();
  assert.match(gone.status(), /keeps no sign-ins/);
  assert.match(gone.row("Edge on Windows").textContent, /Sign out/);
});

/** Stands in for window.zorroSpeech of call.js. */
function speechClient(problem = "") {
  let now = { kind: "local", offered: true, problem };
  const chosen = { engine: "", voice: "", microphone: "" };
  const spoken: string[] = [];
  let unlocked = 0;
  return {
    chosen,
    spoken,
    unlocked: () => unlocked,
    engine: async () => now,
    choices: [
      ["", "Automatic"],
      ["local", "Your own speech service"],
      ["browser", "This browser’s speech"],
    ],
    choice: () => chosen.engine,
    choose(kind: string) {
      chosen.engine = kind;
      now = { kind: kind || "local", offered: true, problem: "" };
    },
    voices: async () => ({ voices: [{ id: "ada", name: "Ada", lang: "en" }] }),
    voice: () => chosen.voice,
    setVoice(id: string) {
      chosen.voice = id;
    },
    microphone: () => chosen.microphone,
    setMicrophone(id: string) {
      chosen.microphone = id;
    },
    unlock() {
      unlocked++;
    },
    speak(text: string, end: (problem: string) => void) {
      spoken.push(text);
      end("The service is busy.");
      return { stop() {} };
    },
  };
}

test("the owner's own speech service is described and chosen through its client", async () => {
  const client = speechClient();
  const mediaDevices = {
    enumerateDevices: async () => [{ kind: "audioinput", deviceId: "usb", label: "USB microphone" }],
    getUserMedia: async () => ({ getTracks: () => [] }),
  };
  const page = start({
    navigator: { mediaDevices },
    window: { zorroSpeech: client },
    stored: { "zorro.voice.localConsent": "yes" },
  });
  await page.settings("dictation");
  await sleep(1);
  assert.match(page.row("Dictation").textContent, /your own speech service/);
  assert.doesNotMatch(page.row("Dictation").textContent, /Unavailable|its maker/);
  await page.choose("Microphone", "usb");
  assert.equal(client.chosen.microphone, "usb");
  await page.control("Microphone question").click();
  assert.equal(page.storage.get("zorro.voice.localConsent"), "");

  await page.settings("voice");
  await page.choose("Voice", "ada");
  assert.equal(client.chosen.voice, "ada");
  await page.control("Preview").click();
  assert.equal(client.unlocked(), 1);
  assert.equal(client.spoken.length, 1);

  await page.choose("Speech", "browser");
  assert.equal(client.chosen.engine, "browser");
  assert.match(page.row("Voice").textContent, /This browser cannot speak/);

  await page.settings("devices");
  await page.control("Choices kept in this browser").click();
  assert.deepEqual(client.chosen, { engine: "", voice: "", microphone: "" });
});

test("a speech service that cannot be used says why, and leaves the choice", async () => {
  const problem = "It did not answer. You can choose the browser’s speech instead.";
  const zorroSpeech = speechClient(problem);
  const page = start({ window: { zorroSpeech } });
  for (const [route, label] of [
    ["dictation", "Dictation"],
    ["voice", "Voice"],
  ] as const) {
    await page.settings(route);
    assert.match(page.row(label).textContent, /It did not answer\..*Unavailable/);
    assert.equal(page.control("Speech", "SELECT").children.length, 3);
  }
});

test("a blocked microphone in the desktop app points to its own menu", async () => {
  const getUserMedia = async () => {
    throw Object.assign(new Error("denied"), { name: "NotAllowedError" });
  };
  const page = start({
    navigator: {
      userAgent: "Mozilla/5.0 (Macintosh) Chrome/140.0 Electron/38.0 Safari/537.36",
      mediaDevices: { enumerateDevices: async () => [], getUserMedia },
    },
  });
  await page.settings("dictation");
  await page.control("Microphone test").click();
  assert.match(page.status(), /Allow it in the desktop app’s Options menu/);
});

test("Gallery is linked where its plugin is on", async () => {
  const page = start({ answers: { "/gallery": {} } });
  await page.settings("files");
  await sleep(1);
  assert.equal(page.control("Gallery", "A").href, "/gallery");
  const off = start();
  await off.settings("files");
  await sleep(1);
  assert.match(off.row("Gallery").textContent, /Unavailable/);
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

// ---- Server status ----

/** Waits for a section that fills itself. Fails with what the page says instead. */
async function until(page: ReturnType<typeof start>, label: string, expected: RegExp) {
  for (let tries = 0; tries < 200 && !expected.test(page.row(label).textContent); tries++) await sleep(5);
  assert.match(page.row(label).textContent, expected);
}
const button = (page: ReturnType<typeof start>, label: string, text: string) => {
  const buttons = page.row(label).all(({ tagName }) => tagName === "BUTTON");
  const found = buttons.find(({ textContent }) => textContent === text);
  assert.ok(found, `${label} has no button ${text}`);
  return found;
};

const NOW = Date.UTC(2026, 5, 1, 12);
const report = {
  state: "unchecked",
  generatedAt: new Date(NOW).toISOString(),
  process: { uptimeSeconds: 7_200, node: "v24.1.0", mode: "backend" },
  disk: { freeBytes: 50 * 1024 ** 3, totalBytes: 100 * 1024 ** 3 },
  components: [
    {
      id: "model",
      name: "Model local/small",
      configured: true,
      state: "unchecked",
      detail: "Set up, but not checked in the last ten minutes.",
    },
    { id: "disk", name: "Disk space", configured: true, state: "healthy", detail: "There is room." },
  ],
  capabilities: [
    { name: "chat", enabled: true },
    { name: "mail", enabled: false },
  ],
} satisfies Report;
const checkedReport = {
  ...report,
  state: "healthy",
  components: [
    {
      id: "model",
      name: "Model local/small",
      configured: true,
      state: "healthy",
      detail: "The server answers and lists the model.",
      checkedAt: new Date(NOW).toISOString(),
      latencyMs: 12,
    },
  ],
} satisfies Report;

const amount = (tokens: number, cost: number | null, unpricedTokens = 0): Amount => ({
  input: tokens - 10,
  output: 10,
  tokens,
  cost,
  unpricedTokens,
});
const named = (name: string, value: Amount): ModelAmount => ({ name, ...value });
const period = (id: Period["id"], from: string, total: Amount, models: ModelAmount[]): Period => ({
  id,
  from,
  to: "2026-06-01",
  total,
  models,
});
const usageReport = {
  generatedAt: new Date(NOW).toISOString(),
  timezone: "Europe/Madrid",
  complete: true,
  periods: [
    period("today", "2026-06-01", amount(100, 0.5), [named("local/small", amount(100, 0.5))]),
    period("week", "2026-05-26", amount(700, 1.25, 200), [
      named("local/small", amount(500, 1.25)),
      named("tools", amount(200, null, 200)),
    ]),
    period("month", "2026-05-03", amount(900, null, 900), [named("local/large", amount(900, null, 900))]),
  ],
  sources: [],
  allTime: { total: amount(4_000, 0.001), models: [named("local/small", amount(4_000, 0.001))] },
  model: {
    id: "local/small",
    location: "this machine",
    settings: { context: 64_000, maxOutput: null, price: { input: 1, output: 2 } },
    activity: { answers: 8, failed: 1, stopped: 2, cutOff: 3 },
    problems: ["Two servers get the same key."],
  },
};
const watch = (title: string, more: Record<string, unknown> = {}) => ({
  id: title,
  title,
  status: "active",
  paused: false,
  stale: false,
  succeededAt: NOW,
  nextAt: NOW,
  ...more,
});
const remembers = {
  ready: true,
  enabled: true,
  claims: 3,
  mode: "lexical",
  lastCaptureAt: NOW,
} satisfies MemoryStatus;
const capture = {
  enabled: true,
  threads: [
    { id: "main", title: "Main chat", enabled: true },
    { id: "7", title: "Boats", enabled: false },
  ],
} satisfies Capture;
const standing = {
  pages: [
    { file: "MEMORY.md", text: "", digest: "a" },
    { file: "USER.md", text: "Ada", digest: "b" },
  ],
} satisfies StandingPages;
const operations = {
  "/knowledge": {},
  "/memory/status": remembers,
  "/memory/capture": capture,
  "/memory/pages": standing,
  "/status": {},
  "/status/data": report,
  "/status/check": checkedReport,
  "/usage/data": usageReport,
  "/watches": {},
  "/watches/data": { timezone: "Europe/Madrid", watches: [watch("Prices")] },
  "/triggers": { enabled: true, sources: [{ name: "gmail", lastHintAt: NOW }, { name: "calendar" }] },
  "/notify": { configured: true, enabled: true, lastSentAt: NOW },
  "/approvals": {},
  "/approvals/data": { sources: [], items: [] },
  "/speech/status": { enabled: true, ready: true, detail: "The voice service is ready." },
  "/renders": { enabled: true, friday: { reachable: true, comfy: true, paused: false }, renders: [] },
};

test("server status reads only this machine until the owner presses a button", async () => {
  const page = start({ answers: operations });
  await page.settings("status");
  await until(page, "Server health", /Not everything was checked.*running for 2 hours/);
  await until(page, "Long-term memory", /Ready/);
  await until(page, "Usage", /local\/small/);
  await until(page, "Page watches", /1 active/);
  await until(page, "Triggers from Composio", /Set up/);
  await until(page, "Phone alert delivery", /messages on.*approvals off/);
  await sleep(5);
  const reads = () => page.requests.filter((request) => !request.startsWith("HEAD ")).sort();
  assert.deepEqual(reads(), [
    "GET /memory/capture",
    "GET /memory/pages",
    "GET /memory/status",
    "GET /notify",
    "GET /status/data",
    "GET /triggers",
    "GET /usage/data",
    "GET /watches/data",
  ]);
  for (const label of ["Voice service", "Image service"])
    assert.match(page.row(label).textContent, /Not checked\./);
  assert.match(page.row("Waiting for your approval").textContent, /Not counted\./);
  assert.match(page.row("Disk space").textContent, /50\.0 GB free of 100\.0 GB/);
  assert.match(page.row("Plugins").textContent, /1 switched on.*off: mail/);

  page.requests.length = 0;
  await button(page, "Server health", "Check model server").click();
  assert.match(page.row("Model local/small").textContent, /Healthy · The server answers.*in 12 ms/);
  assert.equal(page.status(), "Checked.");
  await button(page, "Voice service", "Check voice").click();
  await button(page, "Image service", "Check images").click();
  await button(page, "Waiting for your approval", "Count").click();
  assert.deepEqual(reads(), [
    "GET /approvals/data",
    "GET /renders",
    "GET /speech/status",
    "POST /status/check",
  ]);
  assert.match(page.row("Voice service").textContent, /Ready:/);
  assert.match(page.row("Image service").textContent, /Ready:/);
  assert.match(page.row("Waiting for your approval").textContent, /Nothing is waiting\./);
});

test("each part of the server status loads, fails, is off and recovers alone", async () => {
  const slow = Promise.withResolvers<unknown>();
  let works = false;
  const page = start({
    answers: {
      "/status/data": () => slow.promise,
      "/usage/data": () =>
        works ? usageReport : Response.json({ error: "The transcripts are busy." }, { status: 500 }),
      "/watches/data": operations["/watches/data"],
      "/notify": { odd: true, configured: true, lastSentAt: "never" },
      "/triggers": { enabled: true },
    },
  });
  await page.settings("status");
  await until(page, "Page watches", /1 active/);
  await until(page, "Usage", /The transcripts are busy/);
  await until(page, "Triggers from Composio", /a form that this page does not know/);
  await until(page, "Voice service", /The plugin for this is off\..*Unavailable/);
  assert.equal(page.row("Voice service").all(({ tagName }) => tagName === "BUTTON").length, 0);
  assert.match(page.row("Server health").textContent, /Loading…/);

  await button(page, "Usage", "Refresh").click();
  assert.equal(page.status(), "The transcripts are busy.");
  works = true;
  const refresh = button(page, "Usage", "Refresh");
  await refresh.click();
  assert.match(page.row("Today").textContent, /100 tokens · \$0\.50/);
  assert.equal(button(page, "Usage", "Refresh"), refresh, "the button keeps the keyboard focus");

  works = false;
  await refresh.click();
  assert.doesNotMatch(page.content().textContent, /100 tokens/, "old numbers do not stay below an error");
  slow.resolve(report);
  await until(page, "Server health", /running for 2 hours/);
});

test("memory tells how it is, and a part that fails does not hide the rest", async () => {
  const slow = Promise.withResolvers<unknown>();
  const answers: Record<string, unknown> = { ...operations, "/memory/status": () => slow.promise };
  const page = start({ answers });
  const refresh = () => button(page, "Long-term memory", "Refresh").click();
  await page.settings("status");
  assert.match(page.row("Long-term memory").textContent, /Loading…/);
  slow.resolve(remembers);
  await until(page, "Long-term memory", /Ready · 3 facts · searched by words/);
  assert.match(page.row("Learning from chats").textContent, /On · paused in 1 chat · last learned/);
  assert.match(page.row("MEMORY.md").textContent, /Empty/);
  assert.match(page.row("USER.md").textContent, /3 characters/);
  assert.doesNotMatch(page.content().textContent, /Ada/, "what the files say is not shown here");
  assert.equal(page.control("Facts and memory files", "A").href, "/knowledge");

  answers["/memory/status"] = { ...remembers, mode: "hybrid", lastError: "upkeep: TimeoutError" };
  answers["/memory/capture"] = { ...capture, enabled: false };
  answers["/memory/pages"] = () => Response.json({ error: "Memory did not answer." }, { status: 502 });
  await refresh();
  assert.match(page.row("Long-term memory").textContent, /searched by words and meaning/);
  assert.match(page.row("Learning from chats").textContent, /Paused for all chats/);
  assert.match(page.row("Memory files").textContent, /Could not be read: Memory did not answer\./);
  assert.match(page.content().textContent, /Last problem: upkeep: TimeoutError/);

  answers["/memory/status"] = { ...remembers, ready: false, lastError: "open: Error EACCES" };
  page.requests.length = 0;
  await refresh();
  assert.match(page.row("Long-term memory").textContent, /Not ready/);
  assert.match(page.content().textContent, /Last problem: open: Error EACCES/);
  assert.deepEqual(
    page.requests.filter((request) => request.startsWith("GET ")),
    ["GET /memory/status"],
    "files that are not open are not asked for",
  );

  answers["/memory/status"] = { ...remembers, enabled: false };
  await refresh();
  assert.match(page.row("Long-term memory").textContent, /Off\./);
  answers["/memory/status"] = { odd: true };
  await refresh();
  assert.match(page.row("Long-term memory").textContent, /a form that this page does not know/);
  answers["/memory/status"] = () => Response.json({ error: "Broken." }, { status: 500 });
  await refresh();
  assert.match(page.row("Long-term memory").textContent, /Broken\./);
  assert.equal(page.status(), "Broken.");
  answers["/memory/status"] = remembers;
  await refresh();
  assert.match(page.row("Long-term memory").textContent, /Ready · 3 facts/);
  assert.deepEqual(page.sent, []);
});

test("diagnostics list every part and plugin, can fail and recover, and are found by search", async () => {
  const answers: Record<string, unknown> = { ...operations };
  const page = start({ answers });
  await page.settings("status");
  await page.control("Diagnostics").click();
  assert.equal(page.title(), "Diagnostics");
  assert.equal(page.back().getAttribute("aria-label"), "Back to Server status");
  await until(page, "Diagnostics", /Not everything was checked/);
  assert.match(page.row("Process").textContent, /running for 2 hours · backend apart .* · Node v24\.1\.0/);
  assert.match(page.row("Disk space").textContent, /50\.0 GB free/);
  assert.match(page.row("chat").textContent, /On/);
  assert.match(page.row("mail").textContent, /Off/);
  await button(page, "Diagnostics", "Check model server").click();
  assert.match(page.row("Model local/small").textContent, /Healthy.*in 12 ms/);

  answers["/status/data"] = () => Response.json({ error: "Busy." }, { status: 500 });
  await button(page, "Diagnostics", "Refresh").click();
  assert.match(page.row("Diagnostics").textContent, /Busy\./);
  assert.doesNotMatch(page.content().textContent, /Node v24/, "an old report does not stay below an error");
  answers["/status/data"] = report;
  await button(page, "Diagnostics", "Refresh").click();
  assert.match(page.row("Process").textContent, /Node v24/);

  await page.back().click();
  assert.equal(page.title(), "Server status");
  await page.search("troubleshoot");
  await page.results().children[1]!.click();
  assert.equal(page.title(), "Diagnostics");
  assert.match(page.row("Diagnostics").className, /zs-found/);
  await page.search("markdown");
  assert.match(page.results().textContent, /2 found.*Long-term memory.*Knowledge/);
  await page.search("hindsight");
  assert.match(page.results().textContent, /No settings found/);
  for (const [route, title] of [
    ["diagnostics", "Diagnostics"],
    ["memory", "Data controls"],
  ] as const) {
    await page.settings(route);
    assert.equal(page.title(), title, route);
  }

  const off = start();
  await off.settings("diagnostics");
  await until(off, "Diagnostics", /The plugin for this is off\..*Unavailable/);
  assert.equal(off.row("Diagnostics").all(({ tagName }) => tagName === "BUTTON").length, 0);
});

/** A real Zorro in a temporary home, with a model that is never asked. */
async function zorro(
  t: TestContext,
  {
    plugins,
    off = [],
    prepare,
  }: { plugins: Record<string, Plugin>; off?: string[]; prepare?: (home: string) => void },
) {
  t.mock.method(console, "log", () => {});
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  const home = mkdtempSync(join(tmpdir(), "zorro-settings-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  prepare?.(home);
  const config: Config = {
    owner: "Owner",
    timezone: "UTC",
    port: 7800,
    model: `${model.provider}/${model.id}`,
    thinking: "off",
    providers: {},
    plugins: Object.fromEntries(off.map((name) => [name, false])),
  };
  const app = await openZorro({ config, home, models, persona: "test", plugins });
  // Before the home is removed.
  let closed = false;
  const close = async () => {
    if (!closed) await app.close();
    closed = true;
  };
  const post = async (path: string, body: unknown) => {
    const response = await app.fetch(
      new Request(`http://localhost${path}`, { method: "POST", body: JSON.stringify(body) }),
    );
    assert.equal(response.status, 200, `${path}: ${await response.clone().text()}`);
    return response.json();
  };
  return { page: start({ server: app.fetch }), post, close };
}

test("with a real Zorro, status shows its memory and diagnostics", { timeout: 20_000 }, async (t) => {
  const { page, post, close } = await zorro(t, { plugins: { memory, status } });
  try {
    await post("/knowledge/add", { text: "Ada lives in Lyon.", requestId: "request-1" });
    await page.settings("status");
    await until(page, "Long-term memory", /Ready · 1 fact · searched by words/);
    assert.match(page.row("Learning from chats").textContent, /On · nothing learned yet/);
    for (const file of ["USER.md", "MEMORY.md"])
      assert.match(page.row(file).textContent, /Empty|\d characters?/);
    await sleep(5);
    assert.equal(page.control("Facts and memory files", "A").href, "/knowledge");
    await until(page, "Server health", /as of/);
    assert.match(page.row("Memory").textContent, /Healthy · Memory is ready\./);
    assert.doesNotMatch(page.content().textContent, /Lyon|hindsight/i);

    await post("/memory/capture", { enabled: false });
    await button(page, "Long-term memory", "Refresh").click();
    assert.match(page.row("Learning from chats").textContent, /Paused for all chats/);

    await page.control("Diagnostics").click();
    await until(page, "Diagnostics", /as of/);
    assert.match(page.row("Process").textContent, /Node v\d+/);
    assert.match(page.row("memory").textContent, /On/);
    assert.match(page.row("Chat database").textContent, /Healthy/);
    await button(page, "Diagnostics", "Check model server").click();
    assert.equal(page.status(), "Checked.");
    assert.doesNotMatch(page.content().textContent, /Lyon|hindsight/i);
  } finally {
    await close();
  }
});

test("with a real Zorro, memory files that cannot be opened are told apart from memory that is off", {
  timeout: 20_000,
}, async (t) => {
  const broken = await zorro(t, {
    plugins: { memory, status },
    prepare: (home) => writeFileSync(join(home, "memory"), "Not a folder"),
  });
  try {
    await broken.page.settings("status");
    await until(broken.page, "Long-term memory", /Not ready/);
    assert.match(broken.page.content().textContent, /Last problem: open:/);
    await until(broken.page, "Server health", /as of/);
    assert.match(broken.page.row("Memory").textContent, /Not working · Memory is not ready\./);
  } finally {
    await broken.close();
  }

  const without = await zorro(t, { plugins: { status }, off: ["memory"] });
  try {
    await without.page.settings("status");
    await until(without.page, "Long-term memory", /The plugin for this is off\..*Unavailable/);
    await until(without.page, "Server health", /as of/);
    assert.match(without.page.row("Memory").textContent, /Off · The memory plugin is off\./);
    await without.page.settings("diagnostics");
    await until(without.page, "Diagnostics", /as of/);
    assert.match(without.page.row("memory").textContent, /Off/);
  } finally {
    await without.close();
  }
});

test("with a real Zorro, the help page is linked only while its plugin is there", {
  timeout: 20_000,
}, async (t) => {
  const on = await zorro(t, { plugins: { help } });
  try {
    await on.page.settings("support");
    await sleep(20);
    assert.equal(on.page.control(GUIDE, "A").href, "/help");
    assert.deepEqual(on.page.sent, []);
  } finally {
    await on.close();
  }

  const off = await zorro(t, { plugins: { status } });
  try {
    await off.page.settings("support");
    await until(off.page, GUIDE, /has no help pages.*Unavailable/);
    assert.equal(off.page.row(GUIDE).all(({ tagName }) => tagName === "A").length, 0);
  } finally {
    await off.close();
  }
});

test("a late answer does not touch the page that was opened meanwhile", async () => {
  const slow = Promise.withResolvers<unknown>();
  const page = start({ answers: { "/status/data": () => slow.promise, "/computer": {} } });
  await page.settings("status");
  await page.settings("wallet");
  const before = page.content().textContent;
  slow.resolve(report);
  await sleep(10);
  assert.equal(page.title(), "Wallet");
  assert.equal(page.content().textContent, before);
  assert.equal(page.status(), "");
});

test("set up, ready, watched and delivered are told apart", async () => {
  const answers: Record<string, unknown> = {
    ...operations,
    "/watches/data": {
      watches: [
        watch("Good"),
        watch("New", { succeededAt: undefined }),
        watch("Broken", { error: "HTTP 500.", stale: true, succeededAt: undefined }),
        watch("Old", { stale: true }),
        watch("Resting", { paused: true, nextAt: undefined }),
        watch("Ended", { status: "complete", nextAt: undefined }),
      ],
    },
    "/approvals/data": {
      sources: [
        { id: "actions", name: "Actions on this computer", state: "on", links: [] },
        { id: "connections", name: "Connected apps", state: "error", links: [] },
      ],
      items: [{ source: "actions" }, { source: "actions" }],
    },
  };
  const page = start({ answers });
  await page.settings("status");
  await until(
    page,
    "Page watches",
    /5 active · 1 read recently · 1 not read yet · 1 failing · 1 out of date · 1 paused/,
  );
  assert.match(page.row("Broken").textContent, /Failing: HTTP 500\. · never read/);
  assert.match(page.row("Old").textContent, /Out of date.*last good reading/);
  await until(page, "Triggers from Composio", /Set up/);
  assert.match(page.row("Gmail").textContent, /Last signed delivery that was used/);
  assert.match(page.row("Calendar").textContent, /nothing shows that they arrive/);
  await until(page, "Phone alert delivery", /Set up/);
  assert.match(page.row("Last alert accepted").textContent, /Whether it reached your phone is not known/);

  await button(page, "Waiting for your approval", "Count").click();
  assert.match(page.row("Waiting for your approval").textContent, /2 requests waiting/);
  assert.match(page.row("Actions on this computer").textContent, /2 waiting/);
  assert.match(page.content().textContent, /Could not be read: Connected apps/);

  for (const [answer, expected] of [
    [{ enabled: false, ready: false, detail: "Set speech.url." }, /Not set up: Set speech\.url\./],
    [{ enabled: true, ready: false, detail: "It did not answer." }, /Set up, but not ready: It did not/],
  ] as const) {
    answers["/speech/status"] = answer;
    await button(page, "Voice service", "Check voice").click();
    assert.match(page.row("Voice service").textContent, expected);
  }
  const friday = { reachable: true, comfy: true, paused: false };
  for (const [answer, expected] of [
    [{ enabled: false, problem: "Render is off." }, /Not set up: Render is off\./],
    [{ enabled: true, friday: { reachable: false } }, /not ready: the image service gives no usable answer/],
    [{ enabled: true, friday: { ...friday, comfy: false } }, /not ready: .*its image engine does not/],
    [{ enabled: true, friday: { ...friday, paused: true, queued: 2 } }, /Ready, but paused.*2 jobs waiting/],
  ] as const) {
    answers["/renders"] = { renders: [], ...answer };
    await button(page, "Image service", "Check images").click();
    assert.match(page.row("Image service").textContent, expected);
  }
  assert.match(page.row("Last image kept").textContent, /nothing shows that making one works/);
  answers["/renders"] = {
    enabled: true,
    friday,
    renders: [
      { title: "Boat", status: "active", at: NOW },
      { title: "Cat", status: "failed", error: "No memory.", at: NOW, endedAt: NOW },
      { title: "Harbour", status: "done", result: { id: "1" }, at: NOW, endedAt: NOW },
    ],
  };
  await button(page, "Image service", "Check images").click();
  assert.match(page.row("Being made").textContent, /1 image/);
  assert.match(page.row("Last failure").textContent, /Cat · No memory\./);
  assert.match(page.row("Last image kept").textContent, /Harbour/);

  const unset = start({
    answers: {
      "/triggers": { enabled: true, problem: "Set COMPOSIO_API_KEY.", sources: [{ name: "gmail" }] },
      "/notify": { configured: false, enabled: false },
    },
  });
  await unset.settings("status");
  await until(unset, "Triggers from Composio", /On, but not ready: Set COMPOSIO_API_KEY/);
  await until(unset, "Phone alert delivery", /Not set up/);
});

test("usage is shown per period and model, with the model's limits and honest costs", async () => {
  const answers: Record<string, unknown> = { ...operations, "/tasks": {} };
  const page = start({ answers });
  await page.settings("status");
  await until(page, "Usage", /local\/small/);
  assert.match(page.row("Last 7 days").textContent, /700 tokens · \$1\.25, without 200 tokens of unknown/);
  assert.match(page.row("Last 30 days").textContent, /900 tokens · cost not known/);
  await page.control("Usage and limits").click();
  assert.equal(page.title(), "Usage and limits");
  await until(page, "Usage and limits", /Europe\/Madrid/);
  assert.match(page.row("Context window").textContent, /64\D?000 tokens/);
  assert.match(page.row("Longest answer").textContent, /No limit is set/);
  assert.match(page.row("Price").textContent, /\$1 in and \$2 out/);
  assert.match(page.row("Its answers, last 30 days").textContent, /8 answers · 1 failed · 2 stopped · 3 cut/);
  assert.match(page.row("Models asked by tools").textContent, /200 tokens.*cost not known/);
  assert.match(page.row("local/large").textContent, /900 tokens · 890 in, 10 out/);
  const text = page.content().textContent;
  for (const expected of [/Two servers get the same key/, /under \$0\.01/, /2026-05-26 to 2026-06-01/])
    assert.match(text, expected);
  assert.doesNotMatch(text, /too low/);
  assert.equal(page.control("Tasks and usage", "A").href, "/tasks");

  answers["/usage/data"] = { ...usageReport, complete: false };
  await button(page, "Usage and limits", "Refresh").click();
  assert.match(page.content().textContent, /these can be too low/);
  await page.back().click();
  assert.equal(page.title(), "Server status");
});

test("server status leads to the detail pages, on a phone as well, and is found by search", async () => {
  const page = start({ phone: true, answers: { ...operations, "/activity": {} } });
  await page.settings();
  await page.categories().children[CATEGORIES.indexOf("Server status")]!.click();
  assert.equal(page.dialog().dataset.view, "page");
  await until(page, "Page watches", /1 active/);
  await until(page, "Server health", /running/);
  await until(page, "Devices", /Unavailable/);
  for (const [label, href] of [
    ["Status page", "/status"],
    ["Watches", "/watches"],
    ["Approvals", "/approvals"],
    ["Activity", "/activity"],
  ] as const)
    assert.equal(page.control(label, "A").href, href);
  // Whether a page is there is asked without running it.
  for (const path of ["/devices", "/activity"])
    assert.deepEqual(
      page.requests.filter((request) => request.endsWith(` ${path}`)),
      [`HEAD ${path}`],
    );

  for (const [route, title] of [
    ["health", "Server status"],
    ["usage", "Usage and limits"],
  ] as const) {
    await page.settings(route);
    assert.equal(page.title(), title, route);
  }
  await page.search("webhook");
  await page.results().children[1]!.click();
  assert.equal(page.title(), "Server status");
  assert.match(page.row("Triggers from Composio").className, /zs-found/);
});

test("the server status pages are a file of their own, which no page loads by itself", async () => {
  const routes = clientRoutes();
  const response = routes["GET /service-settings.js"]!();
  assert.equal(response.headers.get("content-type"), "text/javascript; charset=utf-8");
  assert.equal(await response.text(), servicePages);
  for (const path of ["/", "/desk"])
    assert.doesNotMatch(await routes[`GET ${path}`]!().text(), /service-settings/);
  // It gets everything from settings.js, whose window and network the tests replace.
  assert.doesNotMatch(servicePages, /\b(?:fetch|document|window|localStorage)\b[.(]/);
});

test("settings only use addresses that a plugin or the app serves", () => {
  const folder = join(ROOT, "plugins");
  const sources = readdirSync(folder, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts"))
    .map((file) => readFileSync(join(folder, file), "utf8"))
    .join("\n");
  const served = new Set(Array.from(sources.matchAll(/"(?:GET|POST) (\/[^"]*)"/g), ([, path]) => path!));
  // The app answers these itself, from a table of path and method.
  const app = readFileSync(join(ROOT, "app/sessions.ts"), "utf8");
  for (const [, path] of app.matchAll(/"(\/devices\/[a-z]+)": "(?:GET|POST)"/g)) served.add(path!);
  // The computer plugin names these one by one in routes.ts, so they are in the sources too.
  const both = script + servicePages;
  const calls = Array.from(
    both.matchAll(/(?:(?:call|optional)\(|\bpath: )["`](\/[^"`?]+)/g),
    ([, path]) => path!,
  );
  const links = Array.from(both.matchAll(/"(\/[a-z-]+)(?:#[a-z]+)?"\)/g), ([, path]) => path!);
  assert.ok(calls.length > 15);
  assert.ok(calls.includes("/status/check") && calls.includes("/usage/data"));
  for (const path of ["/memory/status", "/memory/capture", "/memory/pages"])
    assert.ok(calls.includes(path), path);
  assert.doesNotMatch(both, /hindsight|7801/i);
  assert.ok(links.length > 10);
  for (const path of ["/import-memory", "/watches", "/approvals"]) assert.ok(links.includes(path), path);
  // Pages of plugins that an installation may not have. Without them, the link becomes a note.
  const extras = ["/devices", "/activity"];
  for (const path of extras) assert.ok(links.includes(path) && !calls.includes(path), path);
  const missing = [...calls, ...links].filter(
    (path) => path !== "/desk" && !extras.includes(path) && !served.has(path),
  );
  assert.deepEqual(missing, []);
});
