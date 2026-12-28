/** The /knowledge page and the memory part of the side panel, on a small stand-in for the browser and a fake API. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import type { Page } from "../plugins/memory/claims.ts";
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
const refuse = (error: string, status: number, more: object = {}) =>
  Response.json({ error, ...more }, { status });

/** A memory plugin that keeps everything in this process. */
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
    /** Answers instead of the plugin, once per path. An Error is a lost connection. */
    instead: new Map<string, (serve: () => Response) => Response | Error | Promise<Response>>(),
    requests: [] as { method: string; path: string; body?: Record<string, unknown> }[],
  };
  const write = (file: string, text: string) => {
    state.pages = state.pages.map((old) => (old.file === file ? page(old.file, text) : old));
  };
  const serve = (method: string, path: string, body: Record<string, unknown> = {}): Response => {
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
      case "POST /knowledge/forget":
        if (body.confirm !== true)
          return refuse("Confirm first.", 409, { remains: "Backups stay as they are." });
        state.facts = state.facts.filter(({ id }) => !(body.ids as string[]).includes(id));
        return Response.json({ remains: "Backups stay as they are." });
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
  const forget = () => page.press(page.button(page.part("facts"), "Forget"));
  await forget();
  assert.match(page.part("limits").textContent, /Backups stay as they are/);
  assert.match(page.part("target").textContent, /Likes tea/);
  await page.answer(false);
  assert.equal(api.facts.length, 1);
  assert.ok(api.posts("/knowledge/forget").every(({ body }) => body!.confirm === undefined));

  api.write("MEMORY.md", "");
  await forget();
  await page.answer(true);
  assert.deepEqual(api.posts("/knowledge/forget").at(-1)!.body, { ids: ["f1"], confirm: true });
  assert.match(page.part("note").textContent, /Forgotten\. Backups/);
  assert.equal(file.field.value, "- mine\n");
  assert.equal(file.shows("Replace it with mine"), true);
  assert.equal(page.file("USER.md").field.value, "# Ada\n");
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
