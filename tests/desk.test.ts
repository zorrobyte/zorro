/** The desk page: its script runs here on a small stand-in for the browser, with canned answers from the server. */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { paces } from "../plugins/proactive/policy.ts";

const ROOT = join(import.meta.dirname, "..");
const html = readFileSync(join(ROOT, "app/public/desk.html"), "utf8");
const script = readFileSync(join(ROOT, "app/public/desk.js"), "utf8");

/** Just enough of an element for the script to build its page. */
class Element {
  [property: string]: unknown;
  readonly tag: string;
  children: Element[] = [];
  text = "";
  href = "";
  hidden = false;
  isConnected = true;
  open = false;
  className = "";
  /** How often it was given the focus. */
  focused = 0;
  classList = { add() {} };
  constructor(tag: string, text = "") {
    this.tag = tag;
    this.text = text;
  }
  get textContent(): string {
    return this.text + this.children.map((child) => child.textContent).join("\n");
  }
  set textContent(text: string) {
    this.children = [];
    this.text = text;
  }
  get hash() {
    return this.href.includes("#") ? this.href.slice(this.href.indexOf("#")) : "";
  }
  get valueAsNumber() {
    return Number(this.value);
  }
  append(...children: Element[]) {
    this.children.push(...children);
  }
  prepend(...children: Element[]) {
    this.children.unshift(...children);
  }
  replaceChildren(...children: Element[]) {
    this.children = children;
  }
  getAttribute(name: string) {
    return this[name];
  }
  setAttribute(name: string, value: string) {
    this[name] = value;
  }
  removeAttribute(name: string) {
    delete this[name];
  }
  scrollIntoView() {}
  focus() {
    this.focused++;
  }
  all(tag: string): Element[] {
    return this.children.flatMap((child) => [...(child.tag === tag ? [child] : []), ...child.all(tag)]);
  }
  querySelector(tag: string) {
    return this.all(tag)[0] ?? null;
  }
}

type Sent = { path: string; body: unknown };
type Listener = (event: object) => void;
const PARTS = ["main", "#tabs", "h1", "#tools", "#intro", "#status", "section"];
const OPEN_MENUS = "details.menu[open]";

/** Opens the desk at `hash`. A path without an answer is served by no plugin. */
async function open(
  hash: string,
  answers: Record<string, unknown> = {},
  offline: string[] = [],
  globals: Record<string, unknown> = {},
) {
  const parts = new Map(PARTS.map((name) => [name, new Element(name)]));
  /** The popups on the page. */
  const menus: Element[] = [];
  const listeners = new Map<string, Listener>();
  const pagesHtml = /<nav id="pages"[\s\S]*?<\/nav>/.exec(html)![0];
  const pages = Array.from(pagesHtml.matchAll(/href="([^"]+)"/g), ([, href]) => {
    const link = new Element("a");
    link.href = href!;
    return link;
  });
  const sent: Sent[] = [];
  const replaced: string[] = [];
  const part = (name: string) => {
    const found = parts.get(name);
    assert.ok(found, `The script looked for ${name}`);
    return found;
  };
  runInNewContext(script, {
    document: {
      title: "",
      hidden: false,
      querySelector: (selector: string) =>
        selector === OPEN_MENUS ? (menus.find((menu) => menu.open) ?? null) : part(selector),
      querySelectorAll: (selector: string) => {
        if (selector === OPEN_MENUS) return menus.filter((menu) => menu.open);
        if (selector === "#links a") return pages;
        assert.equal(selector, "#tabs a");
        return part("#tabs").all("a");
      },
      getElementById: () => null,
      createElement: (tag: string) => new Element(tag),
      createTextNode: (text: string) => new Element("#text", text),
      createDocumentFragment: () => new Element("#fragment"),
    },
    location: { hash, protocol: "http:", replace: (to: string) => replaced.push(to) },
    addEventListener: (type: string, listener: Listener) => listeners.set(type, listener),
    ...globals,
    // The script only uses this to look again later.
    setTimeout() {},
    confirm: () => true,
    fetch: async (path: string, init?: { method?: string; body?: string }) => {
      if (init?.method === "POST") sent.push({ path, body: JSON.parse(init.body!) });
      if (offline.includes(path)) throw new Error("offline");
      return Object.hasOwn(answers, path)
        ? Response.json(answers[path])
        : new Response("Not found", { status: 404 });
    },
  });
  for (let i = 0; i < 100 && part("#status").textContent === "Loading…"; i++) await setTimeout(1);
  await setTimeout(1);
  const section = part("section");
  return {
    part,
    menus,
    tell: (type: string, event: object) => {
      const listener = listeners.get(type);
      assert.ok(listener, `The script does not listen for ${type}`);
      listener(event);
    },
    title: part("h1").textContent,
    status: part("#status").textContent,
    text: section.textContent,
    headings: section.all("h2").map((heading) => heading.textContent),
    links: section.all("a").map(({ href }) => href),
    tabs: part("#tabs")
      .all("a")
      .map(({ href }) => href),
    current: part("#tabs")
      .all("a")
      .filter((link) => link["aria-current"] === "page")
      .map(({ href }) => href),
    hiddenPages: pages.filter(({ hidden }) => hidden).map(({ href }) => href),
    replaced,
    sent,
    press: async (label: string) => {
      const button = section.all("button").find((candidate) => candidate.textContent === label);
      assert.ok(button, `There is no button ${label}`);
      (button.onclick as () => void)();
      await setTimeout(5);
    },
  };
}

const settings = {
  enabled: true,
  pausedUntil: null,
  afterChat: true,
  quietAfterMinutes: 20,
  reviewTimes: ["08:30"],
  quietStart: "21:00",
  quietEnd: "08:00",
  dailyLimit: 2,
  modelDailyLimit: 6,
  spacingMinutes: 90,
  preferences: "",
};

test("the reflections tab lists reflections and skills only, also under its old address", async () => {
  const kinds = ["reflection", "skill", "feed", "briefing", "idea", "memory", "person"];
  const items = kinds.map((kind, at) => ({ id: kind, kind, title: `One ${kind}`, text: "Text", at: at + 1 }));
  for (const hash of ["#reflections", "#memory"]) {
    const desk = await open(hash, { "/intelligence": { items } });
    assert.equal(desk.title, "Reflections and skills");
    assert.deepEqual(desk.current, ["#reflections"]);
    assert.deepEqual(desk.headings, ["One skill", "One reflection"]);
  }
  const feed = await open("#feed", { "/intelligence": { items } });
  assert.deepEqual(feed.headings, ["One briefing", "One feed"]);
  assert.deepEqual((await open("#ideas", { "/intelligence": { items } })).headings, ["One idea"]);
});

test("links to pages the server does not have are hidden, such as Knowledge with memory turned off", async () => {
  const served = Object.fromEntries(
    [
      "/tasks",
      "/skills",
      "/workspace",
      "/computer",
      "/connections",
      "/channels",
      "/feedback",
      "/preferences",
    ].map((path) => [path, {}]),
  );
  const without = await open("#feed", served, ["/files"]);
  assert.deepEqual(without.hiddenPages, ["/knowledge"]);
  const complete = await open("#feed", { ...served, "/knowledge": {}, "/files": {} });
  assert.deepEqual(complete.hiddenPages, []);
  const { "/skills": _skills, ...noSkills } = served;
  assert.deepEqual((await open("#feed", { ...noSkills, "/knowledge": {}, "/files": {} })).hiddenPages, [
    "/skills",
  ]);
});

test("files have one page: the desk has no copy of the library, and old links lead there", async () => {
  const desk = await open("#library", { "/files": {} });
  assert.deepEqual(desk.replaced, ["/files"]);
  assert.ok(!desk.tabs.includes("#library"));
  assert.ok(html.includes('href="/files"'));
});

test("requests to connected apps wait among the actions, also when the actions plugin is off", async () => {
  const action = {
    id: "a1",
    kind: "browser_open",
    summary: "Open a page",
    status: "pending",
    connector: "local",
    scope: "https://example.com",
    args: { url: "https://example.com" },
    createdAt: 1,
    updatedAt: 1,
  };
  const app = {
    id: "r1",
    slug: "GMAIL_SEND_EMAIL",
    name: "Send an email",
    toolkit: "gmail",
    createdAt: 2,
    expiresAt: Date.now() + 3_600_000,
    href: "/connections#request-r1",
  };
  const capability = { kind: "browser_open", connector: "local", available: true, standing: true };
  const own = { "/actions": { actions: [action], settled: 0, capabilities: [capability] } };
  const connected = { "/connections/requests": { requests: [app] } };

  const both = await open("#actions", { ...own, ...connected });
  assert.deepEqual(both.headings, ["Send an email", "Open a page", "History"]);
  // An app request is decided on its own page, so here it only has the link.
  assert.deepEqual(both.links, ["/connections#request-r1"]);
  await both.press("Approve once");
  assert.deepEqual(both.sent, [{ path: "/actions/decide", body: { id: "a1", decision: "approve" } }]);

  assert.deepEqual((await open("#actions", own)).headings, ["Open a page", "History"]);
  assert.deepEqual((await open("#actions", connected)).headings, ["Send an email"]);
  assert.equal((await open("#actions")).status, "This plugin is disabled.");
});

test("settings say what each switch covers", async () => {
  const desk = await open("#settings", {
    "/api/initiative": { settings, pending: [], decisions: [] },
    "/notify": { configured: true, enabled: false },
  });
  assert.deepEqual(desk.headings, [
    "Permissions",
    "Proactive messages",
    "Pause proactive messages",
    "Phone alerts for new messages",
  ]);
  assert.match(desk.text, /Not paused/);
  assert.match(desk.text, /waiting approvals have their own switch in Channels/);
  await desk.press("Turn on");
  assert.deepEqual(desk.sent, [{ path: "/notify", body: { enabled: true } }]);

  const paused = await open("#settings", {
    "/api/initiative": { settings: { ...settings, pausedUntil: Date.now() + 60_000 } },
  });
  assert.match(paused.text, /Paused until/);
  await paused.press("Resume");
  assert.deepEqual(paused.sent, [{ path: "/api/initiative/settings", body: { pausedUntil: null } }]);
});

test("previewing a different pace keeps preferences and quiet hours and sends nothing", async () => {
  const desk = await open("#settings", {
    "/api/initiative": {
      settings: { ...settings, quietStart: "19:15", preferences: "Weekend hikes" },
      paces,
      timezone: "America/Indiana/Indianapolis",
      today: { sent: 1, reviews: 2 },
    },
  });
  assert.match(desk.text, /America\/Indiana\/Indianapolis · 1 of 2 messages · 2 of 6 private reviews/);
  const field = (key: string) =>
    [...desk.part("section").all("input"), ...desk.part("section").all("textarea")].find(
      (c) => c.name === key,
    )?.value;
  await desk.press("Active · up to 6 messages");
  assert.equal(field("reviewTimes"), paces.active.reviewTimes.join(", "));
  assert.equal(field("modelDailyLimit"), "18");
  assert.equal(field("sourceCooldownMinutes"), "120");
  assert.equal(field("sourceDailyLimit"), "3");
  await desk.press("Light · up to 2 messages");
  assert.equal(field("spacingMinutes"), "90");
  assert.equal(field("quietStart"), "19:15");
  assert.equal(field("preferences"), "Weekend hikes");
  assert.deepEqual(desk.sent, []);
});

test("a pace saved from a stale tab patches only edited settings", async () => {
  const desk = await open("#settings", {
    "/api/initiative": {
      settings: { ...settings, ...paces.active, preferences: "  prior preference  " },
      paces,
    },
    "/api/initiative/settings": {},
  });
  await desk.press("Light · up to 2 messages");
  const form = desk.part("section").all("form")[0]!;
  await (form.onsubmit as (event: object) => Promise<void>)({ preventDefault() {} });
  assert.deepEqual(desk.sent, [{ path: "/api/initiative/settings", body: paces.light }]);
});

test("the activity tab shows what is available when a source is off", async () => {
  const desk = await open("#activity", {
    "/intelligence": { items: [], workflows: [{ name: "nightly", nextAt: 1 }, { name: "study" }] },
    "/specialists": { items: [{ role: "research", status: "running", task: "Find a boat" }] },
  });
  assert.deepEqual(desk.headings, ["Nightly review", "Goal study"]);
  assert.match(desk.text, /Not run yet/);
  assert.match(desk.text, /research · running · Find a boat/);
  assert.match((await open("#activity")).text, /No recent activity/);
});

test("every tab opens under its own name, and an unknown address opens the feed", async () => {
  const { tabs } = await open("#feed");
  assert.equal(new Set(tabs).size, tabs.length);
  for (const tab of tabs) assert.deepEqual((await open(tab)).current, [tab]);
  assert.deepEqual((await open("#constructor")).current, ["#feed"]);
});

test("Feed, Ideas and Goals are a narrow column beside the rail, without a second sidebar", async () => {
  assert.ok(html.includes('<div id="rail"'));
  assert.doesNotMatch(html, /<aside/);
  const css = /<style>([\s\S]*?)<\/style>/.exec(html)![1]!;
  const columns = /body\{[^}]*grid-template-columns:([^;]+);/.exec(css)![1];
  assert.equal(columns, "var(--rail) minmax(0,1fr)");
  const padding = Number(/main\{padding:\d+px (\d+)px/.exec(css)![1]);
  const width = Number(/main\.reading\{max-width:(\d+)px\}/.exec(css)![1]) - 2 * padding;
  assert.ok(width >= 520 && width <= 580, `the text is ${width}px wide`);

  for (const [hash, look] of [
    ["#feed", "reading"],
    ["#ideas", "reading"],
    ["#goals", "reading"],
    ["#activity", ""],
  ] as const)
    assert.equal((await open(hash)).part("main").className, look, hash);
});

test("a tab's own script gets a place beside the heading, which is cleared when the tab fails", async () => {
  const seen: unknown[] = [];
  const draw =
    (fail: boolean) =>
    async (root: Element, ...rest: unknown[]) => {
      const tools = rest.at(-1) as Element;
      seen.push(rest.length);
      tools.append(new Element("button", "Search"));
      if (fail) throw Error("Lost");
      root.append(new Element("p", "Drawn"));
    };
  const tools = (desk: Awaited<ReturnType<typeof open>>) => desk.part("#tools").all("button").length;

  const feed = await open("#feed", {}, [], { zorroStream: draw(false) });
  assert.deepEqual([feed.text, feed.status, tools(feed)], ["Drawn", "", 1]);
  assert.equal((await open("#goals", {}, [], { zorroGoals: draw(false) })).text, "Drawn");
  // The stream is also told which tab it draws.
  assert.deepEqual(seen, [2, 1]);

  const failed = await open("#feed", {}, [], { zorroStream: draw(true) });
  assert.deepEqual([failed.status, tools(failed)], ["Lost", 0]);
});

test("a tab that could not be loaded can be tried again, unless its plugin is off", async () => {
  const offline = ["/intelligence"];
  const items = [{ id: "1", kind: "feed", title: "One feed", text: "Text", at: 1 }];
  const desk = await open("#feed", { "/intelligence": { items } }, offline);
  assert.equal(desk.status, "offline");
  assert.equal(desk.part("section")["aria-busy"], "false");
  offline.length = 0;
  await desk.press("Try again");
  assert.equal(desk.part("#status").textContent, "");
  assert.deepEqual(
    desk
      .part("section")
      .all("h2")
      .map((heading) => heading.textContent),
    ["One feed"],
  );
  assert.equal(desk.part("h1").focused, 1);

  const off = await open("#feed");
  assert.equal(off.status, "This plugin is disabled.");
  assert.equal(off.part("section").all("button").length, 0);
});

test("a popup closes with Escape, with a click elsewhere and once something in it is chosen", async () => {
  const desk = await open("#feed");
  const [first, second] = [new Element("details"), new Element("details")];
  for (const menu of [first, second]) menu.append(new Element("summary"));
  desk.menus.push(first, second);
  const summary = first.all("summary")[0]!;
  /** Something with this tag, in this popup or in none. */
  const target = (tag: string, menu: Element | null = null) => ({
    closest: (selector: string) =>
      selector === "details.menu" ? menu : selector.split(",").includes(tag) ? {} : null,
  });

  first.open = true;
  desk.tell("keydown", { key: "a" });
  assert.equal(first.open, true);
  desk.tell("keydown", { key: "Escape" });
  assert.deepEqual([first.open, summary.focused], [false, 1]);

  first.open = second.open = true;
  desk.tell("focusin", { target: target("summary", second) });
  assert.deepEqual([first.open, second.open], [false, true], "only one is open");
  desk.tell("click", { target: target("p") });
  assert.equal(second.open, false);

  first.open = true;
  desk.tell("click", { target: target("div", first) });
  assert.equal(first.open, true, "nothing was chosen");
  desk.tell("click", { target: target("button", first) });
  assert.deepEqual([first.open, summary.focused], [false, 2]);
  first.open = true;
  desk.tell("click", { target: target("a", first) });
  assert.deepEqual([first.open, summary.focused, desk.part("h1").focused], [false, 2, 1]);
});

test("the desk only asks for addresses that a plugin serves", () => {
  const folder = join(ROOT, "plugins");
  const sources = readdirSync(folder, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts"))
    .map((file) => readFileSync(join(folder, file), "utf8"))
    .join("\n");
  const served = new Set(Array.from(sources.matchAll(/"(?:GET|POST) (\/[^"]*)"/g), ([, path]) => path!));
  const calls = Array.from(script.matchAll(/(?:api|optional)\("(\/[^"?]+)/g), ([, path]) => path!);
  assert.ok(calls.length > 10);
  assert.deepEqual(
    calls.filter((path) => !served.has(path)),
    [],
  );
});
