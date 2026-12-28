/** The /knowledge page and the memory part of the side panel, on a small stand-in for the browser and a fake API. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import type { Memory, Page } from "../plugins/memory/claims.ts";
import { createCleanup, type DerivedItem, PLAN_LIFETIME, type Trace } from "../plugins/memory/cleanup.ts";
import { PAGE } from "../plugins/memory/page.ts";
import type {
  Capture,
  CaptureChange,
  MemoryStatus,
  ShownFact,
  StandingPages,
} from "../plugins/memory/types.ts";

const panelScript = readFileSync(join(import.meta.dirname, "../app/public/agent.js"), "utf8");
const pageScript = /<script>([\s\S]*)<\/script>/.exec(PAGE)![1]!;

type Focus = { on?: Element };
type Handler = (event: object) => unknown;

/** Just enough of an element. Setting markup is an error: everything must arrive as text. */
class Element {
  [property: string]: unknown;
  readonly tag: string;
  readonly focused: Focus;
  parent: Element | undefined;
  nodes: (Element | string)[] = [];
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  classList = { toggle() {} };
  id = "";
  value = "";
  hidden = false;
  disabled = false;
  open = false;
  constructor(tag: string, focused: Focus) {
    this.tag = tag;
    this.focused = focused;
  }
  set innerHTML(_: string) {
    throw new Error("Pages must not set markup");
  }
  get textContent(): string {
    return this.nodes.map((node) => (typeof node === "string" ? node : node.textContent)).join(" ");
  }
  set textContent(text: string) {
    this.nodes = text ? [text] : [];
  }
  get childNodes() {
    return this.nodes;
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
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  addEventListener() {}
  focus() {
    this.focused.on = this;
  }
  showModal() {
    this.open = true;
  }
  close(result: string) {
    this.open = false;
    this.returnValue = result;
    (this.onclose as (() => void) | undefined)?.();
  }
  all(): Element[] {
    return this.nodes.flatMap((node) => (typeof node === "string" ? [] : [node, ...node.all()]));
  }
  /** What can be seen: nothing in a hidden element. */
  visible(): Element[] {
    return this.nodes.flatMap((node) =>
      typeof node === "string" || node.hidden ? [] : [node, ...node.visible()],
    );
  }
  querySelectorAll(selector: string): Element[] {
    const name = /^\[data-(key|scroll)\]$/.exec(selector)?.[1];
    assert.ok(name, `Unknown selector ${selector}`);
    return this.all().filter((element) => name in element.dataset);
  }
}

const settle = () => setTimeout(5);
const refuse = (error: string, status: number) => Response.json({ error }, { status });

type Serve = () => Response | Promise<Response>;

/** A memory plugin that keeps everything in this process. Its plans to forget are made by the real code. */
function memory() {
  let version = 0;
  const page = (file: Page["file"], text: string): Page => ({ file, text, digest: `v${++version}` });
  const state = {
    status: { ready: true, enabled: true, claims: 1, mode: "words" } as MemoryStatus,
    capture: {
      enabled: true,
      threads: [
        { id: "main", title: "Main chat", enabled: true },
        { id: "7", title: "<b>Trips</b>", enabled: false, reason: "Paused by you" },
      ],
    } as Capture,
    pages: [page("USER.md", "# Ada\n"), page("MEMORY.md", "- Likes tea\n")],
    facts: [{ id: "f1", text: "Likes tea" }] as ShownFact[],
    /** Made from the same message as every fact. Undefined when nobody can look. */
    entries: [] as DerivedItem[] | undefined,
    traces: [] as Trace[],
    /** Forgetting fails after this many facts. */
    failsAfter: undefined as number | undefined,
    /** Answers instead of the plugin, once per path. An Error is a lost connection. */
    instead: new Map<string, (serve: Serve) => Response | Error | Promise<Response | Error>>(),
    requests: [] as { method: string; path: string; body?: Record<string, unknown> }[],
  };
  const cleanup = createCleanup({
    memory: {
      all: async () =>
        state.facts.map(({ id, text }) => ({ id, text, status: "active", evidence: ["1"] }) as Memory),
      forget: async (ids) => {
        const gone = ids.slice(0, state.failsAfter);
        state.facts = state.facts.filter(({ id }) => !gone.includes(id));
        if (state.failsAfter !== undefined) throw new Error("Could not write");
      },
    },
    present: async (facts) => facts.map(({ id, text }) => ({ id, text })),
    origins: async () =>
      new Map([["chat-1", { label: "From the main chat", href: "/#thread/main/message/1" }]]),
    derived: {
      find: async () => {
        if (!state.entries) throw new Error("Could not look");
        return { items: state.entries, digest: JSON.stringify(state.entries), traces: state.traces };
      },
      remove: async (_evidence, digest) => {
        if (JSON.stringify(state.entries) !== digest) return undefined;
        const ids = (state.entries ?? []).map(({ id }) => id);
        state.entries = [];
        return ids;
      },
    },
    changed() {},
    remains: "Backups stay as they are.",
    log() {},
  });
  const write = (file: string, text: string) => {
    state.pages = state.pages.map((old) => (old.file === file ? page(old.file, text) : old));
  };
  const serve = (
    method: string,
    path: string,
    body: Record<string, unknown> = {},
  ): Response | Promise<Response> => {
    switch (`${method} ${path.split("?")[0]}`) {
      case "GET /memory/status":
        return Response.json(state.status);
      case "GET /memory/capture":
        return Response.json(state.capture);
      case "POST /memory/capture": {
        const { id, enabled } = body as unknown as CaptureChange;
        if (id === undefined) state.capture.enabled = enabled;
        else state.capture.threads.find((chat) => chat.id === id)!.enabled = enabled;
        return Response.json(state.capture);
      }
      case "GET /memory/pages":
        return Response.json({ pages: state.pages } satisfies StandingPages);
      case "POST /memory/pages": {
        const old = state.pages.find(({ file }) => file === body.file)!;
        if (old.digest !== body.digest) return refuse("The file has changed.", 409);
        write(old.file, body.text as string);
        return Response.json({ ok: true });
      }
      case "GET /knowledge/facts":
        return Response.json({ facts: state.facts });
      case "POST /knowledge/correct":
        state.facts = [{ id: "f2", text: body.text as string }];
        return Response.json({ stored: state.facts });
      case "POST /knowledge/forget/plan":
        return cleanup.plan(body.ids as string[]).then((done) => Response.json(done.body, done));
      case "POST /knowledge/forget/confirm":
        if (body.confirm !== true) return refuse("Confirm first.", 409);
        return cleanup.confirm(body.plan as string).then((done) => Response.json(done.body, done));
      default:
        return refuse("Not found", 404);
    }
  };
  const fetch = async (path: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? "GET";
    const body = init?.body === undefined ? undefined : JSON.parse(init.body);
    state.requests.push({ method, path, ...(body ? { body } : {}) });
    const key = `${method} ${path}`;
    const instead = state.instead.get(key);
    state.instead.delete(key);
    const answer = await (instead ? instead(() => serve(method, path, body)) : serve(method, path, body));
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const posts = (path: string) =>
    state.requests.filter((request) => request.method === "POST" && request.path === path);
  return Object.assign(state, { fetch, write, posts });
}
type Api = ReturnType<typeof memory>;

/** Runs the script of /knowledge. The elements with an id are the ones in its document. */
async function open(api: Api) {
  const focused: Focus = {};
  const body = new Element("body", focused);
  const start = PAGE.slice(0, PAGE.indexOf("<script>"));
  for (const [, tag, before, id, after] of start.matchAll(/<(\w+)([^<>]*) id="(\w+)"([^<>]*)>/g))
    body.append(
      Object.assign(new Element(tag!, focused), { id, hidden: /\bhidden\b/.test(`${before} ${after}`) }),
    );
  const part = (id: string) => {
    const found = body.all().find((element) => element.id === id);
    assert.ok(found, `There is no #${id}`);
    return found;
  };
  const listeners = new Map<string, Handler>();
  runInNewContext(pageScript, {
    document: {
      getElementById: (id: string) => body.all().find((element) => element.id === id) ?? null,
      createElement: (tag: string) => new Element(tag, focused),
    },
    window: { addEventListener: (type: string, listener: Handler) => void listeners.set(type, listener) },
    location: { origin: "http://localhost:7800" },
    crypto: { randomUUID: () => "request-1" },
    HTMLButtonElement: {
      [Symbol.hasInstance]: (value: unknown) => value instanceof Element && value.tag === "button",
    },
    URL,
    fetch: api.fetch,
  });
  await settle();
  const button = (within: Element, name: string) => {
    const found = within
      .visible()
      .find((element) => element.tag === "button" && element.textContent === name);
    assert.ok(found, `There is no button ${name} in: ${within.textContent}`);
    return found;
  };
  const press = async (target: Element) => {
    assert.ok(!target.disabled, `${target.textContent} is disabled`);
    (target.onclick as Handler)({ currentTarget: target });
    await settle();
  };
  const file = (name: Page["file"]) => {
    const node = part("files")
      .all()
      .find((element) => element.tag === "details" && element.textContent.startsWith(name));
    assert.ok(node, `There is no editor for ${name}`);
    const field = node.all().find((element) => element.getAttribute("aria-label") === name)!;
    return {
      node,
      field,
      type: (text: string) => {
        field.value = text;
        (field.oninput as Handler)({});
      },
      press: (label: string) => press(button(node, label)),
      shows: (label: string) =>
        node.visible().some((element) => element.tag === "button" && element.textContent === label),
    };
  };
  return {
    focused,
    part,
    button,
    press,
    file,
    /** The dialog that shows what would be forgotten. */
    plan: {
      open: () => part("forgetting").open,
      text: () => part("plan").textContent,
      links: () =>
        part("plan")
          .all()
          .flatMap(({ tag, href }) => (tag === "a" ? [href] : [])),
      buttons: () =>
        part("plan")
          .visible()
          .flatMap((element) => (element.tag === "button" ? [element.textContent] : [])),
      press: (label: string) => press(button(part("plan"), label)),
      box: () =>
        part("plan")
          .all()
          .find(({ type }) => type === "checkbox"),
      also(checked: boolean) {
        const box = this.box();
        assert.ok(box && !box.disabled, "There is no other choice");
        box.checked = checked;
        (box.onchange as Handler)({});
      },
      /** As with the Escape key. */
      dismiss: () => part("forgetting").close(""),
    },
    forget: () => press(button(part("facts"), "Forget")),
    text: () => body.textContent,
    answer: async (yes: boolean) => {
      assert.ok(part("ask").open, "Nothing was asked");
      if (yes) (part("askForm").onsubmit as Handler)({ preventDefault() {} });
      else (part("no").onclick as Handler)({});
      await settle();
    },
    leaving: () => {
      let warned = false;
      listeners.get("beforeunload")!({
        preventDefault() {
          warned = true;
        },
      });
      return warned;
    },
  };
}

test("the page explains the log and the two files, and names no engine", () => {
  assert.match(PAGE, /memory\/YYYY-MM-DD\.md/);
  assert.match(PAGE, /only ever added to/);
  assert.match(PAGE, /Removing a line there does not forget the fact/);
  assert.doesNotMatch(PAGE + panelScript, /hindsight/i);
  assert.doesNotMatch(pageScript, /innerHTML|insertAdjacentHTML|[\\`]/);
});

test("learning is paused and resumed for all chats and for one", async () => {
  const api = memory();
  const page = await open(api);
  assert.match(page.part("learning").textContent, /learns from your chats/);
  assert.match(page.part("status").textContent, /1 fact in memory · mode: words/);
  const [main, trips] = page.part("chatList").nodes as Element[];
  assert.ok(trips!.textContent.includes("<b>Trips</b>"), "a title is text");
  assert.match(trips!.textContent, /Paused · Paused by you/);

  await page.press(page.button(main!, "Pause"));
  assert.deepEqual(api.posts("/memory/capture").at(-1)!.body, { id: "main", enabled: false });
  const after = (page.part("chatList").nodes as Element[])[0]!;
  assert.equal(page.focused.on, page.button(after, "Resume"));

  await page.press(page.part("pause"));
  assert.deepEqual(api.posts("/memory/capture").at(-1)!.body, { enabled: false });
  assert.match(page.part("learning").textContent, /paused for all chats/);
  assert.equal(page.part("pause").textContent, "Resume learning");
  await page.press(page.part("pause"));
  assert.deepEqual(api.posts("/memory/capture").at(-1)!.body, { enabled: true });
  assert.equal(api.capture.threads[0]!.enabled, false, "the setting of a single chat stays");
});

test("a pause that fails is reported, with the state as it is", async () => {
  const api = memory();
  const page = await open(api);
  // It arrived, but the answer was lost.
  api.instead.set("POST /memory/capture", (serve) => {
    serve();
    return new Error("offline");
  });
  await page.press(page.part("pause"));
  assert.match(page.part("controlNote").textContent, /Couldn’t reach Zorro/);
  assert.match(page.part("learning").textContent, /paused for all chats/);
  assert.equal(page.part("pause").disabled, false);
});

test("without an answer about learning there is nothing to press but a retry", async () => {
  const api = memory();
  api.status = { ...api.status, ready: false, lastError: "The disk is full" };
  api.instead.set("GET /memory/capture", () => refuse("Broken", 500));
  const page = await open(api);
  assert.match(page.part("status").textContent, /not ready/);
  assert.match(page.part("problem").textContent, /The disk is full/);
  assert.match(page.part("learning").textContent, /could not be read/);
  assert.equal(page.part("pause").hidden, true);
  await page.press(page.part("recheck"));
  assert.equal(page.part("pause").hidden, false);
  assert.equal(page.part("recheck").hidden, true);
});

test("a standing file is read, edited and saved from the version it was opened at", async () => {
  const api = memory();
  const page = await open(api);
  const user = page.file("USER.md");
  assert.equal(user.field.value, "# Ada\n");
  assert.equal(page.file("MEMORY.md").field.value, "- Likes tea\n");
  assert.equal(page.button(user.node, "Save").disabled, true);
  assert.equal(page.leaving(), false);

  const { digest } = api.pages[0]!;
  user.type("# Ada Byron\n");
  assert.match(user.node.textContent, /unsaved changes/);
  assert.equal(page.leaving(), true);
  await user.press("Save");
  assert.deepEqual(api.posts("/memory/pages")[0]!.body, { file: "USER.md", digest, text: "# Ada Byron\n" });
  assert.match(user.node.textContent, /Saved\./);
  assert.equal(page.leaving(), false);

  // The next save starts from the version the last one made.
  user.type("# Ada Lovelace\n");
  await user.press("Save");
  assert.equal(api.pages[0]!.text, "# Ada Lovelace\n");
});

test("a file that changed elsewhere is not overwritten, and neither text is lost", async () => {
  const api = memory();
  const page = await open(api);
  const file = page.file("MEMORY.md");
  file.type("- Likes coffee\n");
  api.write("MEMORY.md", "- Likes tea\n- Has a boat\n");
  await file.press("Save");
  assert.equal(api.pages[1]!.text, "- Likes tea\n- Has a boat\n");
  assert.equal(file.field.value, "- Likes coffee\n");
  assert.equal(file.shows("Save"), false);
  const theirs = file.node
    .visible()
    .find((element) => element.getAttribute("aria-label") === "New version of MEMORY.md");
  assert.equal(theirs?.value, "- Likes tea\n- Has a boat\n");

  // Replacing is for the version that was shown, not for one that came after it.
  api.write("MEMORY.md", "- Moved to Porto\n");
  await file.press("Replace it with mine");
  assert.equal(api.pages[1]!.text, "- Moved to Porto\n");
  assert.equal(theirs?.value, "- Moved to Porto\n");
  await file.press("Replace it with mine");
  assert.equal(api.pages[1]!.text, "- Likes coffee\n");
  assert.equal(file.shows("Save"), true);
  assert.equal(page.leaving(), false);
});

test("unsaved text is dropped only after a yes", async () => {
  const api = memory();
  const page = await open(api);
  const file = page.file("USER.md");
  file.type("mine");
  await file.press("Discard changes");
  await page.answer(false);
  assert.equal(file.field.value, "mine");
  await file.press("Discard changes");
  await page.answer(true);
  assert.equal(file.field.value, "# Ada\n");

  file.type("mine again");
  api.write("USER.md", "theirs");
  await file.press("Save");
  await file.press("Use the new version");
  await page.answer(true);
  assert.equal(file.field.value, "theirs");
  assert.equal(page.leaving(), false);
  assert.equal(api.pages[0]!.text, "theirs");
});

test("a refused save keeps the text, and one whose answer was lost counts as saved", async () => {
  const api = memory();
  const page = await open(api);
  const file = page.file("USER.md");
  file.type("PIN 4821");
  api.instead.set("POST /memory/pages", () => refuse("This looks like a secret.", 422));
  await file.press("Save");
  assert.match(file.node.textContent, /This looks like a secret\. Your text is still here/);
  assert.equal(file.field.value, "PIN 4821");
  assert.equal(page.leaving(), true);

  file.type("# Ada B.\n");
  api.instead.set("POST /memory/pages", (serve) => {
    serve();
    return new Error("offline");
  });
  await file.press("Save");
  assert.match(file.node.textContent, /Saved\./);
  assert.equal(page.leaving(), false);
});

test("the text cannot change while it is being saved", async () => {
  const api = memory();
  const page = await open(api);
  const file = page.file("USER.md");
  file.type("new");
  const answer = Promise.withResolvers<void>();
  api.instead.set("POST /memory/pages", async (serve) => {
    await answer.promise;
    return serve();
  });
  await file.press("Save");
  assert.equal(file.field.readOnly, true);
  assert.equal(page.button(file.node, "Save").disabled, true);
  answer.resolve();
  await settle();
  assert.equal(file.field.readOnly, false);
  assert.equal(api.posts("/memory/pages").length, 1);
});

test("forgetting shows its limits first, and leaves unsaved text in the files alone", async () => {
  const api = memory();
  const page = await open(api);
  const file = page.file("MEMORY.md");
  file.type("- mine\n");
  await page.forget();
  assert.equal(page.part("planTitle").textContent, "Forget this fact?");
  assert.match(page.plan.text(), /“Likes tea”/);
  assert.match(page.plan.text(), /This cannot be undone/);
  assert.match(page.plan.text(), /Backups stay as they are/);
  assert.match(page.plan.text(), /Original message: From the main chat/);
  assert.match(page.plan.text(), /Nothing in Feed, Ideas or Reflections cites/);
  assert.deepEqual(page.plan.links(), ["/#thread/main/message/1"]);
  assert.equal(page.focused.on?.textContent, "Keep it");
  await page.plan.press("Keep it");
  assert.equal(page.plan.open(), false);
  assert.equal(page.plan.text(), "");
  assert.equal(api.facts.length, 1);
  assert.deepEqual(api.posts("/knowledge/forget/plan")[0]!.body, { ids: ["f1"] });
  assert.deepEqual(api.posts("/knowledge/forget/confirm"), []);

  api.write("MEMORY.md", "");
  await page.forget();
  await page.plan.press("Forget");
  const [confirmed, ...more] = api.posts("/knowledge/forget/confirm");
  assert.equal(confirmed!.body!.confirm, true);
  assert.deepEqual(more, []);
  assert.deepEqual(api.facts, []);
  assert.equal(page.plan.open(), false);
  assert.match(page.part("note").textContent, /Forgotten\. Backups/);
  assert.match(page.part("none").textContent, /doesn’t know anything yet/);
  assert.equal(file.field.value, "- mine\n");
  assert.equal(file.shows("Replace it with mine"), true);
  assert.equal(page.file("USER.md").field.value, "# Ada\n");
});

const FEED: DerivedItem = { id: "e1", kind: "feed", title: "<b>Tea</b> this week", href: "/desk#feed" };
const IDEA: DerivedItem = { id: "e2", kind: "idea", title: "Visit a tea shop", href: "/desk#ideas" };

test("entries from the same message are listed, and go only by a choice of their own", async () => {
  const api = memory();
  api.entries = [FEED, IDEA];
  const page = await open(api);
  await page.forget();
  assert.match(page.plan.text(), /Feed: <b>Tea<\/b> this week/);
  assert.match(page.plan.text(), /Idea: Visit a tea shop/);
  assert.match(page.plan.text(), /Only these facts are removed/);
  assert.deepEqual(page.plan.buttons(), ["Keep it", "Forget"]);
  // Changing one's mind sends nothing.
  page.plan.also(true);
  assert.deepEqual(page.plan.buttons(), ["Keep it", "Forget and remove 2 entries"]);
  assert.match(page.plan.text(), /so are the listed entries/);
  page.plan.also(false);
  assert.match(page.plan.text(), /Only these facts are removed/);
  assert.deepEqual(api.posts("/knowledge/forget/confirm"), []);
  await page.plan.press("Forget");
  assert.deepEqual([api.facts.length, api.entries.length], [0, 2]);
  assert.match(page.part("note").textContent, /^Forgotten\. /);

  api.facts = [{ id: "f2", text: "Likes tea" }];
  await (page.part("search").onsubmit as Handler)({ preventDefault() {} });
  await page.forget();
  assert.ok(!page.plan.box()!.checked, "the wider choice is never made beforehand");
  page.plan.also(true);
  await page.plan.press("Forget and remove 2 entries");
  assert.deepEqual([api.facts.length, api.entries.length], [0, 0]);
  assert.match(
    page.part("note").textContent,
    /^Forgotten, and 2 entries removed\. The original chat messages/,
  );
});

test("a plan that no longer fits removes nothing, and a new one waits for the owner", async () => {
  const api = memory();
  api.entries = [FEED];
  const page = await open(api);
  await page.forget();
  page.plan.also(true);
  api.entries = [FEED, IDEA];
  await page.plan.press("Forget and remove 1 entry");
  assert.match(page.plan.text(), /nothing was removed\. Make a new plan/);
  assert.deepEqual([api.facts.length, api.entries.length], [1, 2]);
  assert.deepEqual(page.plan.buttons(), ["Close", "Look again"]);
  assert.equal(page.plan.box()!.disabled, true);
  await settle();
  assert.equal(api.posts("/knowledge/forget/plan").length, 1);
  assert.equal(api.posts("/knowledge/forget/confirm").length, 1);

  await page.plan.press("Look again");
  assert.match(page.plan.text(), /Visit a tea shop/);
  assert.ok(!page.plan.box()!.checked);
  assert.deepEqual(page.plan.buttons(), ["Keep it", "Forget"]);
  assert.equal(api.posts("/knowledge/forget/confirm").length, 1);
});

test("an expired plan removes nothing", async (t) => {
  let now = Date.parse("2026-12-01T10:00:00Z");
  t.mock.method(Date, "now", () => now);
  const api = memory();
  const page = await open(api);
  await page.forget();
  assert.match(page.plan.text(), /This plan is good until/);
  now += PLAN_LIFETIME;
  await page.plan.press("Forget");
  assert.match(page.plan.text(), /This plan has expired/);
  assert.equal(api.facts.length, 1);
  assert.equal(api.posts("/knowledge/forget/plan").length, 1);
  await page.plan.press("Look again");
  await page.plan.press("Forget");
  assert.deepEqual(api.facts, []);
});

test("after a lost answer only the same plan can be asked about, and it is not carried out twice", async () => {
  const api = memory();
  api.entries = [FEED];
  const page = await open(api);
  await page.forget();
  api.instead.set("POST /knowledge/forget/confirm", async (serve) => {
    await serve();
    return new Error("offline");
  });
  await page.plan.press("Forget");
  assert.match(page.plan.text(), /it is not known whether anything was removed/);
  assert.deepEqual(page.plan.buttons(), ["Close", "Ask again"]);
  assert.equal(page.plan.box()!.disabled, true);
  // A gateway that gives up in between has not answered for Zorro either.
  api.instead.set("POST /knowledge/forget/confirm", () => new Response("Bad gateway", { status: 502 }));
  await page.plan.press("Ask again");
  assert.deepEqual(page.plan.buttons(), ["Close", "Ask again"]);

  api.facts = [{ id: "f3", text: "Learned meanwhile" }];
  await page.plan.press("Ask again");
  const plans = api.posts("/knowledge/forget/confirm").map(({ body }) => body!.plan);
  assert.equal(plans.length, 3);
  assert.equal(new Set(plans).size, 1);
  assert.equal(page.plan.open(), false);
  assert.match(page.part("note").textContent, /^Forgotten\./);
  assert.deepEqual(
    api.facts.map(({ id }) => id),
    ["f3"],
  );
});

test("a forgetting cut short shows what is gone and what is left", async () => {
  const api = memory();
  api.facts = [
    { id: "f1", text: "Likes tea" },
    { id: "f2", text: "Likes tea" },
  ];
  api.entries = [FEED];
  api.failsAfter = 1;
  const page = await open(api);
  await page.forget();
  assert.equal(page.part("planTitle").textContent, "Forget these 2 facts?");
  assert.match(page.plan.text(), /The same words, written down again/);
  page.plan.also(true);
  await page.plan.press("Forget and remove 1 entry");
  assert.match(page.plan.text(), /Forgotten “Likes tea” Entries removed Feed: .* Not forgotten “Likes tea”/);
  assert.match(page.plan.text(), /Not everything was forgotten/);
  assert.doesNotMatch(page.part("note").textContent, /Forgotten/);
  assert.deepEqual(page.plan.buttons(), ["Close", "Look again"]);

  // The next plan is for the rest. When only the end of it fails, nothing is left to plan for.
  await page.plan.press("Look again");
  assert.deepEqual(api.posts("/knowledge/forget/plan").at(-1)!.body, { ids: ["f2"] });
  await page.plan.press("Forget");
  assert.match(page.plan.text(), /The facts are gone from memory, but something went wrong/);
  assert.deepEqual(page.plan.buttons(), ["Close"]);
});

test("without a look at entries only facts are offered, and without memory nothing is", async () => {
  const api = memory();
  api.entries = undefined;
  const page = await open(api);
  await page.forget();
  assert.match(page.plan.text(), /could not look for entries/);
  assert.equal(page.plan.box(), undefined);
  await page.plan.press("Keep it");

  const offline = "Long-term memory is offline. Nothing was changed.";
  api.instead.set("POST /knowledge/forget/plan", () => refuse(offline, 503));
  await page.forget();
  assert.equal(page.plan.open(), false);
  assert.equal(page.part("note").textContent, offline);
  assert.equal(page.part("note").className, "bad");
  assert.equal(page.button(page.part("facts"), "Forget").disabled, false);
  assert.deepEqual(api.posts("/knowledge/forget/confirm"), []);
});

test("choosing other facts makes another plan, and one that fails leaves the first as it was", async () => {
  const api = memory();
  api.facts.push({ id: "f2", text: "Liked coffee" });
  api.traces = [{ kind: "fact", id: "f2", title: "An earlier version, kept as history" }];
  const page = await open(api);
  await page.press(page.button(page.part("facts").nodes[0] as Element, "Forget"));
  api.instead.set("POST /knowledge/forget/plan", () => refuse("Broken", 502));
  await page.plan.press("Forget it too");
  assert.match(page.plan.text(), /Broken/);
  assert.deepEqual(page.plan.buttons(), ["Forget it too", "Keep it", "Forget"]);

  api.traces = [];
  await page.plan.press("Forget it too");
  assert.deepEqual(api.posts("/knowledge/forget/plan").at(-1)!.body, { ids: ["f1", "f2"] });
  assert.match(page.plan.text(), /“Likes tea”.*“Liked coffee”/);
  assert.deepEqual(page.plan.buttons(), ["Leave out", "Leave out", "Keep them", "Forget"]);
  await page.plan.press("Leave out");
  assert.deepEqual(api.posts("/knowledge/forget/plan").at(-1)!.body, { ids: ["f2"] });
  assert.doesNotMatch(page.plan.text(), /Likes tea/);
  assert.deepEqual(api.posts("/knowledge/forget/confirm"), []);
  await page.plan.press("Forget");
  assert.deepEqual(
    api.facts.map(({ id }) => id),
    ["f1"],
  );
});

test("what comes after the dialog was closed is told on the page, and opens nothing", async () => {
  const api = memory();
  const page = await open(api);
  const hold = (path: string) => {
    const gate = Promise.withResolvers<void>();
    api.instead.set(`POST ${path}`, async (serve) => {
      await gate.promise;
      return serve();
    });
    return async () => {
      gate.resolve();
      await settle();
    };
  };
  await page.forget();
  let release = hold("/knowledge/forget/confirm");
  api.failsAfter = 0;
  await page.plan.press("Forget");
  const box = page.button(page.part("plan"), "Forget");
  assert.equal(box.disabled, true, "it is sent once");
  page.plan.dismiss();
  await release();
  assert.equal(page.plan.open(), false);
  assert.match(page.part("note").textContent, /Not everything was forgotten/);

  api.traces = [{ kind: "fact", id: "f1", title: "The version that replaced it" }];
  await page.forget();
  release = hold("/knowledge/forget/plan");
  await page.plan.press("Forget it too");
  page.plan.dismiss();
  await release();
  assert.equal(page.plan.open(), false);
  assert.equal(page.plan.text(), "");
});

test("a correction is confirmed before it is sent", async () => {
  const api = memory();
  const page = await open(api);
  await page.press(page.button(page.part("facts"), "Correct"));
  const form = page
    .part("facts")
    .all()
    .find(({ tag }) => tag === "form")!;
  form.all().find(({ tag }) => tag === "textarea")!.value = "Likes coffee";
  const submit = async () => {
    (form.onsubmit as Handler)({ preventDefault() {}, submitter: page.button(form, "Save") });
    await settle();
  };
  await submit();
  assert.match(page.part("target").textContent, /Likes tea.*Likes coffee/);
  await page.answer(false);
  assert.equal(api.posts("/knowledge/correct").length, 0);
  await submit();
  await page.answer(true);
  assert.deepEqual(api.posts("/knowledge/correct")[0]!.body, {
    id: "f1",
    text: "Likes coffee",
    requestId: "request-1",
  });
  assert.match(page.part("facts").textContent, /Likes coffee/);
});

test("facts name their place in the log, and link only within Zorro", async () => {
  const api = memory();
  const origin = (href: string) => ({ label: "From the main chat", href });
  api.facts = [
    {
      id: "a",
      text: "<i>A</i>",
      path: "memory/2026-12-20.md",
      line: 14,
      origin: origin("/#thread/main/message/3"),
    },
    { id: "b", text: "B", origin: origin("https://evil.example/") },
    { id: "c", text: "C", origin: origin("//evil.example/") },
    { id: "d", text: "D", origin: origin("javascript:alert(1)") },
  ];
  const page = await open(api);
  const facts = page.part("facts");
  assert.ok(facts.textContent.includes("<i>A</i>"));
  assert.match(facts.textContent, /In the log: memory\/2026-12-20\.md, line 14/);
  const links = facts.all().filter(({ tag }) => tag === "a");
  assert.deepEqual(
    links.map(({ href }) => href),
    ["/#thread/main/message/3"],
  );
});

/** Opens the identity tab of the side panel. */
async function identity(fetch: Api["fetch"]) {
  const focused: Focus = {};
  const body = new Element("body", focused);
  const head = new Element("head", focused);
  const window: { zorroPanel?: (tab: string) => void } = {};
  runInNewContext(panelScript, {
    window,
    document: {
      body,
      head,
      get activeElement() {
        return focused.on ?? body;
      },
      createElement: (tag: string) => new Element(tag, focused),
      getElementById: () => null,
    },
    sessionStorage: { getItem: () => null, setItem() {} },
    fetch,
  });
  window.zorroPanel!("identity");
  await settle();
  return body.all().find(({ id }) => id === "agent-identity")!;
}

test("the panel says whether memory is learning, and changes nothing itself", async () => {
  const api = memory();
  api.facts = [
    { id: "a", text: "Likes tea", source: "chat", origin: { label: "From “Trips”", href: "/#thread/7" } },
  ];
  api.status.lastError = "<b>Full</b>";
  const section = await identity(api.fetch);
  assert.match(section.textContent, /Learning On, paused in 1 chat/);
  assert.match(section.textContent, /In memory 1 fact/);
  assert.ok(section.textContent.includes("<b>Full</b>"));
  const links = section.all().flatMap(({ tag, href }) => (tag === "a" ? [href] : []));
  assert.deepEqual(links, ["/#thread/7", "/knowledge"]);
  assert.ok(api.requests.every(({ method }) => method === "GET"));

  api.capture.enabled = false;
  assert.match((await identity(api.fetch)).textContent, /Learning Paused for all chats/);
});

test("the panel still shows facts when the state of memory cannot be read", async () => {
  const api = memory();
  api.instead.set("GET /memory/status", () => refuse("Broken", 500));
  const section = await identity(api.fetch);
  assert.match(section.textContent, /Broken/);
  assert.match(section.textContent, /Likes tea/);
});
