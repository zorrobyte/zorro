/**
 * Work in a side chat is shown as such, with a link to that chat. Private work and deleted chats stay unnamed. The
 * pages run on a small stand-in for the browser, and get their answers from a real server with a scripted model.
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
import { createActionsPlugin } from "../plugins/actions/index.ts";
import chat from "../plugins/chat/index.ts";
import schedule from "../plugins/schedule/index.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";

type Place = { chat: string; href?: string };
type Item = Place & { id: string; what: string; detail: string; outcome: string; actionId?: string };
type Work = Place & { id: string; title: string; detail: string };
type Action = { id: string; status: string };

const PRIVATE = "Private background work";
/** The name of every side chat. The lists never need it. */
const SECRET = "Surprise party for Ada";
const options = { timeout: 30_000 };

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
  const actions = createActionsPlugin({
    available: () => true,
    execute: async () => ({ status: "succeeded", result: "Saved the draft." }),
  });
  const home = mkdtempSync(join(tmpdir(), "zorro-side-"));
  let app: Awaited<ReturnType<typeof openZorro>> | undefined;
  t.after(async () => {
    await app?.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  app = await openZorro({ config, home, models, persona: "test", plugins: { chat, schedule, actions } });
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

  // Counts how often the owner's chats are looked up, and can leave one out.
  const threads = services.threads!;
  let lookups = 0;
  let left: ConversationId | undefined;
  services.threads = async () => {
    lookups++;
    return (await threads()).filter(({ id }) => id !== left);
  };

  const side = async () => {
    const { id } = await post<{ id: string }>("/threads", { title: SECRET });
    const conversation = await harness.conversation(Number(id) as ConversationId, ctx);
    assert.ok(conversation);
    return conversation;
  };
  return {
    faux,
    zorro,
    request,
    get,
    post,
    until,
    side,
    /** A conversation the owner never sees, as reviews and specialists have. */
    hidden: () =>
      zorro.conversation("hidden", {
        model: { provider: model.provider, modelId: model.id },
        thinkingLevel: "off",
        instructions: "Work alone.",
      }),
    update: ({ id }: Conversation, change: object) => post("/threads/update", { id: String(id), ...change }),
    lookups: () => lookups,
    leaveOut: ({ id }: Conversation) => {
      left = id;
    },
    /** Has the model propose an email draft in this conversation. */
    async propose(conversation: Conversation, subject: string) {
      const args = { to: "ada@example.com", subject, body: "Hello", why: "The owner asked" };
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall("email_draft", args), { stopReason: "toolUse" }),
        fauxAssistantMessage("It waits for you."),
      ]);
      const submission = await conversation.submit(zorro.message("Draft it.", "owner"), ctx);
      assert.equal((await submission.wait(ctx)).status, "done");
      await conversation.waitForIdle(ctx);
    },
    activity: async () => (await get<{ items: Item[] }>("/tasks/activity?limit=500")).items,
    running: async () => (await get<{ running: Work[] }>("/tasks/data")).running,
    main,
  };
}
type App = Awaited<ReturnType<typeof start>>;

/** Just enough of an element for these pages. Setting markup is an error: everything must arrive as text. */
class Element {
  [property: string]: unknown;
  readonly tag: string;
  nodes: (Element | string)[] = [];
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  classList = { toggle() {} };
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
}

/** Runs a page's script. Every element it asks for by id is there. */
function run(script: string, more: Record<string, unknown>) {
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
    ...more,
  });
  return { body, byId, window };
}

const scriptOf = (html: string) => /<script>([\s\S]*?)<\/script>/.exec(html)![1]!;
const publicFile = (name: string) => readFileSync(join(import.meta.dirname, "../app/public", name), "utf8");

async function tasksPage(app: App) {
  const page = run(scriptOf(await (await app.request("/tasks")).text()), { fetch: app.request });
  await app.until("the lists are drawn", () =>
    ["running", "activity"].every((id) => page.byId(id).children.length > 0),
  );
  const activity = page.byId("activity");
  return {
    running: page.byId("running").children,
    /** The line of the activity list with this text. */
    line(text: string) {
      const line = activity.children.find(({ textContent }) => textContent.includes(text));
      assert.ok(line, `${text} in ${activity.textContent}`);
      return line;
    },
  };
}

async function panel(app: App) {
  const { body, window } = run(publicFile("agent.js"), { fetch: app.request });
  const press = (key: string) => {
    const button = body.all().find(({ dataset }) => dataset.key === key);
    assert.ok(button, `There is no ${key}`);
    (button.onclick as () => void)();
  };
  window.zorroPanel!("activity");
  await app.until("the panel is drawn", () =>
    body.all().some(({ dataset }) => dataset.key?.startsWith("entry:")),
  );
  return { body, press };
}

/** Opens an address in the chat page and returns the stream it asks for. */
function follow(href: string) {
  const url = new URL(href, "http://localhost");
  assert.equal(url.pathname, "/");
  const opened: string[] = [];
  const EventSource = class {
    constructor(path: string) {
      opened.push(path);
    }
  };
  run(scriptOf(publicFile("page.html")), { EventSource, location: { hash: url.hash } });
  assert.equal(opened.length, 1);
  return opened[0];
}

test("a proposal leads to the chat it was made in, before and after it is decided", options, async (t) => {
  const app = await start(t);
  const { main, zorro, propose, update } = app;
  const [live, archived, gone] = [await app.side(), await app.side(), await app.side()];
  const hidden = await app.hidden();
  for (const [name, conversation] of Object.entries({ main, live, archived, gone, hidden }))
    await propose(conversation, `For ${name}`);
  await update(archived, { archived: true });
  await update(gone, { deleted: true });
  // A fork gives what it inherited once more.
  const newest = (await main.entries({}, 1, undefined, zorro.ctx)).items[0]!;
  await main.fork(newest.id, { ownership: { kind: "ownerless" } }, zorro.ctx);

  const before = app.lookups();
  const items = await app.activity();
  assert.equal(app.lookups() - before, 1, "one lookup for the whole list");
  const seen = (list: Item[]) =>
    Object.fromEntries(list.map((item) => [item.detail, [item.chat, item.href]] as const));
  const places = {
    "For main": ["main", undefined],
    "For live": ["thread", `/#thread/${live.id}`],
    "For archived": ["thread", `/#thread/${archived.id}`],
    "For gone": ["background", undefined],
    "For hidden": ["background", undefined],
  };
  assert.deepEqual(seen(items), places);
  assert.equal(items.length, 5);
  assert.equal(new Set(items.map(({ id }) => id)).size, 5, "no id is there twice");
  assert.ok(items.every(({ outcome, actionId }) => outcome === "proposed" && actionId));
  assert.ok(!JSON.stringify(items).includes(SECRET));
  const inLive = items.find(({ detail }) => detail === "For live")!;

  const waiting = await tasksPage(app);
  assert.match(waiting.line("For live").textContent, /Awaiting review/);

  await app.post("/actions/decide", { id: inLive.actionId, decision: "approve" });
  await app.until("the action ran", async () => {
    const { actions } = await app.get<{ actions: Action[] }>("/actions");
    return actions.find(({ id }) => id === inLive.actionId)?.status === "succeeded";
  });
  const after = await app.activity();
  assert.deepEqual(seen(after), places);
  assert.deepEqual(
    after.map(({ id }) => id),
    items.map(({ id }) => id),
  );

  const { line } = await tasksPage(app);
  const review = ["Open in Actions", "/desk#actions"];
  assert.match(line("For live").textContent, /Done/);
  assert.deepEqual(line("For main").links(), [["Open chat", "/"], review]);
  for (const [name, { id }] of Object.entries({ live, archived })) {
    const shown = line(`For ${name}`);
    assert.deepEqual(shown.links(), [["Open side chat", `/#thread/${id}`], review]);
    assert.ok(!shown.textContent.includes(PRIVATE));
  }
  for (const name of ["gone", "hidden"]) {
    const shown = line(`For ${name}`);
    assert.deepEqual(shown.links(), [review]);
    assert.ok(shown.textContent.includes(PRIVATE));
  }

  const { body, press } = await panel(app);
  for (const item of items) {
    press(item.id);
    const [kind, href] = places[item.detail as keyof typeof places];
    assert.deepEqual(body.links(), href ? [["Open side chat", href]] : [], item.detail);
    assert.equal(body.textContent.includes("In a side chat."), kind === "thread", item.detail);
    assert.equal(body.textContent.includes(PRIVATE), kind === "background", item.detail);
    press("step:end");
    assert.deepEqual(body.links(), [review], item.detail);
    press("run:back");
  }
  assert.ok(!body.textContent.includes(SECRET));

  for (const { id } of [live, archived])
    assert.equal(follow(`/#thread/${id}`), `/events?thread=${id}`, "the link opens that very chat");
});

test("running work names side chats, and a scheduled job stays with the main chat", options, async (t) => {
  const app = await start(t);
  const { faux, zorro, main } = app;
  const { ctx } = zorro;
  const [live, archived, gone] = [await app.side(), await app.side(), await app.side()];
  const hidden = await app.hidden();
  const others = [live, archived, gone, hidden];
  faux.setResponses(Array.from({ length: 5 }, () => hanging));
  for (const conversation of others) await conversation.submit(zorro.message("Go on.", "owner"), ctx);
  await app.update(archived, { archived: true });
  // As when the owner deleted it and its work has not ended yet.
  app.leaveOut(gone);
  const job = { title: "Briefing", task: "Write the briefing", cron: "0 8 * * *" };
  await app.post("/tasks/create", { ...job, requestId: "request-1", runNow: true });
  await app.until("everything runs", async () => (await app.running()).length === 5);

  const before = app.lookups();
  const running = await app.running();
  assert.equal(app.lookups() - before, 1, "one lookup for the whole list");
  assert.equal(new Set(running.map(({ id }) => id)).size, 5, "no id is there twice");
  assert.ok(!JSON.stringify(running).includes(SECRET));
  const of = ({ id }: Conversation) => {
    const { title, detail, chat, href } = running.find((work) => work.id.startsWith(`run:${id}:`))!;
    return [title, detail, chat, href];
  };
  assert.deepEqual(of(main), ["Briefing", "Task", "main", undefined]);
  for (const conversation of [live, archived])
    assert.deepEqual(of(conversation), [
      "Answering in a side chat",
      "Side chat",
      "thread",
      `/#thread/${conversation.id}`,
    ]);
  for (const conversation of [gone, hidden])
    assert.deepEqual(of(conversation), [PRIVATE, "Background", "background", undefined]);

  const { running: rows } = await tasksPage(app);
  assert.equal(rows.length, 5);
  assert.deepEqual(
    rows.flatMap((row) => row.links()).sort(),
    [live, archived].map(({ id }) => ["Open side chat", `/#thread/${id}`]).sort(),
  );
  for (const row of rows)
    assert.equal(row.links().length, row.textContent.includes("Answering in a side chat") ? 1 : 0);

  for (const { id } of running) await app.post("/tasks/work/cancel", { id });
  for (const conversation of [main, ...others]) await conversation.waitForIdle(ctx);
  await app.until("nothing runs", async () => (await app.running()).length === 0);
  const ran = (await app.activity()).find(({ id }) => id.startsWith("run:"))!;
  assert.deepEqual([ran.detail, ran.chat, ran.href], ["Briefing", "main", undefined]);
});
