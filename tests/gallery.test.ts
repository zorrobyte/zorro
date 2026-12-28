/**
 * The gallery: its logic, its routes, and the page itself in the installed Chrome. Like in experience.test.ts, the
 * browser tests are skipped without macOS, Google Chrome or playwright-core. Nothing leaves this computer.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import type { Page } from "playwright-core";
import gallery from "../plugins/gallery/index.ts";
import library from "../plugins/library/index.ts";
import workspace from "../plugins/workspace/index.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";
import { serve } from "../src/server.ts";
import { PHONE, usable } from "./fixtures/ui-smoke.ts";

const FOLDER = join(import.meta.dirname, "../plugins/gallery");
// The page's own module. The address is computed, because plain JavaScript has no types to check against.
const model = await import(new URL("../plugins/gallery/model.js", import.meta.url).href);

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

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

const artifact = (id: string, type: string, at = 1, extra = {}) =>
  model.libraryItem({ id, title: `Title ${id}`, type, at, size: 10, by: "owner", version: 2, ...extra });
const entry = (path: string, kind = "file", extra = {}) => ({
  name: path.slice(path.lastIndexOf("/") + 1),
  path,
  kind,
  size: 10,
  at: 1,
  tag: "tag",
  ...extra,
});
const titles = (items: { title: string }[]) => items.map(({ title }) => title);

// ---- Logic ----

test("files are sorted into documents, images, videos and podcasts", () => {
  assert.equal(artifact("a", "image").kind, "images");
  assert.equal(artifact("a", "pdf").kind, "documents");
  assert.equal(artifact("a", "file", 1, { ext: "mp4" }).kind, "videos");
  assert.equal(artifact("a", "file", 1, { ext: "mp3" }).kind, "podcasts");
  assert.equal(artifact("a", "file", 1, { ext: "zip" }).kind, "documents");
  // Text that is merely called .mp3 is no audio.
  assert.equal(artifact("a", "text", 1, { ext: "mp3" }).kind, "documents");
  assert.equal(model.workspaceItem(entry("clips/Trip.MOV")).kind, "videos");
  assert.equal(model.workspaceItem(entry("photo.jpeg")).kind, "images");
  // Names that every object has are not extensions.
  assert.equal(model.mediaType("constructor"), undefined);
  assert.equal(model.kindOf("constructor"), "documents");
});

test("previews and downloads point at the version and path they belong to", () => {
  assert.equal(artifact("0123456789ab", "image").preview, "/library/view?id=0123456789ab&version=2");
  assert.equal(artifact("0123456789ab", "pdf").preview, "/library/page?id=0123456789ab&version=2&page=1");
  assert.equal(artifact("0123456789ab", "docx").preview, undefined);
  const odd = model.workspaceItem(entry("a & b/c?.png"));
  assert.equal(new URL(odd.preview, "http://x").searchParams.get("path"), "a & b/c?.png");
  assert.equal(new URL(odd.download, "http://x").searchParams.get("path"), "a & b/c?.png");
});

test("addresses survive a round trip, and unknown ones show the library", () => {
  for (const place of [
    { view: "all", folder: "", id: "", path: "" },
    { view: "all", folder: "", id: "0123456789ab", path: "" },
    { view: "system", folder: "a b/ü", id: "", path: "a b/ü/x&y.txt" },
  ])
    assert.deepEqual(model.readAddress(new URL(model.addressOf(place), "http://x").search), place);
  assert.equal(model.addressOf({ id: "0123456789ab" }), "/gallery?id=0123456789ab");
  assert.equal(model.readAddress("?view=constructor").view, "all");
  assert.equal(model.readAddress("?view=images&folder=a").folder, "");

  const from = { view: "system", folder: "a" };
  const space = model.spaceItem({ id: "s/1", title: "", icon: null, updatedAt: "2026-01-02T00:00:00Z" });
  assert.deepEqual([space.title, space.href], ["Untitled space", "/spaces?id=s%2F1"]);
  assert.equal(space.at, Date.parse("2026-01-02T00:00:00Z"));
  assert.equal(model.hrefOf(space, from), "/spaces?id=s%2F1");
  assert.equal(
    model.hrefOf(model.workspaceItem(entry("a/b", "folder")), from),
    "/gallery?view=system&folder=a%2Fb",
  );
  assert.equal(model.hrefOf(model.workspaceItem(entry("a/link", "other")), from), undefined);
});

test("a view lists its own files, newest first, and Recent is the start of that", () => {
  const items = Array.from({ length: 20 }, (_, at) => artifact(`i${at}`, at % 2 ? "image" : "text", at));
  const images = model.choose(items, { view: "images" });
  assert.equal(images.length, 10);
  assert.equal(images[0].id, "i19");
  assert.equal(model.choose(items, { view: "all", tab: "recent" }).length, model.RECENT);
  assert.equal(model.choose(items, { view: "all", tab: "all" }).length, 20);
  // A search looks through everything, whichever tab is open.
  assert.equal(model.choose(items, { view: "all", tab: "recent", query: "TITLE" }).length, 20);
  assert.deepEqual(titles(model.choose(items, { view: "all", query: "title i7" })), ["Title i7"]);
  const hits = new Set(["library:i4", "library:i5"]);
  assert.deepEqual(titles(model.choose(items, { view: "documents", query: "inside", hits })), ["Title i4"]);
  // A folder keeps its order.
  const folder = [entry("z", "folder"), entry("a.txt", "file", { at: 9 })].map(model.workspaceItem);
  assert.deepEqual(titles(model.choose(folder, { view: "system" })), ["z", "a.txt"]);

  assert.equal(model.neighbour(images, images[0].key, -1), images.at(-1));
  assert.equal(model.neighbour(images, images[0].key, 1), images[1]);
  assert.equal(model.neighbour(images, "gone", 1), undefined);
  assert.equal(model.neighbour([images[0]], images[0].key, 1), undefined);
});

test("media is found in workspace folders, within a limit it admits to", async () => {
  const tree: Record<string, ReturnType<typeof entry>[]> = {
    "": [
      entry("shows", "folder"),
      entry("node_modules", "folder"),
      entry(".cache", "folder"),
      entry("a.png"),
      entry("a.txt"),
    ],
    shows: [entry("shows/one.mp3"), entry("shows/clips", "folder"), entry("shows/link.mp4", "other")],
    "shows/clips": [entry("shows/clips/x.mp4")],
  };
  const asked: string[] = [];
  const list = async (path: string) => {
    asked.push(path);
    if (!tree[path]) throw new Error("gone");
    return { entries: tree[path], truncated: false };
  };
  const all = await model.findMedia(list);
  assert.deepEqual(titles(all.items), ["a.png", "one.mp3", "x.mp4"]);
  assert.equal(all.partial, false);
  assert.deepEqual(asked, ["", "shows", "shows/clips"]);
  assert.equal((await model.findMedia(list, 2)).partial, true);

  delete tree["shows/clips"];
  const part = await model.findMedia(list);
  assert.deepEqual([titles(part.items), part.partial], [["a.png", "one.mp3"], true]);
  delete tree[""];
  await assert.rejects(model.findMedia(list), /gone/);
});

test("drafts say exactly what was asked for and stay empty until that is enough", () => {
  assert.equal(model.creationDraft({ medium: "image", description: "  " }), "");
  assert.equal(model.creationDraft({ medium: "song", description: "A tune" }), "");
  const image = model.creationDraft({
    medium: "image",
    description: " A red kite ",
    shape: "square",
    seconds: "5",
  });
  assert.match(image, /^Create an image\.\n\nA red kite\n\nShape: square\./);
  assert.doesNotMatch(image, /seconds/);
  const video = model.creationDraft({
    medium: "video",
    description: "Waves",
    shape: "odd",
    seconds: "10",
  });
  assert.match(video, /^Create a video\.\n\nWaves\n\nLength: about 10 seconds\./);
  assert.doesNotMatch(video, /odd/);
  const target = artifact("0123456789ab", "image");
  const edit = model.creationDraft({ medium: "image", description: "Make it blue", target });
  assert.match(edit, /^Edit the image “Title 0123456789ab” \(library id 0123456789ab\)\.\n\nMake it blue/);
  assert.match(edit, /Keep the original/);

  for (const bad of [
    {},
    { topic: "Birds", cadence: "" },
    { topic: "  a ", cadence: "daily" },
    { topic: "Birds", cadence: "hourly" },
    { topic: "Birds", cadence: "constructor" },
    { topic: "x".repeat(model.MAX_TOPIC + 1), cadence: "daily" },
  ])
    assert.equal(model.podcastDraft(bad), "", JSON.stringify(bad));
  const podcast = model.podcastDraft({ topic: " Garden \n birds ", cadence: "weekdays" });
  assert.match(podcast, /^Make a podcast about: Garden birds\n\nMake a new episode every weekday\./);
  assert.match(podcast, /Don’t publish/);
  assert.match(podcast, /record it with speech_narrate/);
  // A scheduled run may not record, so a repeating podcast has to ask first.
  assert.match(podcast, /schedule_add\. A scheduled run can’t record/);
  const single = model.podcastDraft({ topic: "Birds", cadence: "once" });
  assert.match(single, /^Make a podcast about: Birds\n\nMake one episode\./);
  assert.doesNotMatch(single, /schedule/);

  const files = model.filesDraft([target, model.workspaceItem(entry("a/b.csv"))]);
  assert.match(files, /^About these files:\n- .*library id 0123456789ab.*\n- .*workspace file a\/b\.csv/);
});

test("the podcast dialog says whether recording and repeating can work", () => {
  const ready = { enabled: true, ready: true, detail: "Ready." };
  assert.match(model.podcastNotes({}), /^Checking/);
  assert.match(model.podcastNotes({ speech: null }), /speech plugin is switched off.*plugins\.speech\.url/);
  assert.match(
    model.podcastNotes({ speech: { enabled: false, ready: false, detail: "Set speech.url." } }),
    /not set up: Set speech\.url\. .*tokenEnv/,
  );
  assert.match(
    model.podcastNotes({ speech: { enabled: true, ready: false, detail: "No answer." } }),
    /not ready: No answer\./,
  );
  assert.equal(
    model.podcastNotes({ speech: ready, cadence: "once" }),
    "The voice service is ready to record.",
  );
  assert.match(
    model.podcastNotes({ speech: ready, schedule: true, cadence: "daily" }),
    /recorded only after you answer/,
  );
  assert.match(
    model.podcastNotes({ speech: ready, schedule: false, cadence: "weekly" }),
    /schedule plugin is switched off/,
  );
});

test("a draft goes to the chat field, or waits in the browser until the chat opens", () => {
  const page = (extra = {}) => {
    const stored: [string, string][] = [];
    const visited: string[] = [];
    return {
      stored,
      visited,
      sessionStorage: { setItem: (key: string, value: string) => stored.push([key, value]) },
      location: { assign: (to: string) => visited.push(to) },
      ...extra,
    };
  };
  const plain = page();
  model.handOff("", plain);
  assert.deepEqual(plain.visited, []);
  model.handOff("Hello", plain);
  assert.deepEqual([plain.stored, plain.visited], [[["zorro:draft", "Hello"]], ["/"]]);

  const drafts: string[] = [];
  const shell = page({ zorroDraft: (text: string) => drafts.push(text) });
  model.handOff("Hello", shell);
  assert.deepEqual([drafts, shell.stored, shell.visited], [["Hello"], [], []]);

  const full = page({
    sessionStorage: {
      setItem() {
        throw new Error("full");
      },
    },
  });
  assert.throws(() => model.handOff("Hello", full), /couldn’t keep the draft/);
  // Going to the chat without the draft would lose it.
  assert.deepEqual(full.visited, []);
});

// ---- Routes ----

/** Stands in for the spaces plugin and the chat page, which are not part of the gallery. */
const neighbours: Plugin = () => ({
  routes: {
    "GET /": () =>
      new Response("<!doctype html><title>Chat</title><p>Chat</p>", {
        headers: { "content-type": "text/html" },
      }),
    "GET /spaces/list": () =>
      Response.json({ spaces: [{ id: "s1", title: "Trip to Oslo", icon: "🧭", updatedAt: 5 }] }),
  },
});

async function fixture(t: TestContext, plugins: Record<string, Plugin> = { neighbours, library, workspace }) {
  const home = mkdtempSync(join(tmpdir(), "zorro-gallery-"));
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
    plugins: {},
  };
  const app = await openZorro({ config, home, models, persona: "test", plugins: { gallery, ...plugins } });
  t.after(async () => {
    await app.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const get = async (path: string) => app.fetch(new Request(`http://localhost${path}`));
  const post = async (path: string, body: BodyInit) => {
    const response = await app.fetch(new Request(`http://localhost${path}`, { method: "POST", body }));
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  const save = async (title: string, type: string, content: string): Promise<string> =>
    (await post("/library/save", JSON.stringify({ title, type, content }))).item.id;
  const upload = async (name: string, bytes: Uint8Array<ArrayBuffer>): Promise<string> =>
    (await post(`/library/upload?name=${encodeURIComponent(name)}`, bytes)).item.id;
  const write = (path: string, bytes: BodyInit) =>
    post(`/workspace/upload?path=${encodeURIComponent(path)}`, bytes);
  return { app, get, save, upload, write };
}
const png = new Uint8Array(PNG);

test("the page and its files are served, and it runs only its own scripts", async (t) => {
  const { get } = await fixture(t);
  const response = await get("/gallery?id=0123456789ab");
  assert.equal(response.status, 200);
  const policy = response.headers.get("content-security-policy") ?? "";
  assert.match(policy, /default-src 'none'; script-src 'self'/);
  assert.doesNotMatch(policy, /unsafe/);
  const html = await response.text();
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)|\son[a-z]+="|\sstyle="/);
  for (const name of ["Spaces", "Documents", "Images", "Videos", "Podcasts", "System files"])
    assert.ok(html.includes(`>${name}</a>`), name);

  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map(([, id]) => id!);
  assert.equal(new Set(ids).size, ids.length, "An id is used twice");
  const script = readFileSync(join(FOLDER, "app.js"), "utf8");
  for (const [, id] of script.matchAll(/\$\("([^"]+)"\)/g)) assert.ok(ids.includes(id!), `No element ${id}`);

  for (const [path, type] of [
    ["/gallery/app.js", "text/javascript"],
    ["/gallery/model.js", "text/javascript"],
    ["/gallery/renders.js", "text/javascript"],
    ["/gallery/style.css", "text/css"],
  ] as const) {
    const file = await get(path);
    assert.equal(file.status, 200, path);
    assert.match(file.headers.get("content-type") ?? "", new RegExp(`^${type}`));
    await file.body?.cancel();
  }
});

/** Starts what comes after it as a backend without the web client, until the test ends. */
function withoutClient(t: TestContext) {
  const inherited = process.env.ZORRO_API_ONLY;
  t.after(() => {
    if (inherited === undefined) delete process.env.ZORRO_API_ONLY;
    else process.env.ZORRO_API_ONLY = inherited;
  });
  process.env.ZORRO_API_ONLY = "1";
}

test("the page asks for the shared rail, and has only plugin pages in case there is none", async (t) => {
  const { get } = await fixture(t);
  const html = await (await get("/gallery")).text();
  const loaded = [...html.matchAll(/<(?:link|script)\b[^>]*(?:href|src)="([^"]+)"/g)].map(
    ([, path]) => path!,
  );
  // The shared colours win over the page's own, and shell.js expects to run last.
  assert.deepEqual(loaded, ["/gallery/style.css", "/shell.css", "/gallery/app.js", "/shell.js"]);
  for (const path of loaded) {
    const file = await get(path);
    assert.equal(file.status, 200, path);
    await file.body?.cancel();
  }
  assert.doesNotMatch(html, /<svg/, "the icons are those of shell.js");
  const rail = /<nav id="rail"[\s\S]*?<\/nav>/.exec(html)![0];
  const links = [...rail.matchAll(/href="([^"]+)"/g)].map(([, href]) => href);
  assert.deepEqual(links, ["/gallery", "/spaces", "/files", "/preferences"]);
});

test("a backend without the web client serves the gallery, but no shared rail", async (t) => {
  withoutClient(t);
  const { get } = await fixture(t, { library });
  assert.equal((await get("/gallery")).status, 200);
  for (const path of ["/shell.js", "/shell.css"]) assert.equal((await get(path)).status, 404, path);
});

test("the page posts only for the trash, images and recordings, and publishes nothing", async () => {
  const { routes, extension, start } = await gallery({} as Parameters<Plugin>[0], {});
  assert.ok(Object.keys(routes ?? {}).every((route) => /^GET \/gallery(\/|$)/.test(route)));
  assert.deepEqual([extension, start], [undefined, undefined]);
  const script = ["app.js", "model.js", "renders.js"]
    .map((name) => readFileSync(join(FOLDER, name), "utf8"))
    .join("\n");
  const posted = [...script.matchAll(/\bpost\("([^"]+)"/g)].map(([, path]) => path);
  assert.deepEqual(posted.sort(), [
    "/library/delete",
    "/podcasts/record",
    "/renders",
    "/renders/cancel",
    "/speech/tts",
    "/workspace/trash",
  ]);
});

test("the files page stays as it is next to the gallery", async (t) => {
  const { get, save } = await fixture(t);
  const id = await save("Notes", "markdown", "# Hello");
  assert.equal(await (await get("/files")).text(), await (await get("/library/ui")).text());
  assert.match(await (await get(`/library/view?id=${id}`)).text(), /<h1>Hello<\/h1>/);
});

// ---- The page ----

async function browse(t: TestContext, plugins?: Record<string, Plugin>) {
  const files = await fixture(t, plugins);
  const server: Server = await serve(0, files.app.fetch);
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
  const posts: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (line) => {
    if (/Content Security Policy/i.test(line.text())) errors.push(line.text());
  });
  page.on("request", (request) => {
    if (request.method() === "POST") posts.push(new URL(request.url()).pathname);
  });
  const open = (path: string) => page.goto(origin + path);
  const card = (title: string) => page.locator("#cards .card", { hasText: title });
  const kept = () => page.evaluate(() => sessionStorage.getItem("zorro:draft"));
  return { ...files, card, errors, kept, open, origin, page, posts };
}

test("the owner browses, searches and switches the layout", inBrowser, async (t) => {
  const { card, errors, open, origin, page, posts, save, upload, write } = await browse(t);
  await save("Garden plan", "markdown", "Plant the rhubarb early.");
  await upload("Kite.png", png);
  await write("shows/episode.mp3", new Uint8Array([0x49, 0x44, 0x33, 0, 1, 2]));
  await write("shows/notes.txt", "Remember the intro.");

  await open("/gallery");
  for (const title of ["Garden plan", "Kite", "Trip to Oslo", "episode.mp3"]) await card(title).waitFor();
  await card("Garden plan").locator(".excerpt", { hasText: "rhubarb" }).waitFor();
  assert.equal(await card("Trip to Oslo").locator("a").getAttribute("href"), "/spaces?id=s1");

  const nav = page.locator("#library");
  await nav.getByRole("link", { name: "Podcasts" }).click();
  await card("episode.mp3").waitFor();
  assert.equal(await page.locator("#cards .card").count(), 1);
  assert.equal(page.url(), `${origin}/gallery?view=podcasts`);

  await nav.getByRole("link", { name: "Documents" }).click();
  await page.getByRole("searchbox").fill("rhubarb");
  await card("Garden plan").waitFor();
  await page.getByRole("searchbox").fill("nothing like it");
  await page.getByText("Nothing matches.").waitFor();

  await nav.getByRole("link", { name: "System files" }).click();
  await card("shows").locator("a").click();
  await card("notes.txt").locator("a").click();
  await page.locator("#stage pre", { hasText: "Remember the intro." }).waitFor();
  await page.goBack();
  await card("notes.txt").waitFor();

  await page.getByRole("button", { name: "List", exact: true }).click();
  await page.locator("#cards.list").waitFor();
  await page.reload();
  await page.locator("#cards.list").waitFor();
  assert.deepEqual(posts, [], "Looking around changed something");
  assert.deepEqual(errors, []);
});

/** Has a page at /spaces too, so that the rail shows the spaces. */
const withSpaces: Plugin = () => ({
  routes: { "GET /spaces": () => new Response("Spaces", { headers: { "content-type": "text/plain" } }) },
});
/** Something at the address of the network of people, which Zorro no longer has. The rail must not lead there. */
const withNetwork: Plugin = () => ({
  routes: { "GET /network": () => new Response("Network", { headers: { "content-type": "text/plain" } }) },
});
const networkLinks = (page: Page) => page.locator('a[href^="/network"]').count();

test("the gallery has the rail of the chat, with its spaces, shortcuts and place", inBrowser, async (t) => {
  const { card, errors, open, origin, page, save } = await browse(t, {
    neighbours,
    library,
    workspace,
    withSpaces,
    withNetwork,
  });
  await save("Garden plan", "text", "Rhubarb");
  await open("/gallery?view=documents");
  const items = page.locator("#rail .item:visible");
  await page.locator("#rail").getByRole("link", { name: "Trip to Oslo" }).waitFor();
  // Until the server has said what it has, the rail shows everything.
  await page.locator('#rail a[href="/desk#feed"]').waitFor({ state: "hidden" });
  await page.locator('#rail a[href="/desk#goals"]').waitFor({ state: "hidden" });
  const labels = await items.evaluateAll((all) => all.map((item) => item.getAttribute("aria-label")));
  assert.deepEqual(labels, [
    "Zorro",
    "Chat",
    "Search",
    "Library",
    "Trip to Oslo",
    "Add a space",
    "Settings",
    "Shortcuts",
  ]);
  assert.equal(await networkLinks(page), 0);
  assert.equal(await page.locator("#rail > a:not(.item)").count(), 0, "the plain links are gone");
  assert.equal(await page.locator("#rail .avatar img").count(), 1);

  // A view and a file are both in the library.
  const here = page.locator("#rail [aria-current]");
  assert.equal(await here.getAttribute("aria-label"), "Library");
  await card("Garden plan").locator("a").click();
  await page.locator("#title", { hasText: "Garden plan" }).waitFor();
  assert.equal(await here.getAttribute("aria-label"), "Library");
  await usable(page);

  // The dialog's Escape is its own: the file stays open.
  const address = page.url();
  await page.locator("#rail").getByRole("button", { name: "Shortcuts" }).click();
  const shortcuts = page.getByRole("dialog", { name: "Shortcuts" });
  await shortcuts.getByRole("button", { name: /^Search/ }).waitFor();
  assert.equal(await shortcuts.count(), 1);
  await page.keyboard.press("Escape");
  await shortcuts.waitFor({ state: "hidden" });
  assert.equal(page.url(), address);

  // One press is one step in the history, and the page is not loaded again.
  const steps = await page.evaluate(() => {
    document.body.dataset.same = "yes";
    return history.length;
  });
  await page.locator("#rail").getByRole("link", { name: "Library" }).click();
  await page.waitForURL(`${origin}/gallery`);
  const after = await page.evaluate(() => [history.length, document.body.dataset.same]);
  assert.deepEqual(after, [steps + 1, "yes"]);

  await page.locator("#rail").getByRole("button", { name: "Search" }).click();
  await page.waitForURL(`${origin}/`);
  assert.equal(await page.evaluate(() => sessionStorage.getItem("zorro:search")), "open");
  assert.deepEqual(errors, []);
});

test("the search in the gallery's rail opens the one of the chat, once", inBrowser, async (t) => {
  const { errors, open, page } = await browse(t, { library });
  await open("/gallery");
  await page.locator("#rail .avatar img").waitFor();
  // The chat itself has no server part here, so what it says about that does not count.
  assert.deepEqual(errors, []);
  await page.locator("#rail").getByRole("button", { name: "Search" }).click();
  const search = page.getByRole("dialog", { name: "Search" });
  await search.waitFor();
  await page.keyboard.press("Escape");
  await search.waitFor({ state: "hidden" });
  await page.reload();
  await page.locator("#rail .avatar img").waitFor();
  assert.equal(await search.isVisible(), false);
});

test("on a phone the shared rail lies along the bottom, and everything fits", inBrowser, async (t) => {
  const { card, errors, open, page } = await browse(t, { neighbours, library, workspace, withNetwork });
  await page.setViewportSize(PHONE);
  await open("/gallery");
  await page.locator("#rail .avatar img").waitFor();
  await card("Trip to Oslo").waitFor();
  assert.equal(await networkLinks(page), 0);
  const box = (await page.locator("#rail").boundingBox())!;
  assert.ok(Math.abs(box.y + box.height - PHONE.height) <= 1, "it ends where the window ends");
  assert.ok(box.width <= PHONE.width && box.height < 80, `${box.width} by ${box.height}`);
  await page.locator("#library").getByRole("link", { name: "Images" }).click();
  await page.locator("#heading", { hasText: "Images" }).waitFor();
  await usable(page);
  assert.deepEqual(errors, []);
});

test("without the web client plain links lead to the other plugins", inBrowser, async (t) => {
  withoutClient(t);
  const { card, errors, open, page, save } = await browse(t, { library, withNetwork });
  await save("Garden plan", "text", "Rhubarb");
  await open("/gallery");
  await card("Garden plan").waitFor();
  for (const path of ["/spaces", "/preferences"])
    await page.locator(`#rail a[href="${path}"]`).waitFor({ state: "hidden" });
  assert.equal(await networkLinks(page), 0);
  assert.deepEqual(await page.locator("#rail a:visible").allTextContents(), ["Library", "Files"]);
  await usable(page);
  await page.setViewportSize(PHONE);
  await usable(page);
  await page.locator("#rail").getByRole("link", { name: "Files" }).click();
  await page.waitForURL("**/files");
  assert.deepEqual(errors, []);
});

test("an address with an id opens the reader for Markdown, PDF and pictures", inBrowser, async (t) => {
  const { errors, open, page, save, upload } = await browse(t);
  const note = await save("Garden plan", "markdown", "# Rhubarb\n\nPlant it early.");
  const pdf = await save("Printed plan", "pdf", "# Rhubarb\n\nPlant it early.");
  const first = await upload("First.png", png);
  await upload("Second.png", png);

  await open(`/gallery?id=${note}`);
  await page.frameLocator("#stage iframe").getByRole("heading", { name: "Rhubarb" }).waitFor();
  await open(`/gallery?id=${pdf}`);
  await page.getByRole("img", { name: "Page 1 of 1" }).waitFor();

  await open(`/gallery?view=images&id=${first}`);
  const title = page.locator("#title");
  await title.filter({ hasText: "First" }).waitFor();
  await page.locator("#strip a").nth(1).waitFor();
  await page.keyboard.press("ArrowRight");
  await title.filter({ hasText: "Second" }).waitFor();
  await page.getByRole("button", { name: "Next image" }).click();
  await title.filter({ hasText: "First" }).waitFor();
  await page.getByRole("link", { name: "← Back" }).click();
  await page.locator("#cards .card").nth(1).waitFor();

  await open("/gallery?id=000000000000");
  await title.filter({ hasText: "Not available" }).waitFor();
  assert.equal(await page.locator("#actions").isVisible(), false);
  assert.deepEqual(errors, []);
});

test("creating and editing only write a draft for the chat", inBrowser, async (t) => {
  const { errors, kept, open, origin, page, posts, upload } = await browse(t);
  const kite = await upload("Kite.png", png);

  await open("/gallery?view=images");
  await page.getByRole("button", { name: "New image" }).click();
  const go = page.locator("#continue");
  assert.equal(await go.isDisabled(), true);
  await page.getByRole("textbox", { name: "Description" }).fill("A red kite");
  await page.locator("#bubble", { hasText: "Draft, not sent" }).waitFor();
  // An unfinished draft survives a reload.
  await page.reload();
  await page.getByRole("button", { name: "New image" }).click();
  await page.locator("#draftText", { hasText: "A red kite" }).waitFor();
  await go.click();
  await page.waitForURL(`${origin}/`);
  assert.match((await kept()) ?? "", /^Create an image\.\n\nA red kite/);

  await open(`/gallery?id=${kite}`);
  await page.getByRole("button", { name: "Edit with Zorro" }).click();
  await page.getByRole("textbox", { name: "Description" }).fill("Make it blue");
  await go.click();
  await page.waitForURL(`${origin}/`);
  assert.match((await kept()) ?? "", new RegExp(`library id ${kite}\\)\\.\\n\\nMake it blue`));

  await open("/gallery?view=podcasts");
  await page.getByRole("button", { name: "New podcast" }).click();
  const prepare = page.locator("#podcastGo");
  assert.equal(await prepare.isDisabled(), true);
  await page.getByLabel("Topic").fill("Garden birds");
  assert.equal(await prepare.isDisabled(), true);
  await page.getByLabel("How often").selectOption("weekly");
  assert.equal(await prepare.isDisabled(), false);
  // Neither plugin is there, which does not keep the owner from asking.
  const voice = page.locator("#voice", { hasText: "the speech plugin is switched off" });
  await voice.filter({ hasText: "the schedule plugin is switched off" }).waitFor();
  assert.equal(await prepare.textContent(), "Prepare episode", "without Tasks the chat takes it");
  await page.getByLabel("Topic").fill("  ");
  assert.equal(await prepare.isDisabled(), true);

  // A script of the owner's own does need the voice service.
  await page.getByRole("button", { name: "I have a script" }).click();
  await page.locator("#scriptState", { hasText: "the speech plugin is switched off" }).waitFor();
  await page.locator("#scriptText").fill("Hello there.");
  for (const id of ["#record", "#sample"]) assert.equal(await page.locator(id).isDisabled(), true, id);
  await page.getByRole("button", { name: "Zorro writes it" }).click();

  await page.getByLabel("Topic").fill("Garden birds");
  assert.deepEqual(posts, [], "Something was sent before the button was pressed");
  await prepare.click();
  await page.waitForURL(`${origin}/`);
  assert.match(
    (await kept()) ?? "",
    /^Make a podcast about: Garden birds\n\nMake a new episode every week\./,
  );

  assert.deepEqual(posts, [], "A draft was sent somewhere");
  assert.deepEqual(errors, []);
});

test("selected files go to the trash after a question", inBrowser, async (t) => {
  const { card, errors, get, open, page, posts, save, write } = await browse(t);
  await save("Old plan", "text", "Old");
  await save("New plan", "text", "New");
  await write("old.png", png);

  await open("/gallery");
  await card("old.png").waitFor();
  await page.getByRole("button", { name: "Select", exact: true }).click();
  await page.getByRole("checkbox", { name: "Select Old plan" }).check();
  await card("old.png").locator("a").click();
  await page.getByText("2 selected").waitFor();
  const trash = page.locator("#trashPicked");
  await trash.click();
  await page.locator("#confirm").getByRole("button", { name: "Cancel" }).click();
  assert.deepEqual(posts, []);
  await trash.click();
  await page.locator("#confirmGo").click();
  await page.getByText("Moved to the trash.").waitFor();
  await card("Old plan").waitFor({ state: "detached" });
  assert.deepEqual(posts, ["/library/delete", "/workspace/trash"]);
  const { items } = await (await get("/library")).json();
  assert.deepEqual(titles(items), ["New plan"]);
  assert.deepEqual((await (await get("/workspace/list")).json()).entries, []);
  assert.deepEqual(errors, []);
});

test("without the other plugins the page says what is missing", inBrowser, async (t) => {
  const { errors, open, page } = await browse(t, {});
  await open("/gallery?view=spaces");
  await page.getByText("Spaces are not available.").waitFor();
  await open("/gallery?view=system");
  await page.getByText("The workspace is not available.").waitFor();
  await open("/gallery");
  await page.getByText("Nothing here yet.").waitFor();
  assert.deepEqual(errors, []);
});
