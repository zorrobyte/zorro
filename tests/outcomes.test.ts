/** Goals: how they are kept, and their part of the desk on a small stand-in for the browser with the real routes. */
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
  createRegistry,
  defineTask,
  type GenerationHooks,
  GenerationTask,
  Harness,
  type HookApi,
  MemoryStorage,
  type ToolExecutionApi,
} from "@earendil-works/pi-durable";
import goalsPlugin, { type Goal, Goals } from "../plugins/goals/index.ts";
import type { GoalView } from "../plugins/goals/model.ts";
import schedule from "../plugins/schedule/index.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import type { Zorro } from "../src/plugin.ts";

const ROOT = join(import.meta.dirname, "..");
const script = readFileSync(join(ROOT, "app/public/outcomes.js"), "utf8");
const ctx = BACKGROUND_CONTEXT;

const invocation = defineTask({
  name: "test.outcomes",
  version: 1,
  initial: () => ({ phase: "start" as const }),
  phases: { start: async () => {} },
  abort: async () => {},
});

/** The goals plugin on an empty session. */
async function fixture(t: TestContext) {
  const harness = await Harness.open(
    new MemoryStorage(),
    { models: createModels(), registry: createRegistry() },
    ctx,
  );
  t.after(() => harness.close(ctx));
  const main = await harness.root(ctx);
  const zorro = {
    config: { owner: "Owner" },
    now: () => "today",
    // A live section logs when it cannot be rendered.
    log: (plugin: string, message: string) => assert.fail(`${plugin}: ${message}`),
    ctx,
    harness,
  } as unknown as Zorro;
  const { routes, extension } = await goalsPlugin(zorro, {});

  const request = async (path: string, body?: unknown) => {
    const method = body === undefined ? "GET" : "POST";
    const url = new URL(path, "http://localhost");
    const handle = routes![`${method} ${url.pathname}`];
    if (!handle) return new Response("Not found", { status: 404 });
    const init = body === undefined ? {} : { method, body: JSON.stringify(body) };
    return handle(new Request(url, init));
  };
  const list = async () => ((await (await request("/goals")).json()) as { goals: GoalView[] }).goals;
  /** Saves as the owner does and gives the goal back. */
  const save = async (body: object, path = "/goals") => {
    const response = await request(path, body);
    assert.equal(response.status, 200, await response.clone().text());
    return ((await response.json()) as { goal: GoalView }).goal;
  };
  const refused = async (body: unknown, path = "/goals") => {
    const response = await request(path, body);
    assert.notEqual(response.status, 200);
    return [response.status, ((await response.json()) as { error: string }).error] as const;
  };
  const seed = (goals: Record<string, Goal>) =>
    harness.commit(async (tx) => {
      Object.assign((await tx.doc(Goals)).goals, goals);
    }, ctx);

  /** One tool call. Using the same one again is what happens after a restart. */
  const newCall = async () =>
    ({
      conversationId: main.id,
      taskId: await main.commit(
        (tx) => tx.createTask(invocation, null, { ownership: { kind: "conversation" } }),
        ctx,
      ),
      commit: main.commit.bind(main),
    }) as ToolExecutionApi;
  const tool = async (name: string, args: Record<string, unknown>, api?: ToolExecutionApi) => {
    const found = extension!.tools!.find((candidate) => candidate.name === name)!;
    const result = await found.execute(args as never, api ?? (await newCall()), ctx);
    return JSON.stringify(result);
  };
  /** The goals as the plugin's own hook puts them in a request, in their tag. */
  const prompt = async () => {
    const registered = extension!.hooks!.filter(({ task }) => task === GenerationTask.definition.name);
    assert.equal(registered.length, 1);
    const { beforeRequest } = registered[0]!.handlers as Pick<GenerationHooks, "beforeRequest">;
    const result = await beforeRequest({ messages: [] }, { conversationId: main.id } as HookApi, ctx);
    const texts = result!.messages.flatMap((message) =>
      message.role === "system" ? [message.sections?.goals] : [],
    );
    assert.equal(texts.length, 1);
    const [text] = texts;
    assert.ok(text, "the request has no goals");
    assert.match(text, /^<goals>\nOwner's goals\. [\s\S]*\n<\/goals>$/);
    return text;
  };
  return { list, main, newCall, prompt, refused, request, save, seed, tool };
}

test("a goal keeps its id, and its summaries and updates say when and by whom", async (t) => {
  const f = await fixture(t);
  const from = Date.now();
  const made = await f.save({ title: "Learn to sail", why: "Freedom", next: "Find a school" });
  assert.match(made.id, /^[0-9a-f]{12}$/);
  assert.equal(made.status, "active");

  await f.save({ id: made.id, summary: "Looking for a school." });
  await f.tool("goal_save", { title: "Learn to sail", summary: "Booked a course.", note: "Course in May" });
  const goal = await f.save({ id: made.id, title: "Sail alone", next: "" });
  assert.equal(goal.id, made.id);
  assert.equal(goal.title, "Sail alone");
  assert.equal(goal.why, "Freedom");
  assert.equal(goal.next, undefined);
  assert.equal(goal.summary?.text, "Booked a course.");
  assert.equal(goal.summary?.by, "zorro");
  assert.equal(goal.summary?.conversation, f.main.id);
  assert.deepEqual(
    goal.summaries.map(({ text, by }) => [text, by]),
    [["Looking for a school.", "owner"]],
  );
  assert.deepEqual(
    goal.updates.map(({ kind, text, by }) => [kind, text, by]),
    [
      ["created", "", "owner"],
      ["summary", "", "owner"],
      ["summary", "", "zorro"],
      ["note", "Course in May", "zorro"],
      ["renamed", "Learn to sail", "owner"],
    ],
  );
  assert.ok(goal.updates.every(({ at }) => at !== null && at >= from && at <= Date.now()));
  // The goal study reads the notes as lines.
  assert.deepEqual(goal.notes, ["today: Course in May"]);
  assert.equal((await f.list()).length, 1);
});

test("completing and reopening are recorded, and saving the same again is not", async (t) => {
  const f = await fixture(t);
  const { id } = await f.save({ title: "Run 5 km" });
  const done = await f.save({ id, status: "done" });
  assert.equal(done.status, "done");
  assert.ok(done.completedAt);
  assert.equal((await f.save({ id, status: "done" })).updates.length, 2);
  const reopened = await f.save({ title: "Run 5 km", status: "active" });
  assert.equal(reopened.id, id);
  assert.equal(reopened.completedAt, undefined);
  const archived = await f.save({ id, status: "dropped" });
  assert.deepEqual(
    archived.updates.map(({ kind }) => kind),
    ["created", "completed", "reopened", "archived"],
  );
});

test("goals from before ids keep working, with one id from the first look on", async (t) => {
  const f = await fixture(t);
  const old: Goal = { title: "Learn Spanish", status: "active", notes: ["Mon: Found a tutor"] };
  await f.seed({ [old.title]: old });
  const [before] = await f.list();
  assert.equal(before!.updates[0]!.text, "Mon: Found a tutor");
  assert.equal(before!.updates[0]!.at, null);
  assert.equal(before!.updates[0]!.by, "unknown");

  await f.tool("goal_save", { title: "Learn Spanish", note: "First lesson" });
  const after = await f.save({ id: before!.id, title: "Speak Spanish" });
  assert.equal(after.id, before!.id);
  assert.deepEqual(
    after.updates.map(({ kind, by }) => [kind, by]),
    [
      ["note", "unknown"],
      ["note", "zorro"],
      ["renamed", "owner"],
    ],
  );
  assert.deepEqual(after.notes, ["Mon: Found a tutor", "today: First lesson"]);
  // The old title is free again.
  assert.notEqual((await f.save({ title: "Learn Spanish", create: true })).id, after.id);
  assert.equal((await f.list()).length, 2);
});

test("subgoals go one level deep", async (t) => {
  const f = await fixture(t);
  const main = await f.save({ title: "Move house" });
  const part = await f.save({ title: "Sell the flat", parent: main.id, create: true });
  assert.equal(part.parent, main.id);
  const other = await f.save({ title: "Declutter" });

  assert.match((await f.refused({ title: "Take photos", parent: part.id }))[1], /cannot have subgoals/);
  assert.match((await f.refused({ id: main.id, parent: other.id }))[1], /cannot become a subgoal/);
  assert.match((await f.refused({ id: other.id, parent: other.id }))[1], /part of itself/);
  assert.equal((await f.refused({ title: "Pack", parent: "nowhere" }))[0], 404);
  assert.deepEqual(
    (await f.list()).map(({ title }) => title),
    ["Move house", "Sell the flat", "Declutter"],
    "a refusal adds nothing",
  );

  await f.tool("goal_save", { title: "Declutter", parent: "Move house" });
  assert.match(
    await f.prompt(),
    /- Move house \(id \w+\)\n {2}- Sell the flat \(id \w+\)\n {2}- Declutter \(id \w+\)/,
  );
  assert.equal((await f.save({ id: other.id, parent: null })).parent, undefined);
});

test("links have a kind, are kept once and can be removed", async (t) => {
  const f = await fixture(t);
  const { id } = await f.save({ title: "Plan a trip" });
  const link = (kind: string, ref: string, title?: string) => f.save({ id, kind, ref, title }, "/goals/link");
  await link("task", "a1b2c3", "Check fares");
  await link("doc", "0123456789ab", "Packing list");
  await link("doc", "0123456789ab", "Packing list, final");
  await f.tool("goal_link", { goal: "Plan a trip", kind: "space", ref: "trip", title: "Trip" });
  let [goal] = await f.list();
  assert.deepEqual(
    goal!.links.map(({ kind, ref, title, by }) => [kind, ref, title, by]),
    [
      ["task", "a1b2c3", "Check fares", "owner"],
      ["doc", "0123456789ab", "Packing list, final", "owner"],
      ["space", "trip", "Trip", "zorro"],
    ],
  );
  assert.equal((await f.refused({ id, kind: "page", ref: "x" }, "/goals/link"))[0], 400);
  assert.equal((await f.refused({ id: "nowhere", kind: "doc", ref: "x" }, "/goals/link"))[0], 404);

  await f.save({ id, kind: "task", ref: "a1b2c3" }, "/goals/unlink");
  await f.save({ id, kind: "task", ref: "a1b2c3" }, "/goals/unlink");
  [goal] = await f.list();
  assert.equal(goal!.links.length, 2);
  assert.equal(goal!.updates.filter(({ kind }) => kind === "unlinked").length, 1);
});

test("invalid goals are refused without a change", async (t) => {
  const f = await fixture(t);
  const { id } = await f.save({ title: "Read more" });
  for (const body of [
    [],
    {},
    { title: " " },
    { title: "x".repeat(241) },
    { title: "__proto__" },
    { title: "Fine", status: "finished" },
    { title: "Fine", note: 5 },
    { title: "Fine", why: "x".repeat(4001) },
    { id, title: "" },
  ])
    assert.equal((await f.refused(body))[0], 400, JSON.stringify(body).slice(0, 80));
  assert.equal((await f.refused({ id: "nowhere", note: "Hello" }))[0], 404);
  assert.equal((await f.refused({ title: "Read more", create: true }))[0], 409);
  const second = await f.save({ title: "Write more" });
  assert.equal((await f.refused({ id: second.id, title: "Read more", note: "Lost" }))[0], 409);
  assert.deepEqual(
    (await f.list()).map(({ title, notes }) => [title, notes.length]),
    [
      ["Read more", 0],
      ["Write more", 0],
    ],
  );
});

test("a tool call that runs again changes nothing, and tells when it was refused", async (t) => {
  const f = await fixture(t);
  const call = await f.newCall();
  const args = { title: "Bake bread", note: "Bought flour" };
  const first = await f.tool("goal_save", args, call);
  await f.tool("goal_save", { title: "Bake bread", id: (await f.list())[0]!.id, status: "done" });
  assert.equal(await f.tool("goal_save", args, call), first);
  const [goal] = await f.list();
  assert.equal(goal!.status, "done");
  assert.equal(goal!.notes.length, 1);
  assert.match(await f.tool("goal_save", { title: "Rolls", parent: "Cakes" }), /"isError":true/);
  assert.match(await f.tool("goal_link", { goal: "Cakes", kind: "doc", ref: "x" }), /"isError":true/);
  assert.equal((await f.list()).length, 1);
});

async function withSchedule(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "zorro-outcomes-"));
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  const config: Config = {
    owner: "Owner",
    timezone: "UTC",
    port: 7800,
    model: `${model.provider}/${model.id}`,
    thinking: "off",
    providers: {},
    plugins: {},
  };
  const open = () =>
    openZorro({ config, home, models, persona: "test", plugins: { goals: goalsPlugin, schedule } });
  let app = await open();
  t.after(async () => {
    await app.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const request = async (path: string, body?: unknown) =>
    app.fetch(
      new Request(
        `http://localhost${path}`,
        body === undefined ? {} : { method: "POST", body: JSON.stringify(body) },
      ),
    );
  return {
    faux,
    request,
    read: async (path: string) => (await request(path)).json(),
    async reopen() {
      await app.close();
      app = await open();
    },
  };
}

test("a goal starts no job, and survives a restart", { timeout: 30_000 }, async (t) => {
  const { read, request, faux, reopen } = await withSchedule(t);
  const response = await request("/goals", { title: "Swim every week", next: "Remind me on Monday" });
  assert.equal(response.status, 200);
  const before = await read("/goals");
  assert.deepEqual(((await read("/tasks/data")) as { tasks: unknown[] }).tasks, []);
  assert.equal(faux.state.callCount, 0);

  await reopen();
  assert.deepEqual(await read("/goals"), before);
});

type Page = { activeElement?: Element };

/** Just enough of an element for the script to build its part of the page. */
class Element {
  [property: string]: unknown;
  readonly page: Page;
  readonly tagName: string;
  nodes: (Element | string)[] = [];
  parent: Element | undefined;
  listeners: Record<string, () => void> = {};
  open = false;
  constructor(page: Page, tag: string) {
    this.page = page;
    this.tagName = tag.toUpperCase();
  }
  get children(): Element[] {
    return this.nodes.filter((node) => typeof node !== "string");
  }
  get textContent(): string {
    return this.nodes.map((node) => (typeof node === "string" ? node : node.textContent)).join(" ");
  }
  set textContent(text: string) {
    this.replaceChildren(...(text ? [text] : []));
  }
  append(...nodes: (Element | string)[]) {
    for (const node of nodes) {
      if (typeof node === "string") continue;
      node.remove();
      node.parent = this;
    }
    this.nodes.push(...nodes);
  }
  prepend(...nodes: (Element | string)[]) {
    const rest = this.nodes;
    this.nodes = [];
    this.append(...nodes);
    this.nodes.push(...rest);
  }
  replaceChildren(...nodes: (Element | string)[]) {
    this.nodes = [];
    this.append(...nodes);
  }
  remove() {
    if (this.parent) this.parent.nodes = this.parent.nodes.filter((node) => node !== this);
    this.parent = undefined;
  }
  setAttribute(name: string, value: string) {
    this[name] = value;
  }
  addEventListener(name: string, listener: () => void) {
    this.listeners[name] = listener;
  }
  focus() {
    let folded = false;
    for (let node = this.parent; node; node = node.parent)
      if (node.tagName === "DETAILS" && !node.open) folded = true;
    if (!folded) this.page.activeElement = this;
  }
  showModal() {
    this.open = true;
  }
  close() {
    if (!this.open) return;
    this.open = false;
    queueMicrotask(() => this.listeners.close?.());
  }
  /** Everything inside, in the order of the page. */
  all(tag?: string): Element[] {
    return this.children.flatMap((child) => [
      ...(!tag || child.tagName === tag.toUpperCase() ? [child] : []),
      ...child.all(tag),
    ]);
  }
  /** The element of this kind that is called `name`. */
  get(tag: string, name: string): Element {
    const found = this.all(tag).find((node) => (node["aria-label"] ?? node.textContent) === name);
    assert.ok(found, `There is no ${tag} called ${name}`);
    return found;
  }
  /** The input, text area or list with this label. */
  field(name: string): Element {
    const label = this.all("label").find(({ nodes }) => nodes[0] === name);
    assert.ok(label, `There is no field ${name}`);
    return label.children[0]!;
  }
}

/** The goals part of the desk at an address, answered by the real routes and by `others`. */
async function desk(
  f: Pick<Awaited<ReturnType<typeof fixture>>, "request">,
  { hash = "#goals", others = {}, draft = true }: DeskOptions = {},
) {
  const page: Page = {};
  const body = new Element(page, "body");
  const head = new Element(page, "head");
  const root = new Element(page, "#fragment");
  const location = { hash, assign: (path: string) => drafts.push(path) };
  const listeners = new Set<() => void>();
  const drafts: string[] = [];
  const stored = new Map<string, string>();
  const storage = {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
  };
  const window: {
    zorroGoals?: (root: Element, tools?: Element) => Promise<void>;
    zorroDraft?: (text: string) => void;
  } = {};
  if (draft) window.zorroDraft = (text) => drafts.push(text);
  const document = {
    body,
    head,
    get activeElement() {
      return page.activeElement;
    },
    createElement: (tag: string) => new Element(page, tag),
    getElementById: (id: string) => [...head.all(), ...body.all()].find((node) => node.id === id) ?? null,
  };
  runInNewContext(script, {
    window,
    document,
    location,
    history: {
      replaceState: (_state: unknown, _title: string, url: string) => {
        location.hash = url;
      },
    },
    localStorage: storage,
    sessionStorage: storage,
    addEventListener: (_name: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_name: string, listener: () => void) => listeners.delete(listener),
    URLSearchParams,
    fetch: (path: string, init: { body?: string }) =>
      Object.hasOwn(others, path)
        ? Promise.resolve(Response.json(others[path]))
        : f.request(path, init.body === undefined ? undefined : JSON.parse(init.body)),
  });
  const show = (tools?: Element) => window.zorroGoals!(root, tools);
  await show();
  await setTimeout(5);
  return {
    page,
    root,
    location,
    drafts,
    stored,
    show,
    dialogs: () => body.all("dialog"),
    dialog: () => {
      const [dialog] = body.all("dialog");
      assert.ok(dialog?.open, "no goal is open");
      return dialog;
    },
    press: async (button: Element) => {
      await (button.onclick as () => unknown)();
      await setTimeout(5);
    },
    check: async (box: Element) => {
      box.checked = !box.checked;
      await (box.onchange as () => unknown)();
    },
    /** Submits the form that has this button. */
    submit: async (part: Element, name: string) => {
      const form = part.get("button", name).parent!;
      await (form.onsubmit as (event: object) => unknown)({ preventDefault() {} });
    },
    go: async (to: string) => {
      location.hash = to;
      for (const listener of listeners) listener();
      await setTimeout(5);
    },
  };
}
type DeskOptions = { hash?: string; others?: Record<string, unknown>; draft?: boolean };

const titles = (part: Element) => part.all("article").map((card) => card.all("h2")[0]!.textContent);
/** What holds the form for a new goal. */
const newGoal = (root: Element) => root.all().find(({ id }) => id === "outcome-new")!;

test("the form adds a goal to the list, and a problem keeps what was typed", async (t) => {
  const f = await fixture(t);
  const d = await desk(f);
  assert.equal(d.root.all("h2")[0]!.textContent, "New goal");
  assert.match(d.root.textContent, /No goals yet/);
  d.root.field("Title").value = "Learn to sail";
  d.root.field("Why it matters").value = "Freedom";
  await d.submit(d.root, "Save");
  assert.deepEqual(titles(d.root), ["Learn to sail"]);
  assert.equal((await f.list())[0]!.why, "Freedom");
  assert.equal(d.root.field("Title").value, "");
  assert.equal(d.page.activeElement, d.root.get("button", "Learn to sail"));

  await d.press(d.root.get("button", "New goal"));
  d.root.field("Title").value = "Learn to sail";
  await d.submit(d.root, "Save");
  assert.match(d.root.textContent, /already is a goal with this title/);
  assert.equal(d.root.field("Title").value, "Learn to sail");
  assert.equal(newGoal(d.root).hidden, false);
});

test("the form shows by itself without goals, and then opens and closes with a button", async (t) => {
  const f = await fixture(t);
  const d = await desk(f);
  const named = (name: string) => d.root.all("button").filter(({ textContent }) => textContent === name);
  assert.equal(newGoal(d.root).hidden, false);
  assert.deepEqual([named("New goal").length, named("Cancel")[0]!.hidden], [0, true]);
  // Every field has a hint that a screen reader reads with it.
  for (const name of ["Title", "Why it matters", "Next step"]) {
    const id = d.root.field(name)["aria-describedby"];
    assert.ok(id && d.root.all("small").some((hint) => hint.id === id && hint.textContent), name);
  }
  assert.equal(d.root.field("Title").required, true);

  d.root.field("Title").value = "Learn to sail";
  await d.submit(d.root, "Save");
  const add = d.root.get("button", "New goal");
  assert.deepEqual([newGoal(d.root).hidden, add["aria-expanded"]], [true, "false"]);
  await d.press(add);
  assert.deepEqual([newGoal(d.root).hidden, add["aria-expanded"]], [false, "true"]);
  assert.equal(d.page.activeElement, d.root.field("Title"));

  // What was typed stays while the list changes, and is forgotten with Cancel.
  d.root.field("Title").value = "Half a title";
  await d.check(d.root.get("input", "Complete Learn to sail"));
  assert.equal(d.root.field("Title").value, "Half a title");
  await d.press(named("Cancel")[0]!);
  assert.deepEqual([newGoal(d.root).hidden, d.root.field("Title").value], [true, ""]);
  assert.equal(d.page.activeElement, add);
  assert.equal((await f.list()).length, 1);
});

test("the desk can say where the button for a new goal goes", async (t) => {
  const f = await fixture(t);
  await f.save({ title: "Run 5 km" });
  const d = await desk(f);
  d.root.replaceChildren();
  const tools = new Element(d.page, "div");
  await d.show(tools);
  assert.deepEqual(
    tools.all("button").map(({ textContent }) => textContent),
    ["New goal"],
  );
  assert.ok(!d.root.all("button").some(({ textContent }) => textContent === "New goal"));
});

test("a dot shows which goals Zorro tracks, and the menu mutes, archives and reopens", async (t) => {
  const f = await fixture(t);
  const { id } = await f.save({ title: "Run 5 km" });
  const d = await desk(f);
  const card = () => d.root.all("article")[0]!;
  const dot = () => card().children[0]!["aria-label"];
  const menu = () => card().children.find(({ className }) => className === "menu")!;
  const choose = (name: string) => d.press(menu().get("button", name));
  const status = async () => (await f.list())[0]!.status;

  assert.equal(dot(), "Tracked by Zorro");
  await choose("Mute");
  assert.deepEqual([(await f.list())[0]!.muted, dot()], [true, "Not tracked by Zorro"]);
  assert.match(card().textContent, /Muted/);
  assert.equal(d.page.activeElement, d.root.get("button", "Run 5 km"));
  await choose("Unmute");
  assert.deepEqual([(await f.list())[0]!.muted, dot()], [undefined, "Tracked by Zorro"]);

  await choose("Archive");
  assert.deepEqual([await status(), dot()], ["dropped", "Not tracked by Zorro"]);
  await choose("Reopen");
  assert.equal(await status(), "active");
  assert.deepEqual(d.dialogs(), [], "the menu does not open the goal");

  await choose("Work on this in chat");
  assert.match(d.drafts[0]!, new RegExp(`Run 5 km.*${id}`));
});

test("the checkbox completes a goal without opening it, and the title opens it", async (t) => {
  const f = await fixture(t);
  const { id } = await f.save({ title: "Run 5 km" });
  const d = await desk(f);
  await d.check(d.root.get("input", "Complete Run 5 km"));
  assert.equal((await f.list())[0]!.status, "done");
  assert.deepEqual(d.dialogs(), []);
  assert.equal(d.root.get("input", "Reopen Run 5 km").checked, true);

  await d.press(d.root.get("button", "Run 5 km"));
  assert.equal(d.dialog().all("h2")[0]!.textContent, "Run 5 km");
  assert.equal(d.location.hash, `#goals?goal=${id}`);
  assert.equal((await f.list())[0]!.status, "done");
  await d.press(d.dialog().get("button", "Close"));
  assert.deepEqual(d.dialogs(), []);
  assert.equal(d.location.hash, "#goals");
});

test("a checkbox goes back when completing fails", async (t) => {
  const f = await fixture(t);
  await f.save({ title: "Run 5 km" });
  const request = async (path: string, body?: unknown) =>
    body ? new Response("{}", { status: 500 }) : f.request(path);
  const d = await desk({ ...f, request });
  const box = d.root.get("input", "Complete Run 5 km");
  await d.check(box);
  assert.equal(box.checked, false);
  assert.equal(box.disabled, false);
  assert.match(d.root.textContent, /Request failed/);
});

test("goals are sorted as chosen, and completed ones are grouped by month", async (t) => {
  const f = await fixture(t);
  const goal = (title: string, at: number, completedAt?: number): Goal => ({
    title,
    status: completedAt === undefined ? "active" : "done",
    notes: [],
    createdAt: at,
    updatedAt: 10 - at,
    ...(completedAt === undefined ? {} : { completedAt }),
  });
  await f.seed({
    b: goal("Bread", 1),
    a: goal("Apples", 3),
    c: goal("Cheese", 2),
    d: goal("Older", 1, new Date(2026, 10, 3).getTime()),
    e: goal("Newer", 1, new Date(2026, 11, 5).getTime()),
    f: goal("Newest", 1, new Date(2026, 11, 20).getTime()),
    g: { title: "Undated", status: "done", notes: [] },
    h: { title: "Given up", status: "dropped", notes: [] },
  });
  const d = await desk(f);
  const active = () => titles(d.root).slice(0, 3);
  assert.deepEqual(active(), ["Bread", "Cheese", "Apples"]);
  const sort = d.root.field("Sort by");
  for (const [value, expected] of [
    ["created", ["Apples", "Cheese", "Bread"]],
    ["title", ["Apples", "Bread", "Cheese"]],
  ] as const) {
    sort.value = value;
    (sort.onchange as () => void)();
    assert.deepEqual(active(), expected);
  }
  assert.equal(d.stored.get("zorro:goals:sort"), "title");

  const month = (at: Date) => at.toLocaleDateString(undefined, { month: "long", year: "numeric" });
  assert.deepEqual(
    d.root
      .all("details")
      .filter(({ className }) => className !== "menu")
      .map((part) => [part.all("summary")[0]!.textContent, titles(part)]),
    [
      [`${month(new Date(2026, 11, 1))} · 2`, ["Newest", "Newer"]],
      [`${month(new Date(2026, 10, 1))} · 1`, ["Older"]],
      ["Earlier · 1", ["Undated"]],
      ["Archived · 1", ["Given up"]],
    ],
  );
});

test("goals can be sorted by how much of them is done, without the archived parts", async (t) => {
  const f = await fixture(t);
  for (const [title, statuses] of [
    ["Half", ["done", "active"]],
    ["Nothing yet", ["active"]],
    ["Nearly", ["done", "done", "active"]],
    ["All but the archived one", ["done", "dropped"]],
  ] as const) {
    const { id: parent } = await f.save({ title });
    for (const [index, status] of statuses.entries())
      await f.save({ title: `${title} ${index}`, parent, status, create: true });
  }
  const d = await desk(f);
  const sort = d.root.field("Sort by");
  sort.value = "progress";
  (sort.onchange as () => void)();
  assert.deepEqual(titles(d.root), ["All but the archived one", "Nearly", "Half", "Nothing yet"]);
  assert.equal(d.stored.get("zorro:goals:sort"), "progress");
});

test("a deep link opens the goal with its links and activity, and leaving closes it", async (t) => {
  const f = await fixture(t);
  const { id } = await f.save({ title: "Plan a trip", summary: "Undecided." });
  await f.save({ id, summary: "Going by train.", note: "Asked for days off" });
  await f.save({ id, kind: "doc", ref: "0123456789ab", title: "Old name" }, "/goals/link");
  await f.save({ id, kind: "space", ref: "a b", title: "Trip" }, "/goals/link");
  await f.save({ id, kind: "task", ref: "a1", title: "Check fares" }, "/goals/link");
  const d = await desk(f, {
    hash: `#goals?goal=${id}`,
    others: { "/library": { items: [{ id: "0123456789ab", title: "Packing list" }] } },
  });
  const dialog = d.dialog();
  assert.equal(d.page.activeElement?.textContent, "Plan a trip");
  assert.deepEqual(
    dialog.all("a").map(({ href }) => href),
    ["/files#0123456789ab", "/spaces?id=a%20b", "/tasks"],
  );
  assert.match(dialog.textContent, /Going by train\..*Undecided\./);
  const activity = dialog
    .all("ol")[0]!
    .all("p")
    .map(({ textContent }) => textContent);
  assert.deepEqual(activity.slice(0, 4), [
    "Linked “Check fares”",
    "Linked “Trip”",
    "Linked “Old name”",
    "Asked for days off",
  ]);
  assert.match(dialog.all("ol")[0]!.textContent, /You/);
  assert.equal(dialog.all("time").length > 0, true);

  await d.go("#feed");
  assert.deepEqual(d.dialogs(), []);
  assert.equal(d.location.hash, "#feed");

  const gone = await desk(f, { hash: "#goals?goal=nowhere" });
  assert.deepEqual(gone.dialogs(), []);
  assert.match(gone.root.textContent, /does not exist any more/);
});

test("in an open goal, saving one thing keeps what is typed elsewhere", async (t) => {
  const f = await fixture(t);
  const { id } = await f.save({ title: "Move house" });
  const d = await desk(f, {
    hash: `#goals?goal=${id}`,
    others: { "/tasks/data": { tasks: [{ id: "a1", title: "Call the bank" }] } },
  });
  d.dialog().field("Where this goal stands").value = "Half a sentence";
  d.dialog().field("What happened?").value = "Saw a flat";
  await d.submit(d.dialog(), "Add note");
  assert.equal(d.dialog().field("What happened?").value, "");
  assert.equal(d.dialog().field("Where this goal stands").value, "Half a sentence");
  assert.equal((await f.list())[0]!.updates.at(-1)!.text, "Saw a flat");

  d.dialog().field("New subgoal").value = "Sell the flat";
  await d.submit(d.dialog(), "Add subgoal");
  assert.equal((await f.list())[1]!.parent, id);
  await d.check(d.dialog().get("input", "Complete Sell the flat"));
  assert.match(d.root.textContent, /1 of 1 subgoals done/);

  const picker = d.dialog().field("Link a task, document or space");
  picker.value = "task:a1";
  await d.press(d.dialog().get("button", "Add link"));
  assert.deepEqual(
    (await f.list())[0]!.links.map(({ kind, ref, title }) => [kind, ref, title]),
    [["task", "a1", "Call the bank"]],
  );
  await d.press(d.dialog().get("button", "Remove link to Call the bank"));
  assert.deepEqual((await f.list())[0]!.links, []);

  await d.submit(d.dialog(), "Save summary");
  assert.equal((await f.list())[0]!.summary?.text, "Half a sentence");
  d.dialog().field("Title").value = "Move to the coast";
  await d.submit(d.dialog(), "Save details");
  assert.deepEqual(titles(d.root), ["Move to the coast"]);
  await d.press(d.dialog().get("button", "Archive"));
  assert.equal((await f.list())[0]!.status, "dropped");
});

test("the goal dialog can enable, run and pause real execution and shows the recorded outcome", {
  timeout: 30_000,
}, async (t) => {
  const f = await withSchedule(t);
  const made = await f.request("/goals", {
    title: "Read more history",
    next: "Find a book about the canal.",
  });
  const { goal } = (await made.json()) as { goal: GoalView };
  const d = await desk(f, { hash: `#goals?goal=${goal.id}` });
  assert.equal(d.dialog().field("What should Zorro do?").value, "Find a book about the canal.");
  assert.equal(d.dialog().field("Schedule").value, "0 9 * * 1");
  assert.match(d.dialog().textContent, /Times use UTC/);
  assert.deepEqual(((await f.read("/tasks/data")) as { tasks: unknown[] }).tasks, []);

  const form = d.dialog();
  form.field("What should Zorro do?").value = "Save one library title and its call number.";
  const cadence = form.field("Schedule");
  cadence.value = "custom";
  (cadence.onchange as () => void)();
  form.field("Cron expression").value = "30 10 * * 1";
  await d.submit(form, "Enable goal execution");
  assert.match(d.dialog().textContent, /Scheduled.*Next run/);
  assert.equal(d.page.activeElement?.textContent, "Goal execution");
  const { tasks } = (await f.read("/tasks/data")) as { tasks: { task: string; cron: string }[] };
  assert.deepEqual(
    tasks.map(({ task, cron }) => [task, cron]),
    [["Save one library title and its call number.", "30 10 * * 1"]],
  );

  f.faux.setResponses([fauxAssistantMessage("Saved a title and call number.")]);
  await d.press(d.dialog().get("button", "Run now"));
  for (let attempt = 0; attempt < 200; attempt++) {
    const { runs } = (await f.read(`/goals/execution?id=${goal.id}`)) as { runs: { outcome: string }[] };
    if (runs[0]?.outcome === "done") break;
    await setTimeout(5);
  }
  await d.press(d.dialog().get("button", "Refresh runs"));
  assert.match(d.dialog().textContent, /Finished.*Saved a title and call number/);
  assert.equal(((await f.read("/goals")) as { goals: GoalView[] }).goals[0]?.status, "active");
  await d.press(d.dialog().get("button", "Pause execution"));
  assert.match(d.dialog().textContent, /Paused./);
  assert.ok(d.dialog().get("button", "Resume execution"));
});

test("setting up in the chat writes a draft and saves nothing", async (t) => {
  const f = await fixture(t);
  const d = await desk(f);
  d.root.field("Title").value = "Learn to sail";
  await d.press(d.root.get("button", "Set up in chat"));
  assert.match(d.drafts[0]!, /set up this goal: Learn to sail\..*Don’t schedule anything/);
  assert.deepEqual(await f.list(), []);

  const alone = await desk(f, { draft: false });
  await alone.press(alone.root.get("button", "Set up in chat"));
  assert.match(alone.stored.get("zorro:draft")!, /set up a new goal/);
  assert.deepEqual(alone.drafts, ["/"]);
});

test("the tab says when the goals cannot be loaded, and drawing it again leaves one dialog", async (t) => {
  const f = await fixture(t);
  const { id } = await f.save({ title: "Read more" });
  await assert.rejects(
    desk({ ...f, request: async () => new Response("Not found", { status: 404 }) }),
    /This plugin is disabled/,
  );
  const d = await desk(f);
  await d.press(d.root.get("button", "Read more"));
  await d.go(`#goals?goal=${id}`);
  d.root.replaceChildren();
  await d.show();
  await setTimeout(5);
  assert.equal(d.dialogs().length, 1);
  assert.equal(d.location.hash, `#goals?goal=${id}`);
});

test("the goals only ask for addresses that a plugin serves", () => {
  const folder = join(ROOT, "plugins");
  const sources = readdirSync(folder, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts"))
    .map((file) => readFileSync(join(folder, file), "utf8"))
    .join("\n");
  const served = new Set(Array.from(sources.matchAll(/"(?:GET|POST) (\/[^"]*)"/g), ([, path]) => path!));
  // The spaces plugin is made elsewhere. Without it there are no spaces to choose.
  served.add("/spaces/list");
  const calls = script.matchAll(/(?:call\(|path: |path = |undefined, )"(\/[^"]+)"/g);
  const asked = Array.from(calls, ([, path]) => new URL(path!, "http://localhost").pathname);
  assert.ok(asked.length >= 6);
  assert.deepEqual(
    asked.filter((path) => !served.has(path)),
    [],
  );
});
