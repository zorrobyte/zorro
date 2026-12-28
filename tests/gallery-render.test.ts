/**
 * Images made and edited from the gallery: what the page works out, how it follows requests, and the whole way through
 * the real library and render plugins in the installed Chrome. Friday is a stand-in on a local port. Like in
 * gallery.test.ts, the browser tests are skipped without macOS, Google Chrome or playwright-core.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { createCanvas } from "@napi-rs/canvas";
import gallery from "../plugins/gallery/index.ts";
import library from "../plugins/library/index.ts";
import render from "../plugins/render/index.ts";
import workspace from "../plugins/workspace/index.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";
import { serve } from "../src/server.ts";
import { PHONE, usable } from "./fixtures/ui-smoke.ts";

// The page's own module. The address is computed, because plain JavaScript has no types to check against.
const logic = await import(new URL("../plugins/gallery/renders.js", import.meta.url).href);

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

type View = { id: string; status: string; title?: string; result?: { id: string } };
const view = (id: string, status: string, extra: object = {}): View => ({ id, status, ...extra });

// ---- Logic ----

test("a direct request holds the words, a known size and the library id of the image to edit", () => {
  const body = (draft: object) => logic.renderBody({ medium: "image", description: " A kite ", ...draft });
  assert.deepEqual(body({}), { prompt: "A kite" });
  assert.deepEqual(body({ shape: "landscape" }), { prompt: "A kite", width: 1344, height: 768 });
  assert.deepEqual(body({ shape: "constructor" }), { prompt: "A kite" });
  assert.equal(body({ description: "  " }), undefined);
  assert.equal(body({ medium: "video" }), undefined);

  const target = { source: "library", kind: "images", id: "0123456789ab", title: "Boat" };
  // The copy keeps the shape of the original, whatever was chosen for a new image.
  assert.deepEqual(body({ target, shape: "square" }), {
    prompt: "A kite",
    image: "0123456789ab",
    title: "Boat (edited)",
  });
  assert.equal(body({ target: { ...target, source: "workspace" } }), undefined);
  assert.equal(body({ target: { ...target, kind: "videos" } }), undefined);

  const ids = new Set(Array.from({ length: 50 }, () => logic.newRequestId()));
  assert.equal(ids.size, 50);
  for (const id of ids) assert.match(id as string, /^gallery:[0-9a-f]{32}$/);
});

test("an image counts as made only when the library has it", () => {
  const says = (render: object, kept?: string) => logic.describeRender(render, kept);
  for (const status of ["waiting", "queued", "running", "paused", "something new"]) {
    assert.match(says({ status }).text, /^Not made yet\./, status);
    assert.equal(logic.isOpen({ status }), true, status);
  }
  for (const status of ["uncertain", "cancelling"]) assert.equal(logic.isOpen({ status }), true, status);
  for (const status of ["done", "failed", "cancelled"]) assert.equal(logic.isOpen({ status }), false, status);
  assert.match(says({ status: "waiting", trouble: "Friday is away." }).text, /Friday is away\.$/);

  const done = { status: "done", result: { id: "0123456789ab" } };
  assert.deepEqual(says(done, "yes"), { text: "Made, and in the library.", bad: false });
  for (const kept of ["checking", "no", "unknown", undefined])
    assert.match(says(done, kept).text, /^Reported as made/, kept);
  assert.equal(says({ status: "done" }, "yes").bad, true);
  assert.deepEqual(says({ status: "failed", error: "It broke." }), {
    text: "Not made. It broke.",
    bad: true,
  });
});

test("what is still open is always listed, with only the last few that ended", () => {
  const all = [
    view("a", "done"),
    view("b", "failed"),
    view("c", "cancelled"),
    view("d", "done"),
    view("e", "queued"),
  ];
  assert.deepEqual(
    logic.recentRenders(all).map(({ id }: View) => id),
    ["a", "b", "c", "e"],
  );
});

test("the direct way is offered only where it works, and otherwise says why", () => {
  const image = { medium: "image" };
  const on = { status: "ready", enabled: true, friday: { reachable: true, comfy: true } };
  const off = { status: "ready", enabled: false, problem: "It is switched off." };
  const way = (draft: object, state: object) => logic.directWay(draft, state);
  assert.equal(way(image, on).possible, true);
  assert.equal(way({ medium: "video" }, on).possible, false);
  assert.equal(way({ ...image, target: { source: "library" } }, on).possible, true);
  assert.match(way({ ...image, target: { source: "workspace" } }, on).text, /Only images in the library/);
  assert.match(way(image, off).text, /It is switched off\..*until you send it/);
  assert.equal(way(image, off).possible, false);
  for (const status of ["loading", "off"])
    assert.equal(way(image, { status, enabled: false }).possible, false);
  assert.match(way(image, { ...on, friday: { reachable: false } }).text, /will wait for it/);

  assert.equal(logic.setupOf(on), undefined);
  assert.equal(logic.setupOf({ status: "failed", enabled: false }), undefined);
  assert.match(logic.setupOf(off).config, /render:\n {4}enabled: true\n {4}tokenEnv: \w+$/);
  assert.ok(logic.setupOf({ status: "off", enabled: false }).steps.length > 1);
  assert.match(logic.setupOf(off, true).steps[0], /library plugin/);
});

/** A server for `watchRenders` whose answers a test sets. */
function watched(t: TestContext) {
  const server = {
    renders: [] as View[],
    fail: undefined as (Error & { absent?: boolean }) | undefined,
    reads: 0,
    posts: [] as [string, unknown][],
    visible: true,
    changes: 0,
  };
  const watch = logic.watchRenders({
    read: async () => {
      server.reads++;
      if (server.fail) throw server.fail;
      return { enabled: true, renders: structuredClone(server.renders) };
    },
    post: async (path: string, body: { id?: string }) => {
      server.posts.push([path, body]);
      if (server.fail) throw server.fail;
      const known = server.renders.find(({ id }) => id === body.id);
      if (known) known.status = "cancelling";
      else server.renders.unshift(view("new", "waiting"));
      return Response.json({ render: known ?? server.renders[0] });
    },
    changed: () => server.changes++,
    delay: 5,
    visible: () => server.visible,
  });
  t.after(() => watch.stop());
  const until = async (check: () => unknown) => {
    for (let i = 0; i < 300; i++) {
      if (check()) return;
      await delay(5);
    }
    assert.fail(`Not in time: ${JSON.stringify([server, watch.state()])}`);
  };
  return { server, until, watch };
}

test("requests are followed until the last one has ended, and while the page is visible", async (t) => {
  const { server, until, watch } = watched(t);
  await watch.refresh();
  await delay(40);
  assert.equal(server.reads, 1, "nothing is open, so nothing is followed");

  assert.equal((await watch.start({ prompt: "A kite" })).id, "new");
  assert.equal(watch.state().renders[0].status, "waiting");
  server.renders[0]!.status = "running";
  await until(() => watch.state().renders[0].status === "running");
  const { changes } = server;
  const { reads } = server;
  await until(() => server.reads > reads + 2);
  assert.equal(server.changes, changes, "the same answer changes nothing");

  server.visible = false;
  await delay(40);
  const hidden = server.reads;
  await delay(40);
  assert.equal(server.reads, hidden);
  server.visible = true;
  await watch.refresh();
  assert.equal((await watch.cancel("new")).status, "cancelling");
  assert.deepEqual(server.posts.at(-1), ["/renders/cancel", { id: "new" }]);
  server.renders[0]!.status = "cancelled";
  await until(() => watch.state().renders[0].status === "cancelled");
  await delay(20);
  const ended = server.reads;
  await delay(40);
  assert.equal(server.reads, ended);
});

test("after a failure the last known requests stay, and a missing plugin is no failure", async (t) => {
  const { server, until, watch } = watched(t);
  server.renders = [view("a", "running")];
  await watch.refresh();
  server.fail = new Error("Couldn’t reach Zorro.");
  await until(() => watch.state().status === "failed");
  assert.deepEqual(watch.state().renders, [view("a", "running")]);
  assert.equal(watch.state().error, "Couldn’t reach Zorro.");
  await assert.rejects(watch.start({ prompt: "A kite" }), /reach Zorro/);
  server.fail = undefined;
  await until(() => watch.state().status === "ready");

  server.fail = Object.assign(new Error("Not found"), { absent: true });
  await watch.refresh();
  assert.deepEqual([watch.state().status, watch.state().renders], ["off", []]);
});

// ---- The page, with the real plugins ----

const TOKEN_ENV = "ZORRO_GALLERY_RENDER_TEST_TOKEN";
const TOKEN = "gallery-test-token";
type Job = {
  id: string;
  kind: string;
  status: string;
  params: { prompt: string; out: string; width: number; height: number; image?: string };
  outputs: { file?: string };
};

function png(width: number, height: number, color = "#c33") {
  const canvas = createCanvas(width, height);
  const context = canvas.getContext("2d");
  context.fillStyle = color;
  context.fillRect(0, 0, width, height);
  return new Uint8Array(canvas.toBuffer("image/png"));
}

function addressOf(server: Server) {
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}

/** The job API of friday-media. Jobs move only when a test moves them. */
async function fakeFriday(t: TestContext) {
  const jobs: Job[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const send = (body: unknown, status = 200) =>
      response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (request.url === "/health")
      return send({ ok: true, comfy: { ok: true }, queue: { paused: false, queued: 0 } });
    if (request.headers.authorization !== `Bearer ${TOKEN}`) return send({ error: "unauthorized" }, 401);
    if (request.method === "POST") {
      const { kind, params } = JSON.parse(Buffer.concat(chunks).toString());
      const job: Job = { id: crypto.randomUUID(), kind, params, status: "queued", outputs: {} };
      jobs.push(job);
      return send({ job }, 202);
    }
    if (request.url === "/v1/jobs") return send({ jobs });
    const job = jobs.find(({ id }) => request.url === `/v1/jobs/${id}`);
    if (!job) return send({ error: "no such job" }, 404);
    if (request.method === "DELETE") {
      job.status = "cancelled";
      return send({ cancelled: true });
    }
    return send({ job });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return {
    jobs,
    url: addressOf(server),
    finish(job: Job) {
      writeFileSync(job.params.out, png(job.params.width, job.params.height));
      job.outputs.file = job.params.out;
      job.status = "done";
    },
  };
}

/** Stands in for the chat page, which is not part of the gallery. */
const chat: Plugin = () => ({
  routes: {
    "GET /": () =>
      new Response("<!doctype html><title>Chat</title>", { headers: { "content-type": "text/html" } }),
  },
});

async function browse(t: TestContext, enabled = true) {
  const before = process.env[TOKEN_ENV];
  process.env[TOKEN_ENV] = TOKEN;
  t.after(() => {
    if (before === undefined) delete process.env[TOKEN_ENV];
    else process.env[TOKEN_ENV] = before;
  });
  const friday = await fakeFriday(t);
  const home = mkdtempSync(join(tmpdir(), "zorro-gallery-render-"));
  const faux = fauxProvider();
  // The outcome of each request is told to the chat, which answers.
  faux.setResponses(Array.from({ length: 20 }, () => fauxAssistantMessage("All right.")));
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
    plugins: { render: { enabled, url: friday.url, tokenEnv: TOKEN_ENV, pollSeconds: 0.02 } },
  };
  const app = await openZorro({
    config,
    home,
    models,
    persona: "test",
    plugins: { chat, gallery, library, render, workspace },
  });
  t.after(async () => {
    await app.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const server = await serve(0, app.fetch);
  const origin = addressOf(server);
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
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const page = await context.newPage();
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

  const read = async (path: string) => (await app.fetch(new Request(`http://localhost${path}`))).json();
  const post = async (path: string, body: BodyInit) => {
    const response = await app.fetch(new Request(`http://localhost${path}`, { method: "POST", body }));
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  return {
    context,
    errors,
    friday,
    origin,
    page,
    post,
    posts,
    card: (title: string) => page.locator("#cards .card", { hasText: title }),
    description: page.getByRole("textbox", { name: "Description" }),
    items: async (): Promise<{ id: string; title: string }[]> => (await read("/library")).items,
    makeNow: page.locator("#makeNow"),
    open: (path: string) => page.goto(origin + path),
    /** The request made in the composer, once it says this. */
    started: (text: string) => page.locator("#startedList li", { hasText: text }),
    upload: async (name: string, color?: string): Promise<string> =>
      (await post(`/library/upload?name=${name}`, png(64, 48, color))).item.id,
  };
}

test("one press makes one image, which counts only once the library has it", inBrowser, async (t) => {
  const f = await browse(t);
  const { card, description, errors, friday, makeNow, page, posts, started } = f;
  await f.open("/gallery?view=images");
  await page.getByRole("button", { name: "New image" }).click();
  await makeNow.waitFor();
  assert.equal(await makeNow.isDisabled(), true);
  assert.equal(await page.locator("#setup").isVisible(), false);
  await description.fill("A red kite");
  await page.locator("#shape").selectOption("landscape");
  assert.deepEqual(posts, [], "writing asks for nothing");
  await makeNow.dblclick();

  await started("Not made yet. In the queue").waitFor();
  assert.deepEqual(posts, ["/renders"]);
  assert.equal(friday.jobs.length, 1);
  const [job] = friday.jobs;
  assert.deepEqual([job!.kind, job!.params.prompt], ["image.generate", "A red kite"]);
  assert.deepEqual([job!.params.width, job!.params.height], [1344, 768]);
  assert.equal(await description.inputValue(), "");
  await page.locator("#jobsTitle", { hasText: "1 not finished" }).waitFor();
  assert.equal(await page.locator("#cards .card").count(), 0);
  assert.equal(await page.getByRole("link", { name: "Open image" }).count(), 0);

  job!.status = "running";
  await started("Not made yet. The image service is working on it.").waitFor();
  friday.finish(job!);
  await started("Made, and in the library.").waitFor();
  // The list was read again by itself.
  await card("A red kite").waitFor();
  const [item] = await f.items();
  await started(`library id ${item!.id}`).waitFor();

  await page.locator("#startedList").getByRole("link", { name: "Open image" }).click();
  await page.locator("#title", { hasText: "A red kite" }).waitFor();
  assert.equal(page.url(), `${f.origin}/gallery?view=images&id=${item!.id}`);

  await f.post("/library/delete", JSON.stringify({ id: item!.id }));
  await f.open("/gallery?view=images");
  await page.locator("#jobsTitle").click();
  await page.locator("#jobList li", { hasText: "it is not in the library now" }).waitFor();
  assert.deepEqual(errors, []);
});

test("asking again after a lost answer finds the same request", inBrowser, async (t) => {
  const f = await browse(t);
  const { description, errors, friday, makeNow, page, posts, started } = f;
  let lost = false;
  await page.route("**/renders", async (route) => {
    if (route.request().method() !== "POST" || lost) return route.continue();
    lost = true;
    await route.fetch();
    await route.abort();
  });
  await f.open("/gallery?view=images");
  await page.getByRole("button", { name: "New image" }).click();
  await description.fill("A red kite");
  await makeNow.click();
  await page.locator("#makeProblem", { hasText: "pressing again won’t make a second image" }).waitFor();
  assert.equal(await description.inputValue(), "A red kite");

  // The words and the name of the request also survive a reload.
  await page.reload();
  await page.getByRole("button", { name: "New image" }).click();
  await makeNow.click();
  await started("In the queue").waitFor();
  assert.deepEqual(posts, ["/renders", "/renders"]);
  assert.equal(friday.jobs.length, 1);
  assert.equal(await page.locator("#jobList li").count(), 1);

  friday.jobs[0]!.status = "failed";
  await started("Not made. Friday could not make it.").waitFor();
  assert.deepEqual(await f.items(), []);
  assert.deepEqual(errors, []);
});

test("an edit keeps its words, names its source and can be cancelled", inBrowser, async (t) => {
  const f = await browse(t);
  const { description, errors, friday, makeNow, page, posts, started } = f;
  const first = await f.upload("First.png");
  const second = await f.upload("Second.png", "#36c");
  await f.open(`/gallery?view=images&id=${first}`);
  await page.locator("#strip a").nth(1).waitFor();
  await page.getByRole("button", { name: "Edit with Zorro" }).click();
  await description.fill("Make it blue");

  const target = (title: string) => page.locator("#target", { hasText: title }).waitFor();
  await page.getByRole("button", { name: "Next image" }).click();
  await target("Second");
  assert.equal(await description.inputValue(), "Make it blue");
  await page.locator(`#strip a[aria-current][href*="${second}"]`).waitFor();
  await description.fill("Add a boat");
  await page.getByRole("button", { name: "Next image" }).click();
  await target("First");
  assert.equal(await description.inputValue(), "Make it blue", "each picture has its own words");

  await makeNow.click();
  await started("In the queue").waitFor();
  const [job] = friday.jobs;
  assert.deepEqual([job!.kind, job!.params.prompt], ["image.edit", "Make it blue"]);
  assert.ok(job!.params.image);
  await started(`Edited from “First” (library id ${first})`).waitFor();

  await page.locator("#startedList").getByRole("button", { name: "Cancel First (edited)" }).click();
  // "Being cancelled" is not enough.
  await page.locator("#startedList p", { hasText: /^Cancelled\.$/ }).waitFor();
  assert.equal(job!.status, "cancelled");
  assert.deepEqual(posts, ["/renders", "/renders/cancel"]);
  assert.equal((await f.items()).length, 2);

  await page.getByRole("button", { name: "Next image" }).click();
  await target("Second");
  assert.equal(await description.inputValue(), "Add a boat");
  assert.deepEqual(errors, []);
});

test("a picture is copied, and goes to the trash after the question", inBrowser, async (t) => {
  const f = await browse(t);
  const { errors, page, posts } = f;
  await f.context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: f.origin });
  const id = await f.upload("Kite.png");
  await f.open(`/gallery?view=images&id=${id}`);
  await page.getByRole("button", { name: "Copy image" }).click();
  await page.locator("#note", { hasText: "Copied “Kite”." }).waitFor();
  const copied = await page.evaluate(async () => {
    const [item] = await navigator.clipboard.read();
    const { width, height } = await createImageBitmap(await item!.getType("image/png"));
    return [width, height];
  });
  assert.deepEqual(copied, [64, 48]);

  const [download] = await Promise.all([page.waitForEvent("download"), page.locator("#download").click()]);
  assert.equal(download.suggestedFilename(), "Kite.png");

  await page.locator("#trash").click();
  await page.locator("#confirm").getByRole("button", { name: "Cancel" }).click();
  assert.deepEqual(posts, []);
  await page.locator("#trash").click();
  await page.locator("#confirmGo").click();
  await page.getByText("Moved to the trash.").waitFor();
  assert.deepEqual(posts, ["/library/delete"]);
  assert.deepEqual(await f.items(), []);
  assert.deepEqual(errors, []);
});

test("with rendering off, the chat and the steps to switch it on remain", inBrowser, async (t) => {
  const f = await browse(t, false);
  const { description, errors, friday, makeNow, page, posts } = f;
  await f.open("/gallery?view=images");
  await page.getByRole("button", { name: "New image" }).click();
  await page.locator("#direct", { hasText: "Image rendering is switched off." }).waitFor();
  await page.locator("#setup summary").click();
  await page.locator("#setupConfig", { hasText: "tokenEnv: FRIDAY_INTERNAL_TOKEN" }).waitFor();
  await description.fill("A red kite");
  assert.equal(await makeNow.isVisible(), false);
  await page.locator("#continue").click();
  await page.waitForURL(`${f.origin}/`);
  const draft = await page.evaluate(() => sessionStorage.getItem("zorro:draft"));
  assert.match(draft ?? "", /^Create an image\.\n\nA red kite/);
  assert.deepEqual([posts, friday.jobs], [[], []]);
  assert.deepEqual(errors, []);
});

test("on a phone an image can be made with the keyboard, and everything fits", inBrowser, async (t) => {
  const f = await browse(t);
  const { description, errors, friday, makeNow, page, started } = f;
  await page.setViewportSize(PHONE);
  await f.open("/gallery?view=images");
  await page.getByRole("button", { name: "New image" }).press("Enter");
  await makeNow.waitFor();
  await page.keyboard.type("A red kite");
  assert.equal(await description.inputValue(), "A red kite");
  await page.keyboard.press("Tab");
  await page.locator("#shape:focus").waitFor();
  await page.keyboard.press("Tab");
  await page.locator("#makeNow:focus").waitFor();
  await page.keyboard.press("Enter");
  await started("In the queue").waitFor();
  await page.locator("#started:focus").waitFor();
  await usable(page, "#composer");

  await page.getByRole("button", { name: "Close draft" }).click();
  await page.locator("#jobList").getByRole("button", { name: "Cancel A red kite" }).waitFor();
  await usable(page);
  friday.finish(friday.jobs[0]!);
  await page.locator("#jobList").getByRole("link", { name: "Open image" }).click();
  await page.locator("#title", { hasText: "A red kite" }).waitFor();
  await usable(page);
  assert.deepEqual(errors, []);
});
