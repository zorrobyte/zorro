/**
 * The Computer tab of the side panel. agent.js runs on a small stand-in for the browser: first with canned answers, then
 * with those of a real server that has a temporary home, a scripted model and a web browser that only exists in memory.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import {
  type AssistantMessage,
  createModels,
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import chatPlugin from "../plugins/chat/index.ts";
import type { Browser } from "../plugins/computer/browser.ts";
import { createComputerPlugin } from "../plugins/computer/index.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";

const script = readFileSync(join(import.meta.dirname, "../app/public/agent.js"), "utf8");
const STATE = "/computer/state";
const TABS = ["activity", "schedule", "approvals", "identity", "inbox"];

// ---- The panel in a stand-in for the browser ----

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
  tabIndex = 0;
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
  get children(): Element[] {
    return this.nodes.filter((node) => typeof node !== "string");
  }
  get isConnected(): boolean {
    return this.tag === "body" || (this.parent?.isConnected ?? false);
  }
  root(): Element {
    return this.parent ? this.parent.root() : this;
  }
  append(...nodes: (Element | string)[]) {
    for (const node of nodes) if (typeof node !== "string") node.parent = this;
    this.nodes.push(...nodes);
  }
  replaceChildren(...nodes: (Element | string)[]) {
    // As in a browser, an element that leaves the page loses the focus.
    if (this.screen.active !== this && this.contains(this.screen.active)) this.screen.active = this.root();
    for (const child of this.children) child.parent = undefined;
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
    this.screen.active = this;
  }
  all(): Element[] {
    return this.children.flatMap((child) => [child, ...child.all()]);
  }
  querySelectorAll(selector: string): Element[] {
    const name = /^\[data-(key|scroll)\]$/.exec(selector)?.[1];
    assert.ok(name, `Unknown selector ${selector}`);
    return this.all().filter((element) => name in element.dataset);
  }
}

type Fetch = (path: string, init?: RequestInit) => Response | Promise<Response>;

function browse(answer: Fetch, stored = new Map<string, string>()) {
  const screen = {} as Screen;
  const make = (tag: string) => new Element(tag, screen);
  const body = make("body");
  screen.active = body;
  const requests: { path: string; method: string }[] = [];
  const timers: (() => unknown)[] = [];
  let waiting = 0;
  const window: { zorroPanel?: (tab?: string) => void } = {};
  const document = {
    body,
    head: make("head"),
    hidden: false,
    get activeElement() {
      return screen.active;
    },
    createElement: make,
    getElementById: () => null,
  };
  runInNewContext(script, {
    window,
    document,
    sessionStorage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
    },
    setTimeout: (run: () => unknown) => void timers.push(run),
    fetch: async (path: string, init?: RequestInit) => {
      requests.push({ path, method: init?.method ?? "GET" });
      waiting++;
      try {
        return await answer(path, init);
      } finally {
        waiting--;
      }
    },
  });
  const settle = async () => {
    for (let quiet = 0; quiet < 3; quiet = waiting ? 0 : quiet + 1) await delay(1);
  };
  const part = (id: string) => {
    const found = body.all().find((element) => element.id === id);
    assert.ok(found, `There is no #${id}`);
    return found;
  };
  const tab = (name: string) => part(`agent-tab-${name}`);
  const computer = () => part("agent-computer");
  return {
    stored,
    requests,
    timers,
    document,
    settle,
    tab,
    computer,
    text: () => computer().textContent,
    links: () =>
      computer()
        .all()
        .filter(({ tag }) => tag === "a"),
    tags: () =>
      computer()
        .all()
        .filter(({ className }) => String(className).startsWith("agent-tag"))
        .map(({ textContent }) => textContent),
    focused: () => screen.active,
    /** The tab whose view is shown. There is always exactly one, and only it is in the order of the Tab key. */
    shown() {
      const names = [...TABS, "computer"];
      const open = names.filter((name) => !part(`agent-${name}`).hidden);
      assert.equal(open.length, 1, `Shown: ${open}`);
      assert.deepEqual(
        names.filter((name) => tab(name).attributes.get("aria-selected") === "true"),
        open,
      );
      assert.deepEqual(
        names.filter((name) => tab(name).tabIndex === 0),
        open,
      );
      assert.equal(tab(open[0]!).hidden, false, "the open tab can be seen");
      return open[0]!;
    },
    async open(name?: string) {
      window.zorroPanel!(name);
      await settle();
    },
    async key(key: string) {
      part("agent-tab-activity").parent!.listeners.get("keydown")!({ key, preventDefault() {} });
      await settle();
    },
    async press(key: string) {
      const button = body.all().find(({ dataset }) => dataset.key === key);
      assert.ok(button, `There is no ${key}`);
      (button.onclick as () => void)();
      await settle();
    },
    async escape() {
      part("agent-panel").listeners.get("keydown")!({
        key: "Escape",
        preventDefault() {},
        stopPropagation() {},
      });
      await settle();
    },
    /** Lets the time pass that the panel waits for. */
    async tick() {
      const due = timers.splice(0);
      assert.equal(due.length, 1, "one timer at a time");
      await due[0]!();
      await settle();
    },
    states: () => requests.filter(({ path }) => path === STATE).length,
  };
}

/** A panel whose server only knows about the browser. `now` is what it says: undefined is a plugin that is not there. */
function canned(now: unknown, stored?: Map<string, string>) {
  const wire = { now };
  const page = browse((path) => {
    if (path !== STATE || wire.now === undefined) return new Response("Not found", { status: 404 });
    if (wire.now instanceof Error) throw wire.now;
    return wire.now instanceof Response ? wire.now.clone() : Response.json(wire.now);
  }, stored);
  return Object.assign(page, { wire });
}

const AT = Date.UTC(2026, 11, 20, 12);
const task = (id: string, more: object = {}) => ({
  id,
  text: `Task ${id}`,
  status: "running",
  at: AT,
  ...more,
});
const state = (more: object = {}) => ({
  enabled: true,
  owner: "Owner",
  control: "zorro",
  tasks: [],
  log: [],
  permissions: [],
  files: [],
  ...more,
});
const OFF = { enabled: false, problem: "The browser is switched off." };

test("without a browser there is no tab, and no key leads to it", async () => {
  const broken = Response.json({ error: "Broken" }, { status: 500 });
  for (const answer of [undefined, OFF, new Error("offline"), broken]) {
    const page = canned(answer);
    assert.deepEqual(page.requests, [], "nothing is asked before the panel opens");
    await page.open("schedule");
    assert.equal(page.tab("computer").hidden, true);
    assert.equal(page.states(), 1);
    await page.key("End");
    assert.equal(page.shown(), "inbox");
    await page.key("ArrowRight");
    assert.equal(page.shown(), "activity");
    await page.key("ArrowLeft");
    assert.equal(page.shown(), "inbox");
    assert.equal(page.focused(), page.tab("inbox"));
    assert.equal(page.tab("computer").hidden, true);
    assert.deepEqual(page.timers, []);
  }
});

test("with a browser the tab comes last and works with the keys like the others", async () => {
  const page = canned(state());
  await page.open("identity");
  const tab = page.tab("computer");
  assert.equal(tab.hidden, false);
  assert.equal(page.shown(), "identity", "the owner stays where they are");
  assert.equal(page.focused(), page.tab("identity"));
  assert.deepEqual(
    tab.parent!.children.map(({ id }) => id),
    [...TABS, "computer"].map((name) => `agent-tab-${name}`),
  );
  assert.equal(tab.attributes.get("role"), "tab");
  assert.equal(tab.attributes.get("aria-controls"), "agent-computer");
  assert.equal(page.computer().attributes.get("aria-labelledby"), "agent-tab-computer");

  await page.key("End");
  assert.equal(page.shown(), "computer");
  assert.equal(page.focused(), tab);
  assert.match(page.text(), /Zorro is not working in its browser/);
  assert.deepEqual(page.tags(), [], "being switched on is not a status");
  assert.deepEqual(
    page.links().map(({ href }) => href),
    ["/computer"],
  );
  await page.key("ArrowRight");
  assert.equal(page.shown(), "activity");
  await page.key("ArrowLeft");
  assert.equal(page.shown(), "computer");
  await page.key("Home");
  assert.equal(page.shown(), "activity");
  assert.equal(tab.hidden, false, "it stays when another tab is open");
});

test("Activity passes on what it reads, so that the state is read once", async () => {
  const page = canned(state({ tasks: [task("t1")] }));
  await page.open("activity");
  assert.equal(page.states(), 1);
  assert.equal(page.tab("computer").hidden, false);

  page.wire.now = OFF;
  await page.press("refresh");
  assert.equal(page.states(), 2);
  assert.equal(page.tab("computer").hidden, true);

  // A failure says nothing about whether there is a browser.
  page.wire.now = state();
  await page.press("refresh");
  page.wire.now = new Error("offline");
  await page.press("refresh");
  assert.equal(page.tab("computer").hidden, false);
});

test("a tab that was left open is given up when the browser is gone", async () => {
  for (const gone of [undefined, OFF]) {
    const page = canned(gone, new Map([["zorro:panel", "computer"]]));
    await page.open();
    assert.equal(page.shown(), "activity");
    assert.equal(page.focused(), page.tab("activity"));
    assert.equal(page.tab("computer").hidden, true);
    assert.equal(page.stored.get("zorro:panel"), "activity");
    await page.open("computer");
    assert.equal(page.shown(), "activity", "nor can it be asked for");
    assert.equal(page.focused(), page.tab("activity"));
  }
  const kept = canned(state(), new Map([["zorro:panel", "computer"]]));
  await kept.open();
  assert.equal(kept.shown(), "computer");
});

test("only running tasks are listed, with the state that was recorded", async () => {
  const page = canned(
    state({
      tasks: [task("t2", { text: "<b>Find</b> a table" }), task("t1", { status: "done", result: "OLD" })],
    }),
  );
  await page.open("computer");
  assert.ok(page.text().includes("<b>Find</b> a table"), "a task is text");
  assert.deepEqual(page.tags(), ["Running"]);
  assert.doesNotMatch(page.text(), /Task t1|OLD/);
  assert.deepEqual(
    page.links().map(({ href, textContent }) => [href, textContent]),
    [["/computer", "Watch or take over →"]],
  );

  page.wire.now = state({
    tasks: [task("t2")],
    blocked: { site: "https://shop.example.com", reason: "PAGE" },
  });
  await page.press("refresh");
  assert.match(page.text(), /https:\/\/shop\.example\.com does not let Zorro go on/);

  page.wire.now = state({ tasks: [task("t2")], control: "owner" });
  await page.press("refresh");
  assert.deepEqual(page.tags(), ["Waiting"]);
  assert.match(page.text(), /You have the browser\. Zorro waits until you hand it back/);

  for (const status of ["done", "failed", "cancelled"]) {
    page.wire.now = state({ tasks: [task("t2", { status })] });
    await page.press("refresh");
    assert.deepEqual(page.tags(), [], status);
    assert.match(page.text(), /Zorro is not working in its browser/);
  }
});

test("a request leads to the browser's page and shows nothing private", async () => {
  const secret = {
    summary: "SECRET-SUMMARY",
    detail: "SECRET-TYPED",
    reason: "SECRET-REASON",
  };
  const pending = { id: "p1", site: "https://shop.example.com", standing: true, expiresAt: AT, ...secret };
  const log = [{ id: "p1", at: AT, taskId: "t1", kind: "type", status: "waiting", shot: true, ...secret }];
  const more = { url: "https://shop.example.com/?SECRET-URL", title: "SECRET-TITLE", log };
  const page = canned(state({ ...more, tasks: [task("t1")], pending: { ...pending, kind: "approval" } }));
  const look = (words: RegExp, link: string) => {
    assert.deepEqual(page.tags(), ["Waiting"]);
    assert.match(page.text(), words);
    assert.doesNotMatch(page.text(), /SECRET/);
    assert.deepEqual(
      page.links().map(({ href, textContent }) => [href, textContent]),
      [["/computer", link]],
    );
    const controls = page.computer().all();
    assert.ok(!controls.some(({ tag }) => ["button", "input", "form", "img"].includes(tag)));
  };
  await page.open("computer");
  look(/Task t1[\s\S]*asks for your approval on https:\/\/shop\.example\.com/, "Review or take over →");

  page.wire.now = state({ ...more, tasks: [task("t1")], pending: { ...pending, kind: "question" } });
  await page.press("refresh");
  look(/Task t1[\s\S]*has a question for you/, "Answer or take over →");

  // Its line has left the history. No task is said to wait that is not known to.
  page.wire.now = state({ log: [], tasks: [], pending: { ...pending, kind: "approval" } });
  await page.press("refresh");
  look(/A step in the browser[\s\S]*asks for your approval/, "Review or take over →");

  assert.ok(page.requests.every(({ path, method }) => method === "GET" && !/shot|live|file/.test(path)));
});

test("the open tab keeps up, without moving what did not change", async () => {
  const page = canned(state({ tasks: [task("t1")] }));
  await page.open("computer");
  const [link] = page.links();
  link!.focus();
  await page.tick();
  assert.equal(page.states(), 2);
  assert.equal(page.links()[0], link, "nothing new, so nothing is drawn");

  const pending = { id: "p1", kind: "approval", expiresAt: AT };
  page.wire.now = state({ tasks: [task("t1")], pending, log: [{ id: "p1", taskId: "t1" }] });
  await page.tick();
  assert.deepEqual(page.tags(), ["Waiting"]);
  assert.notEqual(page.links()[0], link);
  assert.equal(page.focused(), page.links()[0], "the link keeps the focus");

  // Nobody looks at a page in the background.
  page.document.hidden = true;
  const before = page.states();
  await page.tick();
  assert.equal(page.states(), before);
  page.document.hidden = false;
  await page.tick();
  assert.equal(page.states(), before + 1);

  page.wire.now = OFF;
  await page.tick();
  assert.equal(page.shown(), "activity");
  assert.equal(page.focused(), page.tab("activity"));
  assert.deepEqual(page.timers, []);
});

test("it stops asking when another tab is open or the panel is closed", async () => {
  for (const leave of ["schedule", "escape"]) {
    const page = canned(state());
    await page.open("computer");
    if (leave === "escape") await page.escape();
    else await page.open(leave);
    const before = page.states();
    await page.tick();
    assert.equal(page.states(), before, leave);
    assert.deepEqual(page.timers, [], leave);
    await page.open("computer");
    assert.equal(page.timers.length, 1, "and starts again with the tab");
  }
});

test("a state that cannot be loaded is said, and what was loaded stays", async () => {
  const page = canned(new Error("offline"));
  await page.open("computer");
  assert.equal(page.shown(), "computer");
  assert.match(page.text(), /Couldn’t reach Zorro/);
  assert.deepEqual(page.tags(), []);
  assert.deepEqual(page.timers, []);

  page.wire.now = state({ tasks: [task("t1")] });
  await page.press("computer:retry");
  assert.match(page.text(), /Task t1/);
  assert.doesNotMatch(page.text(), /Couldn’t reach Zorro/);

  page.wire.now = Response.json({ error: "The disk is full." }, { status: 500 });
  await page.tick();
  assert.match(page.text(), /The disk is full\.[\s\S]*Showing what was loaded before[\s\S]*Task t1/);
  const [link] = page.links();
  await page.tick();
  assert.equal(page.links()[0], link, "a failure is not said again and again");
  page.wire.now = state({ tasks: [task("t1")] });
  await page.tick();
  assert.doesNotMatch(page.text(), /The disk is full/);
});

test("an answer that comes late does not replace a newer one", async () => {
  const slow = Promise.withResolvers<Response>();
  let answer: () => Response | Promise<Response> = () => Response.json(state({ tasks: [task("first")] }));
  const page = browse((path) => (path === STATE ? answer() : new Response("Not found", { status: 404 })));
  await page.open("computer");
  answer = () => slow.promise;
  const polled = page.timers.splice(0)[0]!();
  answer = () => Response.json(state({ tasks: [task("new")] }));
  // Not settled: the slow answer is still to come.
  (
    page
      .computer()
      .parent!.all()
      .find(({ dataset }) => dataset.key === "refresh")!.onclick as () => void
  )();
  await delay(10);
  assert.match(page.text(), /Task new/);
  slow.resolve(Response.json(state({ tasks: [task("old")] })));
  await polled;
  await page.settle();
  assert.match(page.text(), /Task new/);
  assert.doesNotMatch(page.text(), /Task old/);
});

// ---- With a real server ----

type App = Awaited<ReturnType<typeof openZorro>>;

const HOME = "https://shop.example.com/?token=PRIVATE-ADDRESS";

/** Zorro in a temporary home, with a scripted model and a browser that notes where it was sent. */
async function start(t: TestContext, computer: Record<string, unknown>) {
  const home = mkdtempSync(join(tmpdir(), "zorro-agent-computer-"));
  const visited: string[] = [];
  const unexpected = async (): Promise<never> => assert.fail("The test does not use this");
  const browser: Browser = {
    url: () => "about:blank",
    title: async () => "",
    navigate: async (to) => void visited.push(to),
    inspect: async () => ({
      url: "about:blank",
      title: "",
      text: "",
      targets: [],
      more: false,
      captcha: false,
    }),
    target: async () => undefined,
    click: unexpected,
    type: unexpected,
    download: unexpected,
    screenshot: async () => Buffer.from("picture"),
    input: unexpected,
    importCookies: unexpected,
    notes: () => [],
    save: async () => {},
    close: async () => {},
  };
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const call = (name: string, input: Parameters<typeof fauxToolCall>[1]) =>
    fauxAssistantMessage(fauxToolCall(name, input), { stopReason: "toolUse" });
  const chat: AssistantMessage[] = [
    call("browser_task", { task: "Read the shop." }),
    fauxAssistantMessage("On it."),
  ];
  const worker: AssistantMessage[] = [call("browser_navigate", { url: HOME, why: "PRIVATE-REASON" })];
  const respond: FauxResponseFactory = (context) => {
    // Only the conversation that works in the browser is offered this tool.
    const working = JSON.stringify(context).includes('"browser_navigate"');
    return (working ? worker : chat).shift() ?? fauxAssistantMessage("Nothing more.");
  };
  faux.setResponses(Array.from({ length: 20 }, () => respond));
  const model = faux.getModel();
  const config: Config = {
    owner: "Owner",
    timezone: "UTC",
    port: 7800,
    model: `${model.provider}/${model.id}`,
    thinking: "off",
    providers: {},
    plugins: { computer },
  };
  const plugins = { chat: chatPlugin, computer: createComputerPlugin(async () => browser) };
  const app = await openZorro({ config, home, models, persona: "test", plugins });
  t.after(async () => {
    await app.close();
    rmSync(home, { recursive: true, force: true });
  });
  const page = browse(async (path, init) => app.fetch(new Request(`http://localhost${path}`, init)));
  return { app, page, visited };
}

async function ask(app: App, path: string, body?: object) {
  const response = await app.fetch(
    new Request(
      `http://localhost${path}`,
      body && {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      },
    ),
  );
  const text = await response.text();
  assert.equal(response.status, 200, `${path}: ${text}`);
  return JSON.parse(text);
}

test("a real task waits for the owner, who alone decides on its page", { timeout: 20_000 }, async (t) => {
  const { app, page, visited } = await start(t, { enabled: true, executable: "/opt/chromium/chrome" });
  await page.open("computer");
  assert.match(page.text(), /Zorro is not working in its browser/);

  await ask(app, "/send", { text: "What does the shop say?" });
  const waiting = async () => (await ask(app, STATE)).pending?.id as string | undefined;
  const end = Date.now() + 5_000;
  while (!(await waiting())) {
    assert.ok(Date.now() < end, "The browser never asked");
    await delay(5);
  }
  const id = await waiting();
  await page.tick();
  assert.deepEqual(page.tags(), ["Waiting"]);
  assert.match(page.text(), /Read the shop\.[\s\S]*asks for your approval on https:\/\/shop\.example\.com/);
  assert.doesNotMatch(page.text(), /PRIVATE/);

  // Looking, refreshing and moving about decide nothing.
  await page.press("refresh");
  await page.key("ArrowLeft");
  await page.key("ArrowRight");
  assert.equal(page.shown(), "computer");
  assert.equal(await waiting(), id);
  assert.ok(page.requests.every(({ method }) => method === "GET"));

  await ask(app, "/computer/control", { to: "owner" });
  await page.tick();
  assert.deepEqual(page.tags(), ["Waiting"]);
  assert.match(page.text(), /You have the browser\. Zorro waits until you hand it back/);

  await ask(app, "/computer/stop", {});
  await page.tick();
  assert.deepEqual(page.tags(), []);
  assert.match(page.text(), /You have the browser\. Zorro is not working in it/);
  await ask(app, "/computer/control", { to: "zorro" });
  await page.tick();
  assert.match(page.text(), /Zorro is not working in its browser/);
  assert.deepEqual(visited, [], "the step was never taken");
  assert.deepEqual((await ask(app, STATE)).permissions, []);
});

test("a real server with the browser switched off, or set up wrongly, has no tab", async (t) => {
  for (const settings of [{ enabled: false }, { enabled: true, executable: "chrome" }]) {
    const { app, page } = await start(t, settings);
    assert.equal((await ask(app, STATE)).enabled, false);
    await page.open("approvals");
    assert.equal(page.shown(), "approvals");
    assert.equal(page.tab("computer").hidden, true);
    await page.open("computer");
    assert.equal(page.shown(), "activity");
  }
});
