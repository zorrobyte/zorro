/**
 * Clips in the gallery: the way to /clips, why there is none, and the links between a clip and its files. Most tests run
 * the page's own script in a stand-in for the browser, with a stand-in for the server. The last one takes the real
 * plugins to the installed Chrome, and is skipped without macOS, Google Chrome or playwright-core.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import clips from "../plugins/clips/index.ts";
import type { ClipLibrary } from "../plugins/clips/service.ts";
import gallery from "../plugins/gallery/index.ts";
import { PAGE } from "../plugins/gallery/page.ts";
import library from "../plugins/library/index.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";
import { serve } from "../src/server.ts";
import { PHONE, usable } from "./fixtures/ui-smoke.ts";

const FOLDER = join(import.meta.dirname, "../plugins/gallery");
const SCRIPT = readFileSync(join(FOLDER, "app.js"), "utf8");
// The page's own modules. The addresses are computed, because plain JavaScript has no types to check against.
const load = (name: string) => import(new URL(`../plugins/gallery/${name}`, import.meta.url).href);
const modules = { ...(await load("model.js")), ...(await load("renders.js")) };

// ---- A stand-in for the browser ----

const ORIGIN = "http://localhost";
type Listener = (event: object) => void;

/** Just enough of an element for the gallery's script to build and change the page. */
class Element {
  [property: string]: unknown;
  readonly tag: string;
  nodes: (Element | string)[] = [];
  parent: Element | undefined;
  hidden = false;
  value = "";
  className = "";
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  constructor(tag: string) {
    this.tag = tag;
  }
  get children(): Element[] {
    return this.nodes.filter((node) => node instanceof Element);
  }
  get textContent(): string {
    return this.nodes.map((node) => (typeof node === "string" ? node : node.textContent)).join("");
  }
  set textContent(text: string) {
    this.nodes = text ? [text] : [];
  }
  get href(): string {
    return new URL(this.attributes.get("href") ?? "", ORIGIN).href;
  }
  set href(address: string) {
    this.attributes.set("href", address);
  }
  append(...nodes: (Element | string)[]) {
    for (const node of nodes) if (node instanceof Element) node.parent = this;
    this.nodes.push(...nodes);
  }
  replaceChildren(...nodes: (Element | string)[]) {
    this.nodes = [];
    this.append(...nodes);
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  hasAttribute(name: string) {
    return this.attributes.has(name);
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  all(): Element[] {
    return this.children.flatMap((child) => [child, ...child.all()]);
  }
  /** Knows tag names, and attributes in brackets. */
  matches(selector: string): boolean {
    return selector.split(", ").some((part) => {
      const name = /^\[(.+)\]$/.exec(part)?.[1];
      if (!name) return this.tag === part;
      return name.startsWith("data-") ? name.slice(5) in this.dataset : this.attributes.has(name);
    });
  }
  querySelectorAll(selector: string) {
    return this.all().filter((node) => node.matches(selector));
  }
  querySelector(selector: string) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  closest(selector: string): Element | null {
    return this.matches(selector) ? this : (this.parent?.closest(selector) ?? null);
  }
  contains(node: Element) {
    return node === this || this.all().includes(node);
  }
  shown(): boolean {
    return !this.hidden && (this.parent?.shown() ?? true);
  }
  reset() {
    for (const node of this.all()) node.value = "";
  }
  focus() {}
  scrollIntoView() {}
}

/** The elements of the real page, by id. */
function parsePage() {
  const ids = new Map<string, Element>();
  const body = new Element("body");
  let at = body;
  const html = PAGE.slice(PAGE.indexOf("<body>") + 6, PAGE.indexOf("</body>"));
  for (const [, close, tag, attributes = "", text] of html.matchAll(/<(\/?)([a-z0-9]+)([^>]*)>|([^<]+)/g)) {
    if (text !== undefined) {
      if (text.trim()) at.append(text);
      continue;
    }
    if (close) {
      at = at.parent ?? body;
      continue;
    }
    const node = new Element(tag!);
    for (const [, name, value = ""] of attributes.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) {
      node.setAttribute(name!, value);
      if (name === "id") ids.set(value, node);
      else if (name === "hidden") node.hidden = true;
      else if (name!.startsWith("data-")) node.dataset[name!.slice(5)] = value;
    }
    at.append(node);
    if (!["input", "img"].includes(tag!)) at = node;
  }
  return { body, ids };
}

function storage() {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
}

const item = (id: string, title: string, ext: string, type = "file") => ({
  id,
  title,
  type,
  ext,
  at: 1,
  size: 10,
  by: "owner",
  version: 1,
});
const HARBOUR = item("aaaaaaaaaaaa", "Harbour", "png", "image");
const BOAT = item("bbbbbbbbbbbb", "Boat", "jpg", "image");
const STORY = item("cccccccccccc", "Story", "mp3");
const HOLIDAY = item("dddddddddddd", "Holiday", "mp4");
const UPLOAD = item("eeeeeeeeeeee", "Upload", "webm");

/** What GET /clips/jobs says about a clip that was made. */
const made = (result: { id: string; title: string }, images: string[], extra = {}) => ({
  id: `clip-${result.id}`,
  status: "done",
  images,
  result: { ...result, version: 1, href: `/gallery?view=videos&id=${result.id}` },
  ...extra,
});
const jobs =
  (answer: object = {}) =>
  () =>
    Response.json({ enabled: true, clips: [], ...answer });

/** Opens the gallery at an address. `server` can be changed while the page is open. */
async function visit(
  address: string,
  { items = [HARBOUR], answer = jobs(), session = storage() }: Partial<Visit> = {},
) {
  const server = { items, answer };
  const { body, ids } = parsePage();
  const asked: string[] = [];
  const left: string[] = [];
  const played: Blob[] = [];
  const heard = new Map<string, Listener[]>();
  const listen = (type: string, listener: Listener) =>
    void heard.set(type, [...(heard.get(type) ?? []), listener]);
  const emit = (type: string, event: object = {}) => {
    for (const listener of heard.get(type) ?? []) listener(event);
  };
  const location = {
    origin: ORIGIN,
    pathname: "",
    search: "",
    href: "",
    assign: (to: string) => void left.push(to),
  };
  const move = (_state: unknown, _title: string, to: string) => {
    const { pathname, search, href } = new URL(to, ORIGIN);
    Object.assign(location, { pathname, search, href });
  };
  move(null, "", address);

  const fetch = async (path: string, { method = "GET" }: { method?: string } = {}) => {
    asked.push(`${method} ${path}`);
    const { pathname, searchParams } = new URL(path, ORIGIN);
    const found = server.items.find(({ id }) => id === searchParams.get("id"));
    if (method === "GET") {
      if (pathname === "/library") return Response.json({ items: server.items });
      if (pathname === "/workspace/list") return Response.json({ entries: [], truncated: false });
      if (pathname === "/clips/jobs") return server.answer();
      if (pathname === "/library/history")
        return found
          ? Response.json({ item: found, versions: [{ version: 1 }] })
          : Response.json({ error: "There is no such file." }, { status: 404 });
      if (pathname === "/library/file" && found) return new Response(`The bytes of ${found.title}`);
    }
    return new Response("Not found", { status: 404 });
  };
  const Address = Object.assign(class extends URL {}, {
    createObjectURL: (blob: Blob) => `blob:${played.push(blob)}`,
    revokeObjectURL() {},
  });
  const code = SCRIPT.replace(/^import \{[^}]*\} from "\.\/(?:model|renders)\.js";$/gm, "");
  assert.doesNotMatch(code, /^import /m);
  runInNewContext(code, {
    ...modules,
    window: { localStorage: storage(), sessionStorage: session, location },
    document: {
      body,
      activeElement: body,
      visibilityState: "visible",
      title: "",
      getElementById: (id: string) => ids.get(id) ?? null,
      createElement: (tag: string) => new Element(tag),
      addEventListener: listen,
    },
    addEventListener: listen,
    location,
    history: { pushState: move, replaceState: move },
    navigator: {},
    fetch,
    URL: Address,
    URLSearchParams,
    AbortController,
    Blob,
    TextDecoder,
    setTimeout,
    clearTimeout,
    HTMLButtonElement: class {},
    IntersectionObserver: class {
      observe() {}
      unobserve() {}
    },
  });
  const settle = () => delay(30);
  await settle();
  const get = (id: string) => ids.get(id)!;
  return {
    asked,
    get,
    left,
    location,
    played,
    server,
    session,
    /** The links in an element, as text and address. */
    links: (id: string) =>
      get(id)
        .querySelectorAll("a")
        .map((link) => [link.textContent, link.getAttribute("href")]),
    /** A plain click. A link that the page does not follow itself leaves the page. */
    async click(node: Element) {
      const event = {
        button: 0,
        target: node,
        currentTarget: node,
        defaultPrevented: false,
        preventDefault() {
          event.defaultPrevented = true;
        },
      };
      (node.onclick as Listener | undefined)?.(event);
      emit("click", event);
      if (node.tag === "a" && !event.defaultPrevented) left.push(node.getAttribute("href")!);
      await settle();
    },
    async comeBack() {
      emit("focus");
      await settle();
    },
    write(text: string) {
      get("description").value = text;
      (get("composerForm").oninput as () => void)();
    },
  };
}
type Visit = {
  items: ReturnType<typeof item>[];
  answer: () => Response;
  session: ReturnType<typeof storage>;
};

test("the videos have a way to make a clip, and the other sections do not", async () => {
  const page = await visit("/gallery?view=videos");
  const link = page.get("newClip");
  assert.equal(link.shown(), true);
  assert.equal(link.textContent, "Make a clip");
  assert.equal(page.get("newVideo").shown(), true);
  assert.equal(page.get("clipNote").shown(), false);
  await page.click(link);
  assert.deepEqual(page.left, ["/clips"]);
  assert.deepEqual(
    page.asked.filter((request) => request.startsWith("POST")),
    [],
  );

  for (const view of ["all", "images", "podcasts", "documents", "system"]) {
    const other = await visit(`/gallery?view=${view}`);
    assert.equal(other.get("newClip").shown(), false, view);
    assert.equal(other.get("clipNote").shown(), false, view);
    assert.equal(other.asked.includes("GET /clips/jobs"), false, view);
  }
});

test("without a way to make clips the page says why, and looks again when the owner comes back", async () => {
  const problem = "The program could not be started.";
  const unreachable = () => {
    throw new TypeError("fetch failed");
  };
  for (const [answer, reason] of [
    [
      jobs({ enabled: false, problem }),
      /^Clips can’t be made right now\. The program could not be started\.$/,
    ],
    [() => new Response("Not found", { status: 404 }), /the clips plugin is switched off/],
    [() => Response.json({ error: "It broke." }, { status: 500 }), /^Couldn’t check.* It broke\.$/],
    [unreachable, /^Couldn’t check.*Couldn’t reach Zorro/],
  ] as const) {
    const page = await visit("/gallery?view=videos", { answer });
    assert.equal(page.get("newClip").shown(), false, String(reason));
    assert.equal(page.get("clipNote").shown(), true, String(reason));
    assert.match(page.get("clipNote").textContent, reason);
    // The request in the chat does not depend on clips.
    assert.equal(page.get("newVideo").shown(), true);

    page.server.answer = jobs();
    await page.comeBack();
    assert.equal(page.get("newClip").shown(), true, String(reason));
    assert.equal(page.get("clipNote").shown(), false, String(reason));
  }
});

test("a video request that was not sent is still there after a visit to the clips", async () => {
  const first = await visit("/gallery?view=videos");
  await first.click(first.get("newVideo"));
  first.write("Waves at dusk");
  await first.click(first.get("newClip"));
  assert.deepEqual(first.left, ["/clips"]);

  const second = await visit("/gallery?view=videos", { session: first.session });
  await second.click(second.get("newVideo"));
  assert.equal(second.get("description").value, "Waves at dusk");
  assert.match(second.get("draftText").textContent, /^Create a video\.\n\nWaves at dusk/);
  assert.equal(first.session.values.has("zorro:draft"), false, "Nothing went to the chat");
});

test("a clip plays, and links to its files and back", async () => {
  const clip = made(HOLIDAY, [HARBOUR.id, BOAT.id, HARBOUR.id], { narration: STORY.id });
  const page = await visit(`/gallery?view=videos&id=${HOLIDAY.id}`, {
    items: [HARBOUR, BOAT, STORY, HOLIDAY],
    answer: jobs({ clips: [clip, { id: "open", status: "making", images: [BOAT.id] }] }),
  });
  const [video] = page.get("stage").children;
  assert.deepEqual([video!.tag, video!.controls, video!.src], ["video", true, "blob:1"]);
  assert.equal(page.played[0]!.type, "video/mp4");
  assert.equal(await page.played[0]!.text(), "The bytes of Holiday");

  assert.equal(page.get("clipLinks").shown(), true);
  assert.equal(page.get("clipLinks").textContent, "Made from Harbour, Boat, Story · Open Clips");
  assert.deepEqual(page.links("clipLinks"), [
    ["Harbour", `/gallery?view=images&id=${HARBOUR.id}`],
    ["Boat", `/gallery?view=images&id=${BOAT.id}`],
    ["Story", `/gallery?view=podcasts&id=${STORY.id}`],
    ["Open Clips", "/clips"],
  ]);

  // An image opens within the page, and leads back to the clip.
  await page.click(page.get("clipLinks").querySelector("a")!);
  assert.deepEqual(page.left, []);
  assert.equal(page.location.search, `?view=images&id=${HARBOUR.id}`);
  assert.equal(page.get("title").textContent, "Harbour");
  assert.equal(page.get("clipLinks").textContent, "Used in Holiday");
  assert.deepEqual(page.links("clipLinks"), [["Holiday", `/gallery?view=videos&id=${HOLIDAY.id}`]]);

  await page.click(page.get("back"));
  assert.equal(page.get("clipLinks").shown(), false);
});

test("links lead only to files that are still in the library", async () => {
  const gone = made(UPLOAD, [HARBOUR.id]);
  const clip = made(HOLIDAY, [HARBOUR.id, BOAT.id]);
  const options = { items: [HARBOUR, HOLIDAY], answer: jobs({ clips: [clip, gone] }) };
  const video = await visit(`/gallery?view=videos&id=${HOLIDAY.id}`, options);
  assert.equal(
    video.get("clipLinks").textContent,
    "Made from Harbour, a file that is no longer in the library · Open Clips",
  );
  const image = await visit(`/gallery?view=images&id=${HARBOUR.id}`, options);
  assert.equal(image.get("clipLinks").textContent, "Used in Holiday");
  const missing = await visit(`/gallery?view=videos&id=${UPLOAD.id}`, options);
  assert.equal(missing.get("title").textContent, "Not available");
  assert.equal(missing.get("clipLinks").shown(), false);
});

test("other videos play without the clips plugin, and podcasts stay as they are", async () => {
  const answer = () => new Response("Not found", { status: 404 });
  const upload = await visit(`/gallery?view=videos&id=${UPLOAD.id}`, { items: [UPLOAD], answer });
  assert.equal(upload.get("stage").children[0]!.tag, "video");
  assert.equal(upload.played[0]!.type, "video/webm");
  assert.equal(upload.get("clipLinks").shown(), false);

  const clip = made(HOLIDAY, [HARBOUR.id], { narration: STORY.id });
  const podcast = await visit(`/gallery?view=podcasts&id=${STORY.id}`, {
    items: [HARBOUR, STORY, HOLIDAY],
    answer: jobs({ clips: [clip] }),
  });
  assert.equal(podcast.get("stage").children[0]!.tag, "audio");
  assert.equal(podcast.get("clipLinks").shown(), false);
});

test("the gallery itself names no program that makes clips", () => {
  for (const text of [PAGE, SCRIPT]) assert.doesNotMatch(text, /ffmpeg|libx264/i);
});

// ---- The real plugins in Chrome ----

const playwright = await import("playwright-core").catch(() => undefined);
const program = "Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const chrome = [join("/", program), join(homedir(), program)].find((path) => existsSync(path));
const skip =
  process.platform !== "darwin"
    ? "needs macOS"
    : !chrome
      ? "Google Chrome is not installed"
      : !playwright
        ? "playwright-core is not installed"
        : false;
const inBrowser = { skip, timeout: 90_000 };

/** Stands in for the part of the library that keeps clips. No clip is made here. */
const shelf: Plugin = (zorro) => {
  const service: ClipLibrary = {
    readAudio: async () => undefined,
    saveVideo: async () => ({ error: "Not in this test." }),
  };
  zorro.services.clips = service;
  return {};
};

async function browse(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "zorro-clip-gallery-"));
  const tools = mkdtempSync(join(tmpdir(), "zorro-clip-gallery-tools-"));
  const encoder = join(tools, "ffmpeg");
  // Only says what it can do.
  writeFileSync(
    encoder,
    `#!${process.execPath}\nconsole.log(" V....D libx264  some words\\n A....D aac  more words");\n`,
    { mode: 0o755 },
  );
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const { provider, id } = faux.getModel();
  const config: Config = {
    owner: "Owner",
    timezone: "UTC",
    port: 7800,
    model: `${provider}/${id}`,
    thinking: "off",
    providers: {},
    plugins: { clips: { enabled: true, ffmpeg: encoder } },
  };
  const app = await openZorro({
    config,
    home,
    models,
    persona: "test",
    plugins: { library, shelf, clips, gallery },
  });
  t.after(async () => {
    await app.close();
    for (const folder of [home, tools]) rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
  });
  const server = await serve(0, app.fetch);
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const browser = await playwright!.chromium.launch({
    executablePath: chrome,
    headless: true,
    chromiumSandbox: true,
    args: ["--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1"],
  });
  t.after(async () => {
    await browser.close();
    server.close();
    server.closeAllConnections();
  });
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  page.setDefaultTimeout(15_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (line) => {
    if (/Content Security Policy/i.test(line.text())) errors.push(line.text());
  });
  const upload = async (name: string, bytes: Uint8Array<ArrayBuffer>): Promise<string> => {
    const response = await app.fetch(
      new Request(`http://localhost/library/upload?name=${name}`, { method: "POST", body: bytes }),
    );
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json()).item.id;
  };
  return { errors, origin, page, upload };
}

test("in Chrome the owner goes to the clips and back, and plays a video", inBrowser, async (t) => {
  const { errors, origin, page, upload } = await browse(t);
  await page.goto(`${origin}/gallery?view=videos`);
  await page.getByRole("button", { name: "New video" }).click();
  const description = page.getByRole("textbox", { name: "Description" });
  await description.fill("Waves at dusk");
  await page.getByRole("link", { name: "Make a clip" }).click();
  await page.waitForURL(`${origin}/clips`);
  await page.locator("#fields:enabled").waitFor();
  await page.getByRole("link", { name: "← Library" }).click();
  await page.waitForURL(`${origin}/gallery?view=videos`);
  await page.getByRole("button", { name: "New video" }).click();
  assert.equal(await description.inputValue(), "Waves at dusk");
  await page.getByRole("button", { name: "Close draft" }).click();
  await page.setViewportSize(PHONE);
  await page.getByRole("link", { name: "Make a clip" }).waitFor();
  await usable(page);

  const recorded = await page.evaluate(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 64;
    const context = canvas.getContext("2d")!;
    const recorder = new MediaRecorder(canvas.captureStream(30), { mimeType: "video/webm" });
    const parts: Blob[] = [];
    recorder.ondataavailable = ({ data }) => parts.push(data);
    const stopped = new Promise((done) => {
      recorder.onstop = done;
    });
    recorder.start();
    for (let frame = 0; frame < 20; frame++) {
      context.fillStyle = frame % 2 ? "#c33" : "#36c";
      context.fillRect(0, 0, 64, 64);
      await new Promise((done) => setTimeout(done, 30));
    }
    recorder.stop();
    await stopped;
    return Array.from(new Uint8Array(await new Blob(parts).arrayBuffer()));
  });
  const id = await upload("Waves.webm", new Uint8Array(recorded));
  await page.goto(`${origin}/gallery?view=videos&id=${id}`);
  const width = await page.locator("#stage video").evaluate(async (node) => {
    const video = node as HTMLVideoElement;
    video.muted = true;
    await video.play();
    return video.videoWidth;
  });
  assert.equal(width, 64);
  assert.deepEqual(errors, []);
});
