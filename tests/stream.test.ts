/** Feed and Ideas: the server side with a scripted model, and the desk script on a small stand-in for the browser. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { contentText, createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { type Evidence, type Item, itemId, parseCandidates } from "../plugins/intelligence/evidence.ts";
import intelligence from "../plugins/intelligence/index.ts";
import {
  entryView,
  type FeedEntry,
  type IdeaEntry,
  isDismissed,
  Stream,
} from "../plugins/intelligence/stream.ts";
import { ownWords } from "../plugins/memory/screen.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";

// --- Server ---

type Page<T> = { items: T[]; brief: { text: string } | null; nextReviewAt: number | null };
type Input = {
  brief?: string;
  opinions?: { kind: string; title: string; category?: string; owner: string }[];
  evidence: { ref: string; text: string }[];
};

function fixture(t: TestContext) {
  let now = Date.parse("2027-01-02T02:59Z");
  t.mock.method(Date, "now", () => now);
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
  const home = mkdtempSync(join(tmpdir(), "zorro-stream-"));
  let app: Awaited<ReturnType<typeof openZorro>>;
  t.after(async () => {
    await app?.close();
    rmSync(home, { recursive: true, force: true });
  });
  const get = async <T>(path: string) => {
    const response = await app.fetch(new Request(`http://localhost${path}`));
    assert.equal(response.status, 200);
    return (await response.json()) as T;
  };
  return {
    faux,
    async open() {
      app = await openZorro({ config, home, models, persona: "test", plugins: { intelligence } });
      return app;
    },
    async settle() {
      for (let i = 0; app.zorro.harness.wake().active && i < 150; i++) await setTimeout(10);
      assert.equal(app.zorro.harness.wake().active, false);
    },
    tick(minutes: number) {
      now += minutes * 60_000;
      app.zorro.harness.resume();
    },
    async owner(text: string) {
      const { main, ctx, message } = app.zorro;
      const entry = message(text, "owner").entry!;
      const model = [{ role: "user" as const, content: text, timestamp: now }];
      await main.submit({ type: "write", entry: { ...entry, model } }, ctx);
    },
    feed: () => get<Page<FeedEntry>>("/intelligence/stream?tab=feed"),
    ideas: () => get<Page<IdeaEntry>>("/intelligence/stream?tab=ideas"),
    library: async () => (await get<{ items: Item[] }>("/intelligence")).items,
    async post(path: string, body: unknown, status = 200) {
      const response = await app.fetch(
        new Request(`http://localhost${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
      assert.equal(response.status, status);
      return response.json();
    },
    marks: async () => (await app.zorro.harness.snapshot(Stream, app.zorro.ctx))?.marks,
  };
}

const idea = {
  kind: "idea",
  title: "Prepare the ticket review",
  text: "Idea: have the open tickets sorted before each review.",
  category: "productivity",
  includes: ["A sorted list", "A short recap"],
  how: "Zorro would draft the list when you ask for it.",
};

test("a review fills Feed and Ideas, and saving a brief changes none of it", {
  timeout: 10_000,
}, async (t) => {
  const f = fixture(t);
  await f.open();
  await f.settle();
  const quote = "sorting open tickets";
  await f.owner(`The weekly review worked when we started by ${quote}.`);
  f.faux.setResponses([
    (context) => {
      const { brief, opinions, evidence } = JSON.parse(
        contentText(context.messages.at(-1)!.content),
      ) as Input;
      assert.equal(brief, undefined);
      assert.equal(opinions, undefined);
      const sources = [{ ref: evidence[0]!.ref, quote }];
      const feed = { kind: "feed", title: "Weekly review", text: "The ticket sorting worked.", sources };
      return fauxAssistantMessage(JSON.stringify([feed, { ...idea, sources }]));
    },
    fauxAssistantMessage("[0,1]"),
  ]);
  f.tick(1);
  await f.settle();

  const [entry] = (await f.feed()).items;
  const [offer] = (await f.ideas()).items;
  assert.ok(entry && offer);
  assert.equal(entry.kind, "feed");
  assert.equal(entry.hearted, false);
  assert.equal(entry.at, Date.now());
  assert.equal(entry.sources[0]?.label, "You, in chat");
  assert.equal(entry.sources[0]?.quote, quote);
  assert.match(entry.sources[0]?.href ?? "", /^\/#thread\/main\/message\/\d+$/);
  const { category, includes, how } = offer;
  assert.deepEqual(
    { category, includes, how },
    { category: idea.category, includes: idea.includes, how: idea.how },
  );

  await f.post("/intelligence/heart", { id: entry.id, hearted: true });
  assert.equal((await f.feed()).items[0]?.hearted, true);
  await f.post("/intelligence/dismiss", { id: offer.id, dismissed: true });
  assert.deepEqual((await f.ideas()).items, []);
  assert.deepEqual(
    (await f.library()).map(({ id }) => id),
    [entry.id],
  );
  await f.post("/intelligence/dismiss", { id: offer.id, dismissed: false });
  assert.equal((await f.ideas()).items.length, 1);
  await f.post("/intelligence/dismiss", { id: offer.id, dismissed: true });

  const before = await f.feed();
  await f.post("/intelligence/brief", { text: "  Two sentences per project.  " });
  await f.settle();
  const after = await f.feed();
  assert.equal(after.brief?.text, "Two sentences per project.");
  assert.deepEqual(after.items, before.items);
  assert.equal(after.nextReviewAt, before.nextReviewAt);
  assert.equal(f.faux.state.callCount, 2);
});

test("a later review sees the brief and opinions, and cannot bring a dismissed idea back", {
  timeout: 10_000,
}, async (t) => {
  const f = fixture(t);
  const app = await f.open();
  await f.settle();
  const quote = "sorting open tickets";
  const propose = (text: string) =>
    f.faux.setResponses([
      (context) => {
        const { evidence } = JSON.parse(contentText(context.messages.at(-1)!.content)) as Input;
        const sources = [{ ref: evidence[0]!.ref, quote }];
        return fauxAssistantMessage(
          JSON.stringify([
            { kind: "feed", title: "Weekly review", text, sources },
            { ...idea, sources },
          ]),
        );
      },
      fauxAssistantMessage("[0,1]"),
    ]);
  await f.owner(`The weekly review worked when we started by ${quote}.`);
  propose("The ticket sorting worked.");
  f.tick(1);
  await f.settle();
  const [entry] = (await f.feed()).items;
  const [offer] = (await f.ideas()).items;
  assert.ok(entry && offer);
  await f.post("/intelligence/heart", { id: entry.id, hearted: true });
  await f.post("/intelligence/dismiss", { id: offer.id, dismissed: true });
  await f.post("/intelligence/brief", { text: "Two sentences per project." });

  await app.close();
  await f.open();
  await f.settle();
  assert.equal((await f.feed()).items[0]?.hearted, true);
  assert.equal((await f.feed()).brief?.text, "Two sentences per project.");

  await f.owner(`Today ${quote} worked again.`);
  let seen: Input | undefined;
  f.faux.setResponses([
    (context) => {
      seen = JSON.parse(contentText(context.messages.at(-1)!.content)) as Input;
      const sources = [{ ref: seen.evidence[0]!.ref, quote }];
      return fauxAssistantMessage(JSON.stringify([{ ...idea, text: "Idea: the same again.", sources }]));
    },
  ]);
  f.tick(24 * 60);
  await f.settle();
  assert.equal(seen?.brief, "Two sentences per project.");
  assert.deepEqual(
    seen?.opinions?.toSorted((a, b) => a.kind.localeCompare(b.kind)),
    [
      { kind: "feed", title: "Weekly review", owner: "liked" },
      { kind: "idea", title: idea.title, category: "productivity", owner: "dismissed" },
    ],
  );
  // The only proposal was the dismissed idea, so there was nothing to verify.
  assert.equal(f.faux.getPendingResponseCount(), 0);
  assert.equal(f.faux.state.callCount, 3);
  assert.deepEqual((await f.ideas()).items, []);

  // Both entries rest on the same message, so removing one removes both, with what the owner thought of them.
  await f.post("/intelligence/remove", { id: entry.id });
  assert.deepEqual(await f.marks(), {});
  assert.equal((await f.feed()).brief?.text, "Two sentences per project.");
  await f.post("/intelligence/brief", { text: "" });
  assert.equal((await f.feed()).brief, null);
});

test("requests that make no sense are refused", { timeout: 5000 }, async (t) => {
  const f = fixture(t);
  const app = await f.open();
  const id = "a".repeat(24);
  await f.post("/intelligence/heart", { id, hearted: true }, 404);
  await f.post("/intelligence/heart", { id, hearted: "yes" }, 400);
  await f.post("/intelligence/dismiss", { id: "__proto__", dismissed: true }, 400);
  await f.post("/intelligence/brief", { text: 1 }, 400);
  await f.post("/intelligence/brief", { text: "x".repeat(2001) }, 400);
  await f.post("/intelligence/brief", { text: "My password is TopSecret123!" }, 400);
  assert.equal((await f.feed()).brief, null);
  const unknown = await app.fetch(new Request("http://localhost/intelligence/stream?tab=constructor"));
  assert.equal(unknown.status, 400);
});

test("idea details are cleaned, screened and optional", () => {
  const evidence: Evidence[] = [{ kind: "chat", id: "7", speaker: "owner", text: "Sort my tickets" }];
  const sources = [{ ref: "chat:7", quote: "Sort my tickets" }];
  const plain = { kind: "idea", title: "Sorting", text: "Sort first.", sources };
  const parse = (extra: object) => parseCandidates([{ ...plain, ...extra }], ["idea"], evidence);
  assert.deepEqual(parse({})[0]?.idea, { category: "other", includes: [], how: "" });
  assert.deepEqual(
    parse({ category: "toString", includes: [" One ", 2, "", "x".repeat(161)], how: " Ask. " })[0]?.idea,
    { category: "other", includes: ["One"], how: "Ask." },
  );
  assert.deepEqual(parse({ how: "Your password is TopSecret123!" }), []);
});

test("entries link only to known places, and dismissals depend on the kind", () => {
  const source = { kind: "web", id: "1", speaker: "public", quote: "Classes" } as const;
  const base = { title: "Learn", text: "Text", at: 5, source };
  const briefing: Item = {
    ...base,
    kind: "briefing",
    id: itemId({ kind: "briefing", title: "Learn" }),
    sources: [
      { ...source, url: "https://courses.example.org/spanish" },
      { ...source, url: "javascript:alert(1)" },
      { kind: "goal", id: "2", speaker: "goal", quote: "Learn" },
    ],
  };
  assert.deepEqual(
    entryView(briefing, {})?.sources.map(({ label, href }) => [label, href]),
    [
      ["courses.example.org", "https://courses.example.org/spanish"],
      ["Public page", undefined],
      ["Your goal", "/desk#goals"],
    ],
  );
  const older: Item = { ...base, kind: "idea", id: "b".repeat(24), sources: [source] };
  const view = entryView(older, {});
  assert.ok(view?.kind === "idea");
  assert.equal(view.category, "other");
  assert.equal(entryView({ ...older, kind: "reflection" }, {}), undefined);

  const marks = { [briefing.id]: { dismissedAt: 5 }, [older.id]: { dismissedAt: 5 } };
  assert.equal(isDismissed(briefing, marks), true);
  assert.equal(isDismissed({ ...briefing, at: 6 }, marks), false);
  assert.equal(isDismissed({ ...older, at: 6 }, marks), true);
});

// --- Browser ---

const script = readFileSync(join(import.meta.dirname, "../app/public/stream.js"), "utf8");

/** Just enough of an element for the script to build its page. */
class Element {
  [property: string]: unknown;
  /** What was given the focus last, in any page. */
  static focused: Element | undefined;
  readonly tag: string;
  children: Element[] = [];
  parent: Element | undefined;
  text = "";
  id = "";
  href = "";
  hidden = false;
  isConnected = true;
  open = false;
  onclose: (() => void) | undefined;
  constructor(tag: string) {
    this.tag = tag;
  }
  get textContent(): string {
    return this.text + this.children.map((child) => child.textContent).join("\n");
  }
  set textContent(text: string) {
    this.replaceChildren();
    this.text = text;
  }
  append(child: Element) {
    child.remove();
    child.parent = this;
    this.children.push(child);
  }
  before(sibling: Element) {
    const { parent } = this;
    assert.ok(parent);
    sibling.remove();
    sibling.parent = parent;
    parent.children.splice(parent.children.indexOf(this), 0, sibling);
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this);
    this.parent = undefined;
  }
  replaceChildren() {
    for (const child of this.children) child.parent = undefined;
    this.children = [];
    this.text = "";
  }
  setAttribute(name: string, value: string) {
    this[name] = value;
  }
  focus() {
    Element.focused = this;
  }
  showModal() {
    this.open = true;
  }
  close() {
    this.open = false;
    this.onclose?.();
  }
  /** Visible descendants with this tag. */
  all(tag: string): Element[] {
    return this.children
      .filter((child) => !child.hidden)
      .flatMap((child) => [...(child.tag === tag ? [child] : []), ...child.all(tag)]);
  }
}

type Sent = { path: string; body: unknown };

async function show(
  tab: string,
  page: Partial<Page<unknown>> | undefined,
  {
    chat = true,
    answers = {},
    local,
  }: {
    chat?: boolean;
    answers?: Record<string, unknown>;
    /** What the browser keeps. Without it storage is blocked. */
    local?: Record<string, string>;
  } = {},
) {
  const root = new Element("section");
  const head = new Element("head");
  const sent: Sent[] = [];
  const drafts: string[] = [];
  const visited: string[] = [];
  const stored: Record<string, string> = {};
  const timers: (() => Promise<void>)[] = [];
  /** An answer can be a function, which gets the body and may throw as a lost connection does. */
  const answered = (path: string, body?: unknown) => {
    const answer = answers[path];
    return typeof answer === "function" ? (answer as (body: unknown) => unknown)(body) : answer;
  };
  const window: Record<string, unknown> = chat ? { zorroDraft: (text: string) => drafts.push(text) } : {};
  runInNewContext(script, {
    window,
    URL,
    document: {
      head,
      body: new Element("body"),
      activeElement: undefined,
      createElement: (tag: string) => new Element(tag),
      getElementById: (id: string) => head.children.find((child) => child.id === id) ?? null,
      querySelector: () => null,
    },
    location: { assign: (to: string) => visited.push(to) },
    sessionStorage: {
      setItem: (key: string, value: string) => {
        stored[key] = value;
      },
    },
    localStorage: local && {
      getItem: (key: string) => local[key] ?? null,
      setItem: (key: string, value: string) => {
        local[key] = value;
      },
    },
    confirm: () => true,
    setTimeout: (run: () => Promise<void>) => timers.push(run),
    fetch: async (path: string, init: { method?: string; body?: string }) => {
      if (init.method !== "POST" && path in answers) return Response.json(answered(path));
      if (init.method !== "POST")
        return page && path === `/intelligence/stream?tab=${tab}`
          ? Response.json({ items: [], brief: null, nextReviewAt: null, ...page })
          : new Response("Not found", { status: 404 });
      const body: unknown = JSON.parse(init.body!);
      sent.push({ path, body });
      return Response.json(answered(path, body) ?? body);
    },
  });
  const stream = window.zorroStream as (root: Element, tab: string, tools?: Element) => Promise<void>;
  const render = (tools?: Element) => stream(root, tab, tools);
  await render();
  /** The button with this name, which is its label or else its text. */
  const find = (name: string, within = root) => {
    const button = within
      .all("button")
      .find((candidate) => (candidate["aria-label"] ?? candidate.textContent) === name);
    assert.ok(button, `There is no button ${name}`);
    return button;
  };
  return {
    root,
    head,
    sent,
    drafts,
    visited,
    stored,
    timers,
    render,
    find,
    /** The titles of updates, or the categories above the ideas. */
    headings: () => root.all("h2").map((heading) => heading.textContent),
    ideas: () => root.all("h3").map((heading) => heading.textContent),
    press: (label: string, within = root) => (find(label, within).onclick as () => Promise<void>)(),
  };
}
const submit = (form: Element) =>
  (form.onsubmit as (event: object) => Promise<void>)({ preventDefault() {} });

const entry = (id: string, extra: object = {}) => ({
  id,
  kind: "feed",
  title: `Entry ${id}`,
  text: `Text ${id}`,
  at: Date.now(),
  hearted: false,
  sources: [],
  previous: [],
  ...extra,
});

test("the feed shows dates in words and links its sources safely", async () => {
  const minute = 60_000;
  const now = Date.now();
  const sources = [
    { label: "courses.example.org", href: "https://courses.example.org/", quote: "Classes", at: now },
    { label: "You, in chat", href: "/#thread/main/message/4", quote: "Learn" },
    { label: "Script", href: "javascript:alert(1)", quote: "a" },
    { label: "Elsewhere", href: "//example.org/", quote: "b" },
  ];
  const { root, headings, head, render } = await show("feed", {
    items: [
      entry("1", { sources }),
      entry("2", { kind: "briefing", at: now - 24 * 60 * minute, previous: [{ text: "Before", at: 1 }] }),
      entry("3", { at: now - 400 * 24 * 60 * minute }),
    ],
  });
  assert.deepEqual(headings(), ["Entry 1", "Entry 2", "Entry 3"]);
  const [first, second, third] = root.all("article");
  assert.match(first!.textContent, /Update · \n?just now/);
  assert.match(second!.textContent, /Goal briefing · \n?yesterday/);
  assert.match(second!.textContent, /Earlier versions[\s\S]*Before/);
  assert.doesNotMatch(third!.textContent, /ago/);
  assert.deepEqual(
    root.all("a").map(({ href }) => href),
    ["https://courses.example.org/", "/#thread/main/message/4"],
  );
  assert.match(root.textContent, /Script[\s\S]*Elsewhere/);
  await render();
  assert.equal(head.children.length, 1);
});

test("hearts, dismissals with undo, and removal act on one entry", async () => {
  const { root, headings, press, find, sent } = await show(
    "feed",
    { items: [entry("1"), entry("2")] },
    { answers: { "/intelligence/remove": { removed: ["1", "2"] } } },
  );
  const heart = () => [find("Like").textContent, find("Like")["aria-pressed"]];
  await press("Like");
  assert.deepEqual(heart(), ["♥", "true"]);
  await press("Like");
  assert.deepEqual(heart(), ["♡", "false"]);
  await press("Dismiss");
  assert.deepEqual(headings(), ["Entry 2"]);
  await press("Undo");
  assert.deepEqual(headings(), ["Entry 1", "Entry 2"]);
  await press("Remove");
  assert.deepEqual(headings(), ["Nothing here yet"]);
  assert.match(root.textContent, /New entries appear after/);
  assert.deepEqual(sent, [
    { path: "/intelligence/heart", body: { id: "1", hearted: true } },
    { path: "/intelligence/heart", body: { id: "1", hearted: false } },
    { path: "/intelligence/dismiss", body: { id: "1", dismissed: true } },
    { path: "/intelligence/dismiss", body: { id: "1", dismissed: false } },
    { path: "/intelligence/remove", body: { id: "1" } },
  ]);
});

test("addresses in an update are links that show where they lead, and only secure ones", async () => {
  const text = [
    "See https://example.org/a_(b) (or https://example.org/c).",
    "Not http://example.org/, javascript:alert(1) or https://bank.example@example.org/login.",
  ].join("\n");
  const { root } = await show("feed", { items: [entry("1", { text })] });
  const links = root.all("a");
  assert.deepEqual(
    links.map(({ href, target, rel, textContent }) => [href, target, rel, textContent]),
    [
      ["https://example.org/a_(b)", "_blank", "noreferrer", "example.org/a_(b)"],
      ["https://example.org/c", "_blank", "noreferrer", "example.org/c"],
    ],
  );
  assert.equal(
    links[0]!.parent!.children.map((child) => child.textContent).join(""),
    text.replaceAll(/https:\/\/(?=example)/g, ""),
    "nothing else changes",
  );
});

test("an update looks like where it comes from, and a briefing offers to act on it", async () => {
  const from = (href: string) => ({ sources: [{ label: "Source", href, quote: "a" }] });
  const { root, press, drafts, sent } = await show("feed", {
    items: [
      entry("1", from("https://example.org/")),
      entry("2", from("/#thread/main/message/4")),
      entry("3"),
      entry("4", { kind: "briefing", ...from("https://example.org/") }),
    ],
  });
  const articles = root.all("article");
  assert.deepEqual(
    articles.map((article) => article.all("span")[0]!.className),
    ["zs-look zs-web", "zs-look zs-chat", "zs-look zs-update", "zs-look zs-briefing"],
  );
  await press("Let's do it", articles[3]);
  assert.match(drafts[0]!, /^Let's act on "Entry 4":\n\nText 4\n\n.*ask before you change or send anything/);
  await press("Discuss in chat", articles[3]);
  assert.match(drafts[1]!, /^Let's talk about "Entry 4":/);
  assert.deepEqual(sent, []);
});

test("the buttons for the whole feed go where the desk wants them", async () => {
  const { root, render } = await show("feed", { items: [] });
  const names = (part: Element) => part.all("button").map((button) => button["aria-label"]);
  assert.deepEqual(names(root), ["Search updates", "Feed settings"]);
  root.replaceChildren();
  const tools = new Element("div");
  await render(tools);
  assert.deepEqual([names(tools), names(root)], [["Search updates", "Feed settings"], []]);
});

test("the brief can be edited, also while the feed is empty", async () => {
  const saved = { brief: { text: "Short." } };
  const { root, headings, press, sent } = await show(
    "feed",
    { brief: { text: "Old." } },
    { answers: { "/intelligence/brief": saved } },
  );
  assert.deepEqual(headings(), ["Nothing here yet"]);
  const dialogs = () => root.all("dialog");
  await press("Feed settings");
  assert.equal(dialogs()[0]!.open, true);
  assert.match(root.textContent, /Entries you already have do not change/);
  root.all("textarea")[0]!.value = "Forget this";
  await press("Cancel");
  assert.deepEqual([dialogs(), sent], [[], []]);

  await press("Feed settings");
  const input = root.all("textarea")[0]!;
  assert.equal(input.value, "Old.");
  input.value = "Short.";
  await submit(dialogs()[0]!.all("form")[0]!);
  assert.deepEqual(sent, [{ path: "/intelligence/brief", body: { text: "Short." } }]);
  assert.deepEqual(dialogs(), []);
  assert.match(root.textContent, /saved for future reviews/);
  await press("Feed settings");
  assert.equal(root.all("textarea")[0]!.value, "Short.");
});

test("a brief that is refused stays in the dialog with the reason", async () => {
  const refuse = () => {
    throw Error("Leave passwords out.");
  };
  const { root, press } = await show("feed", {}, { answers: { "/intelligence/brief": refuse } });
  await press("Feed settings");
  const dialog = root.all("dialog")[0]!;
  dialog.all("textarea")[0]!.value = "My password";
  await submit(dialog.all("form")[0]!);
  assert.equal(root.all("dialog")[0], dialog);
  assert.match(dialog.textContent, /Leave passwords out\./);
  assert.equal(dialog.all("textarea")[0]!.value, "My password");
});

const offer = (id: string, category: string) =>
  entry(id, { kind: "idea", category, includes: ["A list"], how: "Zorro would draft it." });

test("an idea opens without starting anything, and only fills the chat box when asked", async () => {
  const page = { items: [offer("1", "home"), offer("2", "learning")] };
  const { root, press, sent, drafts, visited } = await show("ideas", page);
  assert.equal(root.all("textarea").length, 0);
  await press("View idea: Entry 1");
  const dialog = root.all("dialog")[0]!;
  assert.equal(dialog.open, true);
  assert.match(
    dialog.textContent,
    /Home[\s\S]*What's included\nA list[\s\S]*How it works\nZorro would draft it\./,
  );
  assert.deepEqual([sent, drafts], [[], []]);
  await press("Close", dialog);
  assert.equal(root.all("dialog").length, 0);

  await press("View idea: Entry 1");
  await press("Use this idea", root.all("dialog")[0]);
  assert.equal(drafts.length, 1);
  assert.match(drafts[0]!, /Entry 1[\s\S]*- A list/);
  assert.deepEqual([sent, visited], [[], []]);
});

test("ideas are grouped by category, can be narrowed to one, and look like it", async () => {
  const { root, headings, ideas, press, find } = await show(
    "ideas",
    { items: [offer("1", "home"), offer("2", "learning"), offer("3", "home"), offer("4", "constructor")] },
    { answers: { "/intelligence/remove": { removed: ["2"] } } },
  );
  const all = [
    ["Learning", "Home", "Other"],
    ["Entry 2", "Entry 1", "Entry 3", "Entry 4"],
  ];
  assert.deepEqual([headings(), ideas()], all);
  assert.deepEqual(
    root.all("article").map((article) => article.all("span")[0]!.className),
    ["zs-look zs-learning", "zs-look zs-home", "zs-look zs-home", "zs-look zs-other"],
  );
  await press("Home");
  assert.deepEqual([headings(), ideas()], [["Home"], ["Entry 1", "Entry 3"]]);
  assert.equal(find("Home")["aria-pressed"], "true");
  await press("All");
  assert.deepEqual([headings(), ideas()], all);

  // With its last idea the category goes too, and everything else is back.
  await press("Learning");
  await press("Remove");
  assert.deepEqual(
    [headings(), ideas()],
    [
      ["Home", "Other"],
      ["Entry 1", "Entry 3", "Entry 4"],
    ],
  );
});

const prepared = {
  request: "idea:1:1",
  state: "prepared",
  startedAt: 1,
  completed: false,
  text: "Start this",
};
const START = "/intelligence/idea/start";
const COMPLETE = "/intelligence/idea/complete";
const RUN = "/intelligence/idea/run?id=1";

test("an idea is sent to the chat only by its own button, is followed, and is retired by the owner", async () => {
  let state = "queued";
  const { root, press, find, ideas, sent, drafts, timers } = await show(
    "ideas",
    { items: [offer("1", "home")] },
    {
      answers: {
        [START]: { run: prepared },
        [RUN]: () => ({ run: { ...prepared, state, text: undefined, message: "9" } }),
      },
    },
  );
  await press("View idea: Entry 1");
  assert.deepEqual([sent, timers.length], [[], 0]);
  await press("Start in chat", root.all("dialog")[0]);
  assert.equal(root.all("dialog").length, 0);
  assert.deepEqual(sent.splice(0), [
    { path: START, body: { id: "1" } },
    { path: "/send", body: { id: "idea:1:1", text: "Start this" } },
  ]);
  assert.deepEqual(drafts, []);
  assert.match(root.textContent, /waits in the chat/);
  assert.equal(root.all("a").find(({ text }) => text === "Open chat")?.href, "/#thread/main/message/9");

  state = "working";
  await timers.shift()!();
  assert.match(root.textContent, /working on it/);
  assert.throws(() => find("It worked, retire this idea"));
  await press("Stop");
  assert.deepEqual(sent.splice(0), [{ path: "/stop", body: { thread: "main" } }]);

  state = "answered";
  await timers.shift()!();
  assert.match(root.textContent, /does not prove that anything was carried out/);
  assert.equal(timers.length, 0);
  await press("It worked, retire this idea");
  assert.deepEqual(ideas(), []);
  await press("Undo");
  assert.deepEqual(ideas(), ["Entry 1"]);
  assert.deepEqual(sent, [
    { path: COMPLETE, body: { id: "1", completed: true } },
    { path: COMPLETE, body: { id: "1", completed: false } },
  ]);
});

test("a send whose answer was lost counts when the chat has the message, and can be repeated when not", async () => {
  let state = "prepared";
  const { root, press, sent } = await show(
    "ideas",
    { items: [offer("1", "home")] },
    {
      answers: {
        [START]: { run: prepared },
        [RUN]: () => ({ run: { ...prepared, state } }),
        "/send": () => {
          throw Error("The connection was lost.");
        },
      },
    },
  );
  await press("View idea: Entry 1");
  await press("Start in chat", root.all("dialog")[0]);
  assert.match(root.textContent, /The connection was lost\.[\s\S]*Not sent to the chat yet/);
  state = "queued";
  await press("Send to chat");
  assert.doesNotMatch(root.textContent, /The connection was lost|Not sent/);
  assert.match(root.textContent, /waits in the chat/);
  const requests = sent.filter(({ path }) => path === "/send").map(({ body }) => body);
  assert.deepEqual(requests, [
    { id: "idea:1:1", text: "Start this" },
    { id: "idea:1:1", text: "Start this" },
  ]);
});

test("a failed idea can be tried again until it expires", async () => {
  const run = { ...prepared, state: "failed", text: undefined };
  const { root, find } = await show("ideas", {
    items: [offer("1", "home")].map((item) => ({ ...item, run, expiresAt: Date.now() + 60_000 })),
  });
  assert.match(root.textContent, /Offered until[\s\S]*could not finish/);
  find("Try again");
  const expired = await show("ideas", {
    items: [offer("1", "home")].map((item) => ({ ...item, run, expiresAt: Date.now() - 1 })),
  });
  assert.throws(() => expired.find("Try again"));
  await expired.press("View idea: Entry 1");
  assert.throws(() => expired.find("Start in chat"));
});

test("new updates are marked and reported as seen, with their reason and the age of their source", async () => {
  const at = Date.now() - 60_000;
  const sources = [{ label: "Chat", quote: "a", at }];
  const { root, sent } = await show("feed", {
    items: [
      entry("1", { at, unread: true, reason: "You asked for it.", sources }),
      entry("2", { at: at - 1, unread: true }),
      entry("3", { at: at - 2 }),
    ],
  });
  const [first, , third] = root.all("article");
  assert.match(first!.textContent, /New · Update[\s\S]*Why you see this: You asked for it\./);
  assert.match(first!.all("summary")[0]!.textContent, /Based on: Chat[\s\S]*1 minute ago/);
  assert.doesNotMatch(third!.textContent, /New ·|Why you see this/);
  assert.deepEqual(sent, [{ path: "/intelligence/seen", body: { tab: "feed", through: at } }]);
});

test("the feed can be searched and turned off", async () => {
  const { root, headings, press, find, sent } = await show(
    "feed",
    { items: [entry("1"), entry("2")] },
    {
      answers: {
        "/intelligence/stream?tab=feed&q=red%20roses": { items: [entry("7")] },
        "/intelligence/stream?tab=feed&q=nothing": { items: [] },
      },
    },
  );
  assert.equal(root.all("form").length, 0, "the search is folded away");
  await press("Search updates");
  const form = root.all("form")[0]!;
  const input = root.all("input")[0]!;
  assert.equal(Element.focused, input);
  assert.equal(find("Search updates")["aria-expanded"], "true");
  const search = async (words: string) => {
    input.value = words;
    await submit(form);
    return headings();
  };
  assert.deepEqual(await search(" red roses "), ["Entry 7"]);
  assert.deepEqual(await search("nothing"), ["Nothing found"]);
  assert.deepEqual(await search(""), ["Entry 1", "Entry 2"]);

  // Closing it brings the whole feed back, by its button and with Escape.
  const pressEscape = () =>
    (form.onkeydown as (event: object) => Promise<void>)({ key: "Escape", preventDefault() {} });
  for (const close of [() => press("Close search"), pressEscape]) {
    assert.deepEqual(await search("red roses"), ["Entry 7"]);
    await close();
    assert.deepEqual([root.all("form").length, headings()], [0, ["Entry 1", "Entry 2"]]);
    assert.equal(Element.focused, find("Search updates"));
    assert.equal(find("Search updates")["aria-expanded"], "false");
    await press("Search updates");
    assert.equal(input.value, "");
  }
  await press("Close search");

  const isOff = () => root.all("p").some(({ textContent }) => /feed is off/.test(textContent));
  const setAdding = async (on: boolean) => {
    await press("Feed settings");
    const dialog = root.all("dialog")[0]!;
    assert.equal(dialog.all("input")[0]!.checked, !on);
    dialog.all("input")[0]!.checked = on;
    await submit(dialog.all("form")[0]!);
  };
  assert.equal(isOff(), false);
  await setAdding(false);
  assert.equal(isOff(), true);
  assert.deepEqual(headings(), ["Entry 1", "Entry 2"]);
  await setAdding(true);
  assert.equal(isOff(), false);
  assert.deepEqual(sent, [
    { path: "/intelligence/feed", body: { enabled: false } },
    { path: "/intelligence/feed", body: { enabled: true } },
  ]);
});

test("without the chat box on the page, the draft waits for the chat to open", async () => {
  const { press, stored, visited, sent } = await show("feed", { items: [entry("1")] }, { chat: false });
  await press("Discuss in chat");
  assert.match(stored["zorro:draft"]!, /Entry 1/);
  assert.deepEqual(visited, ["/"]);
  assert.deepEqual(sent, []);
});

test("the chat gets an entry as a quotation with its pages, so it is not taken for the owner's words", async () => {
  const sources = [
    { label: "example.org", href: "https://example.org/a", quote: "a" },
    { label: "example.org", href: "https://example.org/a", quote: "b" },
    { label: "You, in chat", href: "/#thread/main/message/4", quote: "c" },
  ];
  const text = "First line\n\nSecond line";
  const feed = await show("feed", { items: [entry("1", { text, sources })] });
  await feed.press("Discuss in chat");
  assert.equal(
    feed.drafts[0],
    `Let's talk about "Entry 1":\n\n> First line\n>\n> Second line\n>\n> Source: https://example.org/a\n\n`,
  );
  const own = ownWords(`${feed.drafts[0]}I agree.`);
  assert.match(own, /I agree\./);
  assert.doesNotMatch(own, /First|Second|example/);

  const ideas = await show("ideas", { items: [offer("1", "home")] });
  await ideas.press("Discuss in chat");
  await ideas.press("View idea: Entry 1");
  await ideas.press("Use this idea", ideas.root.all("dialog")[0]);
  assert.match(ideas.drafts[0]!, /^Let's talk about "Entry 1":\n\n> Text 1\n\n$/);
  assert.match(ideas.drafts[1]!, /^I'd like to try this idea: Entry 1\n\n> Text 1\n>\n> - A list\n\nTell me/);
  assert.doesNotMatch(ownWords(ideas.drafts[1]!), /Text 1|A list/);
  assert.deepEqual([feed.sent, ideas.sent], [[], []]);
});

test("opening an entry in the chat is no opinion, but lets the owner say that the talk was worth it", async () => {
  const NAME = "Worth discussing";
  const local: Record<string, string> = {};
  const page = { items: [entry("1"), entry("2"), entry("3", { kind: "briefing" })] };
  const first = await show("feed", page, { local });
  const offered = ({ root }: typeof first) =>
    root.all("article").map((article) => article.all("button").some(({ text }) => text === NAME));
  assert.deepEqual(offered(first), [false, false, false]);
  const [article, , briefing] = first.root.all("article");
  await first.press("Discuss in chat", article);
  await first.press("Discuss in chat", briefing);
  assert.equal(first.drafts.length, 2);
  // Nothing reviews could learn from is stored. Reviews do not learn from opinions on briefings.
  assert.deepEqual(first.sent, []);
  assert.deepEqual(offered(first), [true, false, false]);

  // This browser still offers it later, and another one does not know.
  const later = await show("feed", page, { local });
  assert.deepEqual(offered(later), [true, false, false]);
  assert.deepEqual(offered(await show("feed", page, { local: {} })), [false, false, false]);
  assert.match(later.root.all("article")[0]!.textContent, /If you talked about it, was it worth it\?/);
  const pressed = () => later.find(NAME)["aria-pressed"];
  assert.equal(pressed(), "false");
  await later.press(NAME);
  assert.equal(pressed(), "true");
  await later.press(NAME);
  assert.equal(pressed(), "false");
  assert.deepEqual(later.sent, [
    { path: "/intelligence/discuss", body: { id: "1", discussed: true } },
    { path: "/intelligence/discuss", body: { id: "1", discussed: false } },
  ]);

  // What was said counts on every device, also where storage is blocked.
  const elsewhere = await show("ideas", { items: [{ ...offer("1", "home"), discussed: true }] });
  assert.equal(elsewhere.find(NAME)["aria-pressed"], "true");
});

test("this browser can list what is new or waiting first, for three days, and the rest newest first", async () => {
  const hour = 3_600_000;
  const now = Date.now();
  const items = [
    entry("1", { at: now - hour }),
    entry("2", { at: now - 24 * hour, kind: "briefing" }),
    entry("3", { at: now - 71 * hour, unread: true }),
    entry("4", { at: now - 73 * hour, unread: true }),
    entry("5", { at: now - 96 * hour, kind: "briefing" }),
  ];
  const plain = ["Entry 1", "Entry 2", "Entry 3", "Entry 4", "Entry 5"];
  const sorted = ["Entry 2", "Entry 3", "Entry 1", "Entry 4", "Entry 5"];
  const local: Record<string, string> = {};
  const choose = ({ root }: Awaited<ReturnType<typeof show>>, value: string) => {
    const select = root.all("select")[0]!;
    select.value = value;
    (select.onchange as () => void)();
  };

  const first = await show("feed", { items }, { local });
  assert.equal(first.root.all("select")[0]!.value, "newest");
  assert.deepEqual(first.headings(), plain);
  await first.press("Dismiss", first.root.all("article")[1]);
  choose(first, "attention");
  assert.deepEqual(first.headings(), ["Entry 3", "Entry 1", "Entry 4", "Entry 5"]);
  assert.match(first.root.all("article")[0]!.textContent, /Dismissed “Entry 2”/);
  await first.press("Undo");
  assert.deepEqual(first.headings(), sorted);

  assert.deepEqual((await show("feed", { items }, { local })).headings(), sorted);
  assert.deepEqual((await show("feed", { items }, { local: {} })).headings(), plain);
  const blocked = await show("feed", { items });
  choose(blocked, "attention");
  assert.deepEqual(blocked.headings(), sorted);
  choose(first, "newest");
  assert.deepEqual(first.headings(), plain);
  assert.deepEqual((await show("feed", { items }, { local })).headings(), plain);

  // Nothing new and nothing waiting: the order has nothing to go by and stays as it was.
  const seen = [entry("1", { at: now }), entry("2", { at: now - hour })];
  const quiet = await show("feed", { items: seen });
  choose(quiet, "attention");
  assert.deepEqual(quiet.headings(), ["Entry 1", "Entry 2"]);
  assert.equal((await show("feed", { items: [entry("1")] })).root.all("select").length, 0);
});

test("ideas wait for the owner once Zorro is done with them, and stay in their category", async () => {
  const run = (state: string) => ({ request: "r", state, startedAt: 1, completed: false });
  const { ideas, headings } = await show(
    "ideas",
    {
      items: [
        offer("1", "home"),
        { ...offer("2", "home"), run: run("working") },
        { ...offer("3", "home"), run: run("answered") },
        { ...offer("4", "learning"), run: run("failed") },
      ],
    },
    { local: { "zorro:stream:sort": "attention" } },
  );
  assert.deepEqual(headings(), ["Learning", "Home"]);
  assert.deepEqual(ideas(), ["Entry 4", "Entry 3", "Entry 1", "Entry 2"]);
});

test("a missing plugin and an unknown tab are reported to the desk", async () => {
  await assert.rejects(show("feed", undefined), /This plugin is disabled/);
  await assert.rejects(show("goals", {}), /Unknown tab/);
});
