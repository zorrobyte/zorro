/** The desk page: its script runs here on a small stand-in for the browser, with canned answers from the server. */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { runInNewContext } from "node:vm";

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
  focus() {}
  all(tag: string): Element[] {
    return this.children.flatMap((child) => [...(child.tag === tag ? [child] : []), ...child.all(tag)]);
  }
}

type Sent = { path: string; body: unknown };

/** Opens the desk at `hash`. A path without an answer is served by no plugin. */
async function open(hash: string, answers: Record<string, unknown> = {}, offline: string[] = []) {
  const parts = new Map(["nav", "h1", "#intro", "#status", "section"].map((tag) => [tag, new Element(tag)]));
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
      querySelector: part,
      querySelectorAll: (selector: string) =>
        selector === "#pages a" ? pages : [...part("nav").all("a"), ...pages],
      getElementById: () => null,
      createElement: (tag: string) => new Element(tag),
      createTextNode: (text: string) => new Element("#text", text),
      createDocumentFragment: () => new Element("#fragment"),
    },
    location: { hash, protocol: "http:", replace: (to: string) => replaced.push(to) },
    addEventListener() {},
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
    title: part("h1").textContent,
    status: part("#status").textContent,
    text: section.textContent,
    headings: section.all("h2").map((heading) => heading.textContent),
    links: section.all("a").map(({ href }) => href),
    tabs: part("nav")
      .all("a")
      .map(({ href }) => href),
    current: part("nav")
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
    ["/tasks", "/workspace", "/computer", "/connections", "/channels", "/feedback", "/preferences"].map(
      (path) => [path, {}],
    ),
  );
  const without = await open("#feed", served, ["/files"]);
  assert.deepEqual(without.hiddenPages, ["/knowledge"]);
  const complete = await open("#feed", { ...served, "/knowledge": {}, "/files": {} });
  assert.deepEqual(complete.hiddenPages, []);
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
