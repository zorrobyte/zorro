/**
 * IDENTITY.md and SOUL.md in the side panel, and the menu behind its avatar. agent.js runs on a small stand-in for the
 * browser, over the real preferences plugin and its files in a temporary home. Only the model is made up.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import chat from "../plugins/chat/index.ts";
import { instructionsFor, openProfile } from "../plugins/preferences/identity.ts";
import { createPreferences } from "../plugins/preferences/index.ts";
import { digestOf } from "../plugins/preferences/profile.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";

const script = readFileSync(join(import.meta.dirname, "../app/public/agent.js"), "utf8");
const DRAFTS = "zorro:identity-drafts";
const TEXT = "page:SOUL.md:text";

type Screen = { active: Element };

/** Just enough of an element for the panel. Setting markup is an error: everything must arrive as text. */
class Element {
  [property: string]: unknown;
  readonly tag: string;
  readonly screen: Screen;
  parent: Element | undefined;
  nodes: (Element | string)[] = [];
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  listeners = new Map<string, (event: object) => void>();
  classList = { toggle() {} };
  id = "";
  href = "";
  value = "";
  hidden = false;
  disabled = false;
  scrollTop = 0;
  constructor(tag: string, screen: Screen) {
    this.tag = tag;
    this.screen = screen;
  }
  set innerHTML(_: string) {
    throw new Error("The panel must not set markup");
  }
  get textContent(): string {
    return this.nodes.map((node) => (typeof node === "string" ? node : node.textContent)).join(" ");
  }
  set textContent(text: string) {
    this.nodes = [text];
  }
  append(...nodes: (Element | string)[]) {
    for (const node of nodes) if (typeof node !== "string") node.parent = this;
    this.nodes.push(...nodes);
  }
  replaceChildren(...nodes: (Element | string)[]) {
    this.nodes = [];
    this.append(...nodes);
  }
  contains(other: Element | undefined): boolean {
    return other !== undefined && (other === this || this.contains(other.parent));
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  addEventListener(type: string, listener: (event: object) => void) {
    this.listeners.set(type, listener);
  }
  focus() {
    if (!this.disabled) this.screen.active = this;
  }
  all(): Element[] {
    return this.nodes.flatMap((node) => (typeof node === "string" ? [] : [node, ...node.all()]));
  }
  querySelectorAll(selector: string): Element[] {
    const name = /^\[data-(key|scroll)\]$/.exec(selector)?.[1];
    assert.ok(name, `Unknown selector ${selector}`);
    return this.all().filter((element) => name in element.dataset);
  }
}

type App = Awaited<ReturnType<typeof openZorro>>;

/** Zorro in a home of its own, with these files in it. */
async function start(t: TestContext, files: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "zorro-profile-"));
  const home = join(root, "home");
  mkdirSync(home);
  const path = (name: string) => join(home, name);
  for (const [name, text] of Object.entries(files)) writeFileSync(path(name), text);
  for (const method of ["log", "error"] as const) t.mock.method(console, method, () => {});
  const models = createModels();
  models.setProvider(fauxProvider({ provider: "local", models: [{ id: "plain" }] }).provider);
  const config: Config = {
    owner: "Robin",
    timezone: "UTC",
    port: 7800,
    model: "local/plain",
    thinking: "off",
    providers: {},
    plugins: {},
  };
  const app = await openZorro({
    config,
    home,
    models,
    persona: instructionsFor(await openProfile(home, config.owner)),
    plugins: { chat, preferences: createPreferences(() => models) },
  });
  t.after(async () => {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    app,
    root,
    path,
    read: (name: string) => readFileSync(path(name), "utf8"),
    write: (name: string, text: string) => writeFileSync(path(name), text),
    page: browse(app),
  };
}

/** The panel in one browser tab. The same `stored` again is the tab after a reload. */
function browse(app: App, stored = new Map<string, string>()) {
  const screen = {} as Screen;
  const make = (tag: string) => new Element(tag, screen);
  const body = make("body");
  screen.active = body;
  const posts: { path: string; body: Record<string, string> }[] = [];
  const settings: unknown[] = [];
  const wire: { waiting: number; answer?: (() => Response) | undefined } = { waiting: 0 };
  const window: { zorroPanel?: (tab: string) => void; zorroSettings: (route: unknown) => void } = {
    zorroSettings: (route) => void settings.push(route),
  };
  runInNewContext(script, {
    window,
    document: {
      body,
      head: make("head"),
      get activeElement() {
        return screen.active;
      },
      createElement: make,
      getElementById: () => null,
    },
    sessionStorage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
    },
    fetch: async (path: string, init?: RequestInit) => {
      wire.waiting++;
      try {
        const response = await app.fetch(new Request(`http://localhost${path}`, init));
        if ((init?.method ?? "GET") === "GET") return response;
        posts.push({ path, body: JSON.parse(String(init?.body)) });
        // Zorro has done what was asked, whatever the page gets to hear.
        const { answer } = wire;
        wire.answer = undefined;
        return answer ? answer() : response;
      } finally {
        wire.waiting--;
      }
    },
  });
  const settle = async () => {
    for (let quiet = 0; quiet < 3; quiet = wire.waiting ? 0 : quiet + 1) await setTimeout(1);
  };
  const part = (id: string) => {
    const found = body.all().find((element) => element.id === id);
    assert.ok(found, `There is no #${id}`);
    return found;
  };
  const identity = () => part("agent-identity");
  const has = (key: string) => body.all().some(({ dataset }) => dataset.key === key);
  const control = (key: string) => {
    const found = body.all().find(({ dataset }) => dataset.key === key);
    assert.ok(found, `There is no ${key} in: ${identity().textContent}`);
    return found;
  };
  return {
    stored,
    posts,
    settings,
    wire,
    settle,
    part,
    has,
    control,
    identity,
    text: () => identity().textContent,
    focused: () => screen.active.dataset.key,
    links: () =>
      identity()
        .all()
        .filter(({ tag }) => tag === "a")
        .map(({ href }) => href),
    drafts: () => JSON.parse(stored.get(DRAFTS) ?? "[]") as Record<string, string>[],
    async open(tab = "identity") {
      window.zorroPanel!(tab);
      await settle();
    },
    async press(key: string) {
      const button = control(key);
      assert.ok(!button.disabled, `${key} is disabled`);
      (button.onclick as () => void)();
      await settle();
    },
    type(key: string, value: string) {
      const field = control(key);
      assert.ok(!field.readOnly, `${key} cannot be edited`);
      field.value = value;
      (field.oninput as () => void)();
    },
    async submitName() {
      (part("agent-naming").onsubmit as (event: object) => void)({ preventDefault() {} });
      await settle();
    },
    escape: () =>
      part("agent-panel").listeners.get("keydown")!({
        key: "Escape",
        preventDefault() {},
        stopPropagation() {},
      }),
  };
}

test("a page is read as formatted text, without markup, pictures or links to elsewhere", async (t) => {
  const { page } = await start(t, {
    "SOUL.md": [
      "# Voice",
      "",
      "- Be **kind**",
      "- Say `no`",
      "",
      "<img src=x onerror=alert(1)> [docs](/files) [out](https://evil.example/) [odd](//evil.example/)",
      "",
      "```",
      "# not a heading",
      "```",
    ].join("\r\n"),
  });
  await page.open();
  const tags = (tag: string) =>
    page
      .identity()
      .all()
      .filter((element) => element.tag === tag)
      .map(({ textContent }) => textContent);
  assert.match(page.text(), /Identity · IDENTITY\.md[\s\S]*how it describes itself/);
  assert.match(page.text(), /Persona · SOUL\.md[\s\S]*How it talks and behaves/);
  assert.deepEqual(tags("h5"), ["Voice"]);
  assert.deepEqual([tags("strong"), tags("code"), tags("pre")], [["kind"], ["no"], ["# not a heading"]]);
  assert.deepEqual(tags("img"), []);
  assert.match(page.text(), /<img src=x onerror=alert\(1\)>/);
  assert.match(page.text(), /\[out\]\(https:\/\/evil\.example\/\)/);
  assert.deepEqual(page.links(), ["/files", "/preferences"]);

  assert.equal(page.has(TEXT), false);
  await page.press("page:SOUL.md:source");
  assert.equal(page.control("page:SOUL.md:source").attributes.get("aria-pressed"), "true");
  assert.match(String(page.control(TEXT).value), /^# Voice\n\n- Be \*\*kind\*\*\n/);
  assert.equal(page.control("page:SOUL.md:save").disabled, true, "other line ends are not a change");
});

test("looking, switching views, typing and closing save nothing", async (t) => {
  const { app, page, read } = await start(t);
  const before = [read("IDENTITY.md"), read("SOUL.md")];
  await page.open();
  await page.press("page:SOUL.md:source");
  page.type(TEXT, "Be **bold**.\n");
  await page.press("page:SOUL.md:read");
  assert.match(page.text(), /This is your unsaved text/);
  assert.ok(
    page
      .identity()
      .all()
      .some(({ tag, textContent }) => tag === "strong" && textContent === "bold"),
    "the preview is of the unsaved text",
  );
  await page.press("me");
  page.type("name", "Nova");
  for (const tab of ["activity", "schedule", "approvals", "inbox", "identity"]) await page.open(tab);
  await page.press("refresh");
  page.escape();
  page.escape();
  assert.equal(page.part("agent-panel").hidden, true);

  // The tab was reloaded. The text is still there, and still nowhere else.
  const reloaded = browse(app, page.stored);
  await reloaded.open();
  await reloaded.press("page:SOUL.md:source");
  assert.equal(reloaded.control(TEXT).value, "Be **bold**.\n");
  assert.deepEqual([page.posts, reloaded.posts], [[], []]);
  assert.deepEqual([read("IDENTITY.md"), read("SOUL.md")], before);

  const odd = browse(app, new Map([[DRAFTS, '[null, {"file": "../x"}, {"file": "SOUL.md", "text": 7}]']]));
  await odd.open();
  assert.doesNotMatch(odd.text(), /unsaved text/);
});

test("a save sends one page, once, with the version it was made from", async (t) => {
  const { app, page, read } = await start(t, { "SOUL.md": "Be brief.\n" });
  const identity = read("IDENTITY.md");
  await page.open();
  await page.press("page:SOUL.md:source");
  page.type(TEXT, "Be kind.\n");
  const save = page.control("page:SOUL.md:save");
  // Twice before there is an answer.
  (save.onclick as () => void)();
  (save.onclick as () => void)();
  assert.equal(page.control(TEXT).readOnly, true);
  assert.equal(page.focused(), TEXT);
  await page.settle();
  assert.deepEqual(page.posts, [
    {
      path: "/identity/pages",
      body: { file: "SOUL.md", digest: digestOf("Be brief.\n"), text: "Be kind.\n" },
    },
  ]);
  assert.match(page.text(), /Saved\./);
  assert.deepEqual([read("SOUL.md"), read("IDENTITY.md")], ["Be kind.\n", identity]);
  assert.match((await app.zorro.main.agent(app.zorro.ctx)).instructions!, /Be kind\.$/);
  assert.deepEqual(page.drafts(), []);

  // The next one starts from what the last one made.
  page.type(TEXT, "Be kinder.\n");
  await page.press("page:SOUL.md:save");
  assert.equal(page.posts[1]!.body.digest, digestOf("Be kind.\n"));
  assert.equal(read("SOUL.md"), "Be kinder.\n");
});

test("a page that changed elsewhere is replaced only once the new version was shown", async (t) => {
  const { page, read, write } = await start(t, { "SOUL.md": "First.\n" });
  await page.open();
  await page.press("page:SOUL.md:source");
  page.type(TEXT, "Mine.\n");
  write("SOUL.md", "Theirs.\n");
  await page.press("page:SOUL.md:save");
  assert.equal(read("SOUL.md"), "Theirs.\n");
  assert.equal(page.control(TEXT).value, "Mine.\n");
  assert.match(page.text(), /changed since you began[\s\S]*Theirs\./);
  assert.equal(page.has("page:SOUL.md:save"), false);

  // Replacing is for the version that was shown, not for one that came after it.
  write("SOUL.md", "Theirs, later.\n");
  await page.press("page:SOUL.md:replace");
  assert.equal(read("SOUL.md"), "Theirs, later.\n");
  assert.match(page.text(), /Theirs, later\./);
  await page.press("page:SOUL.md:replace");
  assert.equal(read("SOUL.md"), "Mine.\n");
  assert.match(page.text(), /Saved\./);

  // A change is also noticed before anything is saved. Taking it over saves nothing.
  page.type(TEXT, "Mine again.\n");
  write("SOUL.md", "Theirs at last.\n");
  await page.open();
  assert.match(page.text(), /changed since you began/);
  await page.press("page:SOUL.md:take");
  await page.press("page:SOUL.md:gone");
  assert.equal(page.control(TEXT).value, "Theirs at last.\n");
  assert.equal(page.posts.length, 3);
  assert.equal(read("SOUL.md"), "Theirs at last.\n");
});

test("unsaved text is dropped only after a yes", async (t) => {
  const { page, read } = await start(t, { "SOUL.md": "Be brief.\n" });
  await page.open();
  await page.press("page:SOUL.md:source");
  page.type(TEXT, "Mine.");
  await page.press("page:SOUL.md:undo");
  assert.equal(page.focused(), "page:SOUL.md:keep");
  await page.press("page:SOUL.md:keep");
  assert.equal(page.control(TEXT).value, "Mine.");
  assert.equal(page.drafts().length, 1);
  await page.press("page:SOUL.md:undo");
  await page.press("page:SOUL.md:gone");
  assert.equal(page.control(TEXT).value, "Be brief.\n");
  assert.deepEqual(page.drafts(), []);

  page.type(TEXT, "Mine.");
  page.type(TEXT, "Be brief.\n");
  assert.deepEqual(page.drafts(), [], "typed back, it is no change");
  assert.deepEqual(page.posts, []);
  assert.equal(read("SOUL.md"), "Be brief.\n");
});

test("a refused save keeps the text, and one whose answer was lost counts as saved", async (t) => {
  const { page, read } = await start(t, { "IDENTITY.md": "Name: Nova\n", "SOUL.md": "Be brief.\n" });
  await page.open();
  await page.press("page:IDENTITY.md:source");
  const long = `Name: ${"x".repeat(50)}\n`;
  page.type("page:IDENTITY.md:text", long);
  await page.press("page:IDENTITY.md:save");
  assert.match(page.text(), /under 40 characters\. Your text is still here\./);
  assert.equal(page.control("page:IDENTITY.md:text").value, long);
  assert.equal(read("IDENTITY.md"), "Name: Nova\n");

  await page.press("page:SOUL.md:source");
  page.type(TEXT, "Be kind.\n");
  page.wire.answer = () => {
    throw new Error("offline");
  };
  await page.press("page:SOUL.md:save");
  assert.equal(read("SOUL.md"), "Be kind.\n");
  assert.match(page.text(), /Saved\./);
  assert.deepEqual(
    page.drafts().map(({ file }) => file),
    ["IDENTITY.md"],
  );

  // Saved, but not in use yet, is said as it is.
  page.type(TEXT, "Be bold.\n");
  const late = "Your changes are saved, but only take effect after a restart.";
  page.wire.answer = () => Response.json({ error: late }, { status: 500 });
  await page.press("page:SOUL.md:save");
  assert.ok(page.text().includes(late));
  assert.doesNotMatch(page.text(), /restart\. Your text is still here/);
  assert.equal(page.posts.length, 3, "nothing is sent a second time by itself");
});

test("a name from the menu waits in IDENTITY.md until that is saved", async (t) => {
  const { app, page, read } = await start(t, { "IDENTITY.md": "Name: Nova\n\nI keep the lighthouse.\n" });
  await page.open("schedule");
  assert.equal(page.part("agent-menu").hidden, true);
  await page.press("me");
  assert.equal(page.part("agent-menu").hidden, false);
  assert.equal(page.control("me").attributes.get("aria-expanded"), "true");
  assert.equal(page.control("name").value, "Nova");
  page.type("name", " Iris $& Co ");
  page.escape();
  assert.equal(page.part("agent-menu").hidden, true);
  assert.equal(page.part("agent-panel").hidden, false, "Escape closes the menu first");
  await page.press("me");
  assert.equal(page.control("name").value, " Iris $& Co ", "what was typed is still there");

  await page.submitName();
  assert.equal(page.part("agent-menu").hidden, true);
  assert.equal(page.identity().hidden, false);
  assert.equal(page.focused(), "page:IDENTITY.md:text");
  const text = "Name: Iris $& Co\n\nI keep the lighthouse.\n";
  assert.equal(page.control("page:IDENTITY.md:text").value, text);
  assert.deepEqual(page.posts, []);
  assert.equal(read("IDENTITY.md"), "Name: Nova\n\nI keep the lighthouse.\n");

  await page.press("page:IDENTITY.md:save");
  assert.equal(read("IDENTITY.md"), text);
  assert.match((await app.zorro.main.agent(app.zorro.ctx)).instructions!, /^Your name is Iris \$& Co\./);
  assert.equal(
    page
      .identity()
      .all()
      .find(({ tag }) => tag === "h3")?.textContent,
    "Iris $& Co",
  );
  assert.equal(page.posts.length, 1);
});

test("the voice is chosen in the settings, and opening them changes nothing", async (t) => {
  const { page } = await start(t);
  await page.open();
  await page.press("me");
  assert.equal(page.part("agent-voice").hidden, false);
  await page.press("voice");
  assert.deepEqual(page.settings, ["voice"]);
  assert.deepEqual(page.posts, []);
});

test("pages that cannot be read are not offered for editing, and what is in use is shown", async (t) => {
  const { page, path, root } = await start(t, { "SOUL.md": "Be brief.\n" });
  writeFileSync(join(root, "outside.md"), "Outside words.");
  rmSync(path("SOUL.md"));
  symlinkSync(join(root, "outside.md"), path("SOUL.md"));
  await page.open();
  assert.equal(page.text().split("SOUL.md is a link").length, 2, "it is said once");
  assert.match(page.text(), /Be brief\./);
  assert.doesNotMatch(page.text(), /Outside words/);
  assert.equal(page.has("page:SOUL.md:source"), false);

  rmSync(path("SOUL.md"));
  writeFileSync(path("SOUL.md"), "Back again.\n");
  await page.press("pages:retry");
  assert.equal(page.has("page:SOUL.md:source"), true);
  assert.match(page.text(), /Back again\./);
});
