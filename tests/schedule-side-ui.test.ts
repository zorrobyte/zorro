/**
 * A task made in a side chat names that chat wherever the owner sees it: in the list of tasks, its runs, the activity,
 * running work and the side panel. A deleted chat and the chat of a channel never get a link. The tasks and runs are
 * made up and stored directly, so this covers what is shown and not the delivery. The pages run on a small stand-in for
 * the browser and get their answers from a real server with a scripted model. Nothing leaves this computer.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import {
  createModels,
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import type { Conversation, ConversationId } from "@earendil-works/pi-durable";
import chat from "../plugins/chat/index.ts";
import schedule from "../plugins/schedule/index.ts";
import { History, type Job, type Run, Schedule } from "../plugins/schedule/state.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";

const HOUR = 3_600_000;
/** The name of every side chat. Nothing here needs it. */
const SECRET = "Surprise party for Ada";
const GONE = { chat: "unavailable" };
const options = { timeout: 30_000 };

type Bind = { conversationId?: ConversationId };
type Destination = { chat: string; href?: string };
type SeenRun = { id: string; destination?: Destination };
type Seen = { id: string; state: string; destination?: Destination; runs: SeenRun[] };
type Work = Destination & { id: string; title: string; detail: string };
type Item = Destination & { id: string; detail: string };

/** Paused, so that nothing here starts by itself. */
const job = (name: string, more: Partial<Job> & Bind = {}): Job & Bind => ({
  id: name,
  title: `Task ${name}`,
  task: `Do ${name}`,
  cron: "0 8 * * *",
  nextAt: Date.now() + HOUR,
  paused: true,
  ...more,
});
const pastRun = (name: string, more: Partial<Run> & Bind = {}): Run & Bind => ({
  id: `r-${name}`,
  jobId: name,
  title: `Run ${name}`,
  trigger: "schedule",
  dueAt: Date.now() - HOUR,
  startedAt: Date.now() - HOUR,
  endedAt: Date.now(),
  attempts: 1,
  outcome: "done",
  reply: `Reply ${name}`,
  ...more,
});

/** An answer that never comes, until it is stopped. */
const hanging: FauxResponseFactory = async (_context, request) => {
  const signal = request?.signal;
  if (signal && !signal.aborted)
    await new Promise<void>((resolve) => {
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
  return fauxAssistantMessage("", { stopReason: "aborted" });
};

async function start(t: TestContext) {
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
  const home = mkdtempSync(join(tmpdir(), "zorro-schedule-side-"));
  let app: Awaited<ReturnType<typeof openZorro>> | undefined;
  t.after(async () => {
    await app?.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  app = await openZorro({ config, home, models, persona: "test", plugins: { chat, schedule } });
  const { fetch, zorro } = app;
  const { ctx, harness, main, services } = zorro;

  const request = async (path: string, init?: RequestInit) =>
    fetch(new Request(`http://localhost${path}`, init));
  const get = async <T>(path: string) => {
    const response = await request(path);
    assert.equal(response.status, 200, path);
    return (await response.json()) as T;
  };
  const post = async <T>(path: string, body: object) => {
    const response = await request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    assert.equal(response.status, 200, `${path}: ${text}`);
    return JSON.parse(text) as T;
  };
  const until = async (what: string, check: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 500; i++) {
      if (await check()) return;
      await setTimeout(10);
    }
    assert.fail(`Timed out: ${what}`);
  };

  const threads = services.threads!;
  let lookups = 0;
  services.threads = async () => {
    lookups++;
    return threads();
  };
  return {
    faux,
    zorro,
    main,
    request,
    get,
    post,
    until,
    lookups: () => lookups,
    async side() {
      const { id } = await post<{ id: string }>("/threads", { title: SECRET });
      const conversation = await harness.conversation(Number(id) as ConversationId, ctx);
      assert.ok(conversation);
      return conversation;
    },
    /** A conversation the owner never sees, as reviews and specialists have. */
    hidden: () =>
      zorro.conversation("hidden", {
        model: { provider: model.provider, modelId: model.id },
        thinkingLevel: "off",
        instructions: "Work alone.",
      }),
    update: ({ id }: Conversation, change: object) => post("/threads/update", { id: String(id), ...change }),
    seed: (jobs: Job[], runs: Run[]) =>
      harness.commit(async (tx) => {
        const kept = await tx.doc(Schedule);
        for (const entry of jobs) kept.jobs[entry.id] = entry;
        (await tx.doc(History)).runs.push(...runs);
      }, ctx),
    /** Leaves a tool call about `word` in this conversation. */
    async leave(conversation: Conversation, word: string) {
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall("schedule_cancel", { id: word }), { stopReason: "toolUse" }),
        fauxAssistantMessage("There is no such task."),
      ]);
      const submission = await conversation.submit(zorro.message("Cancel it.", "owner"), ctx);
      assert.equal((await submission.wait(ctx)).status, "done");
      await conversation.waitForIdle(ctx);
    },
    overview: () => get<{ tasks: Seen[]; running: Work[] }>("/tasks/data"),
    activity: async () => (await get<{ items: Item[] }>("/tasks/activity?limit=500")).items,
  };
}
type App = Awaited<ReturnType<typeof start>>;

/** One task with one run for each kind of place. */
async function everywhere(app: App) {
  const chats = {
    live: await app.side(),
    archived: await app.side(),
    gone: await app.side(),
    channel: await app.zorro.services.channelChat!("telegram", JSON.stringify(["account-1", "owner-1"])),
    hidden: await app.hidden(),
  };
  await app.update(chats.archived, { archived: true });
  await app.update(chats.gone, { deleted: true });
  const bound = Object.entries(chats).map(([name, { id }]) => [name, { conversationId: id }] as const);
  await app.seed(
    [job("main"), ...bound.map(([name, bind]) => job(name, bind))],
    [pastRun("main"), ...bound.map(([name, bind]) => pastRun(name, bind))],
  );
  const href = (name: "live" | "archived") => `/#thread/${chats[name].id}`;
  return { chats, href };
}

/** Just enough of an element for these pages. Setting markup is an error: everything must arrive as text. */
class Element {
  [property: string]: unknown;
  readonly tag: string;
  nodes: (Element | string)[] = [];
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  classList = { toggle() {} };
  className = "";
  href = "";
  value = "";
  constructor(tag: string) {
    this.tag = tag;
  }
  set innerHTML(_: string) {
    throw new Error("The page must not set markup");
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
  get firstChild() {
    return this.nodes[0];
  }
  append(...nodes: (Element | string)[]) {
    this.nodes.push(...nodes);
  }
  replaceChildren(...nodes: (Element | string)[]) {
    this.nodes = nodes;
  }
  contains(other: unknown): boolean {
    return other === this || this.children.some((child) => child.contains(other));
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  addEventListener() {}
  focus() {}
  all(): Element[] {
    return this.children.flatMap((child) => [child, ...child.all()]);
  }
  querySelectorAll(selector: string) {
    const name = /^\[data-(\w+)\]$/.exec(selector)?.[1];
    return this.all().filter((element) => (name ? name in element.dataset : element.tag === selector));
  }
  querySelector(selector: string) {
    const found = this.querySelectorAll(selector)[0] ?? new Element(selector);
    if (!this.contains(found)) this.append(found);
    return found;
  }
  links() {
    return this.querySelectorAll("a").map(({ href, textContent }) => [textContent, href]);
  }
  buttons() {
    return this.querySelectorAll("button").map(({ textContent }) => textContent);
  }
  press(key: string) {
    const button = this.all().find(({ dataset }) => dataset.key === key);
    assert.ok(button, `There is no ${key}`);
    (button.onclick as () => void)();
  }
}

type Fetch = (path: string, init?: RequestInit) => Promise<Response>;

/** Runs a page's script. Every element it asks for by id is there. */
function run(script: string, fetch: Fetch) {
  const elements = new Map<string, Element>();
  const byId = (id: string) => {
    if (!elements.has(id)) elements.set(id, new Element("div"));
    return elements.get(id)!;
  };
  const body = new Element("body");
  const window: { zorroPanel?: (tab: string) => void } = {};
  runInNewContext(script, {
    window,
    document: {
      body,
      head: new Element("head"),
      createElement: (tag: string) => new Element(tag),
      getElementById: byId,
      querySelectorAll: () => [],
      addEventListener() {},
    },
    location: { search: "", hash: "" },
    crypto: { randomUUID },
    sessionStorage: { getItem: () => null, setItem() {} },
    URLSearchParams,
    setInterval() {},
    fetch,
  });
  return { body, byId, window };
}

/** The page of the tasks. What it would change is noted in `posts` and not done. */
async function tasksPage(app: App) {
  const html = await (await app.request("/tasks")).text();
  const posts: [string, unknown][] = [];
  const { byId } = run(/<script>([\s\S]*?)<\/script>/.exec(html)![1]!, async (path, init) => {
    if (init?.method !== "POST") return app.request(path, init);
    posts.push([path, JSON.parse(String(init.body))]);
    return Response.json({});
  });
  await app.until("the lists are drawn", () =>
    ["tasks", "running", "activity"].every((id) => byId(id).children.length > 0),
  );
  const line = (list: string, text: string) => {
    const found = byId(list).children.find(({ textContent }) => textContent.includes(text));
    assert.ok(found, `${text} in ${byId(list).textContent}`);
    return found;
  };
  return { byId, line, posts };
}

test("tasks, runs and activity link only to a side chat the owner can use", options, async (t) => {
  const app = await start(t);
  const { chats, href } = await everywhere(app);
  // A run keeps the place it had, whatever its task is bound to.
  await app.seed([], [pastRun("live", { id: "r-before", title: "Run before" })]);
  const expected: Record<string, Destination | undefined> = {
    main: undefined,
    live: { chat: "thread", href: href("live") },
    archived: { chat: "thread", href: href("archived") },
    gone: GONE,
    channel: GONE,
    hidden: GONE,
  };

  const before = app.lookups();
  const { tasks } = await app.overview();
  assert.equal(app.lookups() - before, 1, "one lookup for the whole page");
  assert.equal(tasks.length, 6);
  for (const { id, destination, runs } of tasks) {
    assert.deepEqual(destination, expected[id], id);
    assert.deepEqual(runs.find((entry) => entry.id === `r-${id}`)?.destination, expected[id], `run of ${id}`);
    assert.ok(runs.every((entry) => !("conversationId" in entry)));
  }
  const main = tasks.find(({ id }) => id === "main")!;
  assert.ok(!("destination" in main) && !("destination" in main.runs[0]!));
  const old = tasks.find(({ id }) => id === "live")!.runs.find(({ id }) => id === "r-before")!;
  assert.ok(!("destination" in old));

  const items = await app.activity();
  for (const [name, destination] of Object.entries(expected)) {
    const { chat, href: link } = items.find(({ id }) => id === `run:r-${name}`)!;
    assert.deepEqual([chat, link], [destination?.chat ?? "main", destination?.href], `activity of ${name}`);
  }
  assert.ok(!JSON.stringify([tasks, items]).includes(SECRET));

  // From one look at the page to the next.
  await app.update(chats.live, { deleted: true });
  const later = (await app.overview()).tasks.find(({ id }) => id === "live")!;
  assert.deepEqual(later.destination, GONE);
  assert.deepEqual(later.runs.find(({ id }) => id === "r-live")?.destination, GONE);
});

test("the page leads to the side chat, and offers no run without it", options, async (t) => {
  const app = await start(t);
  const { href } = await everywhere(app);
  const { byId, line, posts } = await tasksPage(app);

  const main = line("tasks", "Task main");
  assert.deepEqual(main.links(), []);
  assert.doesNotMatch(main.textContent, /side chat/i);
  assert.deepEqual(line("activity", "Run main").links(), [["Open chat", "/"]]);
  for (const name of ["live", "archived"] as const) {
    const link = ["Open side chat", href(name)];
    const card = line("tasks", `Task ${name}`);
    assert.match(card.textContent, /Answers in a side chat\./);
    assert.deepEqual(card.links(), [link, link], "the task and its run");
    assert.ok(card.buttons().includes("Run now") && card.buttons().includes("Resume"));
    assert.deepEqual(line("activity", `Run ${name}`).links(), [link]);
  }
  for (const name of ["gone", "channel", "hidden"]) {
    const card = line("tasks", `Task ${name}`);
    assert.match(card.textContent, /is no longer available\. It does not move to another chat\./);
    assert.doesNotMatch(card.textContent, /Next run/);
    assert.deepEqual(card.links(), []);
    assert.deepEqual(card.buttons(), ["Edit", "App permissions", "Delete"]);
    const entry = line("activity", `Run ${name}`);
    assert.deepEqual(entry.links(), []);
    assert.match(entry.textContent, /Side chat no longer available/);
    assert.doesNotMatch(entry.textContent, /Private background work/);
  }

  const note = byId("note");
  for (const [name, where] of [
    ["live", "its side chat"],
    ["main", "the chat"],
  ] as const) {
    byId("tasks").press(`${name}:run`);
    const said = `Started “Task ${name}”. The answer appears in ${where}.`;
    await app.until(said, () => note.textContent === said);
  }
  assert.deepEqual(posts, [
    ["/tasks/run", { id: "live" }],
    ["/tasks/run", { id: "main" }],
  ]);
});

test("the panel shows what the chat of a run recorded, and nothing from another", options, async (t) => {
  const app = await start(t);
  const { chats, href } = await everywhere(app);
  await app.leave(app.main, "word-in-main");
  await app.leave(chats.live, "word-in-live");
  // Both were recorded while each of these runs went on.
  await app.seed(
    [],
    [
      pastRun("main", { id: "now-main" }),
      pastRun("live", { id: "now-live", conversationId: chats.live.id }),
      // Its task is gone, so only the activity still tells about it.
      pastRun("finished", { id: "now-finished", conversationId: chats.live.id }),
      pastRun("gone", { id: "now-gone", conversationId: chats.gone.id }),
    ],
  );
  const script = readFileSync(join(import.meta.dirname, "../app/public/agent.js"), "utf8");
  const { body, window } = run(script, app.request);
  window.zorroPanel!("activity");
  await app.until("the activity is drawn", () =>
    body.all().some(({ dataset }) => dataset.key === "run:now-live"),
  );

  const look = (id: string) => {
    body.press(`run:${id}`);
    const shown = { text: body.textContent, links: body.links() };
    body.press("run:back");
    return shown;
  };
  const inMain = look("now-main");
  assert.match(inMain.text, /Cancelled a task/);
  assert.deepEqual(inMain.links, []);
  assert.doesNotMatch(inMain.text, /side chat/i);
  const inLive = look("now-live");
  assert.match(inLive.text, /In a side chat\. Includes what the chat recorded while this ran\./);
  assert.deepEqual(inLive.links, [["Open side chat", href("live")]]);
  assert.deepEqual(look("now-finished").links, [["Open side chat", href("live")]]);
  const inGone = look("now-gone");
  assert.match(inGone.text, /Its side chat is no longer available\./);
  assert.doesNotMatch(inGone.text, /Cancelled a task/);
  assert.deepEqual(inGone.links, []);

  // The step of the one chat is in its own run only.
  const recorded = (await app.activity()).filter(({ id }) => id.startsWith("entry:"));
  const step = (word: string) => `step:${recorded.find(({ detail }) => detail === word)!.id}`;
  const steps = (id: string) => {
    body.press(`run:${id}`);
    const keys = body.all().map(({ dataset }) => dataset.key ?? "");
    body.press("run:back");
    return keys.filter((key) => key.startsWith("step:entry:"));
  };
  assert.deepEqual(steps("now-main"), [step("word-in-main")]);
  assert.deepEqual(steps("now-live"), [step("word-in-live")]);

  window.zorroPanel!("schedule");
  const card = (name: string) =>
    body
      .querySelectorAll("li")
      .find((li) => li.className === "agent-card" && li.textContent.includes(`Task ${name}`));
  await app.until("the schedule is drawn", () => card("live") !== undefined);
  assert.deepEqual(card("main")!.links(), []);
  for (const name of ["live", "archived"] as const)
    assert.deepEqual(card(name)!.links(), [["Open side chat", href(name)]]);
  for (const name of ["gone", "channel", "hidden"]) {
    assert.deepEqual(card(name)!.links(), []);
    assert.match(card(name)!.textContent, /Its side chat is no longer available\./);
  }
  assert.ok(!body.textContent.includes(SECRET));
});

test("a run in a side chat is listed under its task, and can be stopped", options, async (t) => {
  const app = await start(t);
  const { faux, zorro } = app;
  const { ctx } = zorro;
  const live = await app.side();
  const href = `/#thread/${live.id}`;
  faux.setResponses([hanging]);
  const submission = await live.submit(zorro.message("Write the briefing.", "schedule"), ctx);
  const bind = { conversationId: live.id };
  const sent = { id: submission.id, at: Date.now(), run: "r-live" };
  await app.seed([job("live", { ...bind, sent })], [pastRun("live", { ...bind, outcome: "running" })]);
  await app.until("it runs", async () => (await app.overview()).running.length === 1);

  const { tasks, running } = await app.overview();
  assert.deepEqual([tasks[0]!.state, tasks[0]!.destination], ["running", { chat: "thread", href }]);
  const work = running[0]!;
  assert.deepEqual([work.title, work.detail, work.chat, work.href], ["Task live", "Task", "thread", href]);
  assert.ok(work.id.startsWith(`run:${live.id}:`));

  const { byId, line, posts } = await tasksPage(app);
  const row = line("running", "Task live");
  assert.deepEqual(row.links(), [["Open side chat", href]]);
  assert.deepEqual(row.buttons(), ["Stop"]);
  assert.ok(line("tasks", "Task live").buttons().includes("Stop"));
  assert.ok(!line("tasks", "Task live").buttons().includes("Run now"));
  byId("running").press(work.id);
  await app.until("the page asked to stop it", () => posts.length === 1);
  assert.deepEqual(posts, [["/tasks/work/cancel", { id: work.id }]]);

  await app.post("/tasks/work/cancel", { id: work.id });
  await live.waitForIdle(ctx);
  assert.equal((await submission.wait(ctx)).reason, "aborted");
});
