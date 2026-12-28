/**
 * The search dialog on the real chat and desk pages, in the installed Chrome, with canned answers from a small server.
 * Without macOS, Google Chrome or playwright-core the browser tests are skipped.
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { clientRoutes } from "../app/assets.ts";

const ROOT = join(import.meta.dirname, "..");
const script = readFileSync(join(ROOT, "app/public/finder.js"), "utf8");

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
const options = { skip, timeout: 60_000 };

const MINUTE = 60_000;
const before = (minutes: number) => Date.now() - minutes * MINUTE - 5_000;

/** What the server says at a path: data, a response, or a function of the address that gives either. */
type Answers = Record<string, unknown>;

const chat = (id: string, title: string, minutes: number, text: string, more: object = {}) => ({
  id,
  title,
  pinned: false,
  archived: false,
  busy: false,
  unread: 0,
  last: { role: "zorro", text, at: before(minutes) },
  ...more,
});
const chats = {
  "/threads": {
    threads: [
      chat("main", "Main chat", 3 * 60, "See you tomorrow."),
      chat("7", "Island trip", 5, "Which ferry?", {
        last: { role: "owner", text: "Which ferry?", at: before(5) },
      }),
      chat("8", "Old ferry plans", 1, "Done.", { archived: true }),
    ],
  },
  "/search": {
    results: [
      {
        thread: "7",
        title: "Island trip",
        id: "42",
        role: "zorro",
        at: before(6),
        text: "The ferry at noon.",
      },
    ],
    more: false,
  },
  "/history": {
    messages: [{ id: "42", role: "zorro", text: "The ferry at noon.", at: before(6) }],
    older: false,
    newer: false,
    marks: { deleted: [], hidden: [], reactions: {}, checks: {} },
  },
};
const goals = {
  "/goals": {
    goals: [
      {
        id: "g 1",
        title: "Learn to sail",
        status: "active",
        next: "Take the ferry to the school",
        notes: [],
      },
      { id: "g2", title: "Read more", status: "active", notes: [] },
    ],
  },
};
const files = {
  "/library/search": {
    items: [
      {
        id: "0123456789ab",
        title: "Ferry times",
        type: "pdf",
        at: before(3 * 24 * 60),
        snippet: "noon and six",
      },
    ],
  },
  "/gallery": {},
};
const spaces = {
  "/spaces/list": {
    spaces: [
      { id: "s1", title: "Ferry tracker", icon: "⛴️", updatedAt: before(15 * 24 * 60) },
      { id: "s2", title: "Recipes", icon: "🍲", updatedAt: before(1) },
    ],
  },
  "/spaces": {},
};
const everything: Answers = { ...chats, ...goals, ...files, ...spaces };

/** Opens a page of the app. A path without an answer is served by no plugin. */
async function open(t: TestContext, path: string, answers: Answers = everything) {
  const pages = clientRoutes();
  /** Every GET for data, and those the page gave up on before they were answered. */
  const asked: string[] = [];
  const cancelled: string[] = [];
  const respond = async (method: string, url: URL): Promise<Response> => {
    const has = Object.hasOwn(answers, url.pathname);
    const page = pages[`GET ${url.pathname}`];
    if (method === "HEAD") return new Response(null, { status: has || page ? 200 : 404 });
    if (url.pathname === "/finder.js")
      return new Response(script, { headers: { "content-type": "text/javascript; charset=utf-8" } });
    if (method === "GET" && page) {
      const response = page();
      if (!response.headers.get("content-type")?.startsWith("text/html")) return response;
      const html = await response.text();
      // The pages load the script themselves once the shell is in place.
      const loads = html.includes("/finder.js") ? "" : '<script src="/finder.js" defer></script>';
      return new Response(html + loads, { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    if (method !== "GET" || !has) return new Response("Not found", { status: 404 });
    asked.push(url.pathname + url.search);
    const answer = answers[url.pathname];
    const value: unknown = typeof answer === "function" ? await answer(url) : answer;
    return value instanceof Response ? value : Response.json(value);
  };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/events") {
      const history = { type: "history", ...chats["/history"] };
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify(history)}\n\n`);
      return;
    }
    response.on("close", () => {
      if (!response.writableFinished) cancelled.push(url.pathname + url.search);
    });
    const { status, headers, body } = await respond(request.method ?? "GET", url).then(async (answer) => ({
      status: answer.status,
      headers: Object.fromEntries(answer.headers),
      body: Buffer.from(await answer.arrayBuffer()),
    }));
    if (!response.destroyed) response.writeHead(status, headers).end(body);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;

  const browser = await playwright!.chromium.launch({ executablePath: chrome, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(origin + path);
  await page.waitForFunction("typeof window.zorroSearch === 'function'");

  const dialog = page.getByRole("dialog", { name: "Search", exact: true });
  const field = page.getByRole("combobox", { name: "Search everything" });
  const hits = page.getByRole("option");
  return {
    asked,
    cancelled,
    dialog,
    errors,
    field,
    hits,
    origin,
    page,
    status: page.locator("zorro-finder #status"),
    selected: page.locator('zorro-finder [role="option"][aria-selected="true"]'),
    show: async () => {
      await page.evaluate("window.zorroSearch()");
      await dialog.waitFor();
    },
    /** Types a search and waits for its hits, not those of the search before it. */
    search: async (query: string) => {
      await field.fill(query);
      await page.locator("zorro-finder h2", { hasText: "Results" }).waitFor();
      await page.locator('zorro-finder #hits:not([aria-busy="true"])').waitFor();
    },
    kinds: () => hits.evaluateAll((all) => all.map((hit) => hit.getAttribute("data-kind"))),
    links: () => hits.evaluateAll((all) => all.map((hit) => hit.getAttribute("href"))),
  };
}

test("the shortcut opens recent chats on both pages, and gives the focus back", options, async (t) => {
  for (const path of ["/", "/desk"])
    await t.test(path, async (t) => {
      const { dialog, errors, field, hits, links, page } = await open(t, path);
      const start = path === "/" ? page.locator("#text") : page.locator('a[href="/"]').first();
      await start.focus();
      await page.keyboard.press("ControlOrMeta+k");
      await dialog.waitFor();
      await hits.first().waitFor();
      assert.equal(await field.evaluate((input) => input.matches(":focus")), true);

      // Newest first, without the archived one.
      assert.deepEqual(await links(), ["/#thread/7", "/#thread/main"]);
      const [first, second] = await hits.allTextContents();
      assert.match(first!, /Island trip.*You: Which ferry\?.*Chat.*5m ago/s);
      assert.match(second!, /Main chat.*See you tomorrow\..*Chat.*3h ago/s);

      const box = await dialog.boundingBox();
      assert.ok(box);
      assert.ok(Math.abs(box.x + box.width / 2 - 640) < 2, "centered across");
      assert.ok(Math.abs(box.y + box.height / 2 - 400) < 2, "centered down");

      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      assert.equal(await start.evaluate((element) => element === document.activeElement), true);
      await page.keyboard.press("ControlOrMeta+k");
      await dialog.waitFor();
      await page.keyboard.press("ControlOrMeta+k");
      await dialog.waitFor({ state: "hidden" });
      assert.deepEqual(errors, []);
    });
});

test("one search finds every kind, each with its badge and address", options, async (t) => {
  const { errors, field, hits, page, search, show, status } = await open(t, "/desk");
  await show();
  await page.waitForFunction(
    "document.querySelector('zorro-finder').shadowRoot.querySelector('input').placeholder !== 'Search'",
  );
  assert.equal(await field.getAttribute("placeholder"), "Search chats, goals, files, and spaces");
  await search("ferry");
  const found = await hits.evaluateAll((all) =>
    all.map((hit) => [hit.querySelector(".badge")?.textContent, hit.getAttribute("href")]),
  );
  // Names that start with the word, then names that hold it, then mentions; newest first within each.
  assert.deepEqual(found, [
    ["File", "/gallery?id=0123456789ab"],
    ["Space", "/spaces?id=s1"],
    ["Chat", "/#thread/8"],
    ["Message", "/#thread/7/message/42"],
    ["Goal", "/desk#goals?goal=g%201"],
  ]);
  const texts = await hits.allTextContents();
  assert.match(texts[0]!, /Ferry times.*noon and six.*3d ago/s);
  assert.match(texts[1]!, /⛴️.*Ferry tracker.*2w ago/s);
  assert.match(texts[3]!, /Zorro in Island trip.*The ferry at noon\./s);
  assert.match(texts[4]!, /Learn to sail.*Take the ferry to the school/s);
  assert.equal(await hits.first().locator("mark").first().textContent(), "Ferry");
  assert.equal(await status.textContent(), "5 results");
  assert.deepEqual(errors, []);
});

test("the arrow keys choose and Enter opens, for a chat on the page that is open", options, async (t) => {
  const { dialog, errors, field, hits, origin, page, search, selected, show } = await open(t, "/");
  await show();
  await search("ferry");
  const choice = () => selected.getAttribute("href");
  const announced = async () => {
    assert.equal(await field.getAttribute("aria-activedescendant"), await selected.getAttribute("id"));
    assert.equal(await selected.count(), 1);
  };
  assert.equal(await choice(), "/gallery?id=0123456789ab");
  await announced();
  await page.keyboard.press("ArrowUp");
  assert.equal(await choice(), "/desk#goals?goal=g%201");
  await announced();
  await page.keyboard.press("ArrowDown");
  assert.equal(await choice(), "/gallery?id=0123456789ab");
  for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowDown");
  assert.equal(await choice(), "/#thread/7/message/42");
  assert.equal(await field.evaluate((input) => input.matches(":focus")), true, "typing can go on");

  await page.evaluate("window.stayed = true");
  await page.keyboard.press("Enter");
  await page.waitForURL(`${origin}/#thread/7/message/42`);
  await dialog.waitFor({ state: "hidden" });
  await page.locator("#log .found", { hasText: "The ferry at noon." }).waitFor();
  assert.equal(await page.evaluate("window.stayed"), true, "the page was not loaded again");

  // The address stays the same, and the page still has to hear about it.
  await page.evaluate("window.heard = 0; window.addEventListener('hashchange', () => window.heard++)");
  await show();
  await search("ferry");
  await hits.locator("text=The ferry at noon.").click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(await page.evaluate("window.heard"), 1);
  assert.deepEqual(errors, []);
});

test("goals, files and spaces open at their own address", options, async (t) => {
  const { hits, origin, page, search, show } = await open(t, "/");
  for (const [name, address] of [
    ["Ferry times", "/gallery?id=0123456789ab"],
    ["Ferry tracker", "/spaces?id=s1"],
    ["Learn to sail", "/desk#goals?goal=g%201"],
  ] as const) {
    await page.goto(`${origin}/`);
    await page.waitForFunction("typeof window.zorroSearch === 'function'");
    await show();
    await search("ferry");
    await hits.filter({ hasText: name }).click();
    await page.waitForURL(origin + address);
  }
});

test("Enter right after typing waits for the hits of that search", options, async (t) => {
  const { field, hits, origin, page, show } = await open(t, "/desk");
  await show();
  await hits.first().waitFor();
  await field.fill("tracker");
  await page.keyboard.press("Enter");
  await page.waitForURL(`${origin}/spaces?id=s1`);
});

test("typing asks once, and a newer search cancels the one under way", options, async (t) => {
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  const { asked, cancelled, errors, field, hits, page, show } = await open(t, "/desk", {
    ...chats,
    "/search": async (url: URL) => {
      const query = url.searchParams.get("q");
      if (query === "slow") await release.promise;
      const hit = { thread: "7", title: "Island trip", id: "1", role: "owner", at: before(1) };
      return { results: [{ ...hit, text: `About ${query}` }], more: false };
    },
  });
  const searches = (paths = asked) => paths.filter((path) => path.startsWith("/search"));
  await show();
  await field.pressSequentially("slow", { delay: 15 });
  for (let i = 0; i < 200 && !searches().length; i++) await sleep(10);
  assert.deepEqual(searches(), ["/search?q=slow"]);

  await field.fill("quick");
  await hits.getByText("About quick").waitFor();
  assert.deepEqual(searches(), ["/search?q=slow", "/search?q=quick"]);
  for (let i = 0; i < 200 && !searches(cancelled).length; i++) await sleep(10);
  assert.deepEqual(searches(cancelled), ["/search?q=slow"]);
  release.resolve();
  await sleep(100);
  assert.equal(await hits.getByText("About slow").count(), 0);

  // Closing drops a search that has not started.
  await field.fill("never");
  await page.keyboard.press("Escape");
  await sleep(400);
  assert.equal(searches().length, 2);
  assert.deepEqual(errors, []);
});

test("sources that are switched off are neither named nor asked", options, async (t) => {
  // The library is on here, but the page its files would open on is not.
  const { "/gallery": _, ...library } = files;
  const answers = { ...chats, ...library };
  const { asked, errors, field, kinds, page, search, show, status } = await open(t, "/desk", answers);
  await show();
  await page.waitForFunction(
    "document.querySelector('zorro-finder').shadowRoot.querySelector('input').placeholder !== 'Search'",
  );
  assert.equal(await field.getAttribute("placeholder"), "Search chats");
  await search("ferry");
  assert.deepEqual(await kinds(), ["chat", "message"]);
  assert.equal(await status.textContent(), "2 results");
  assert.deepEqual(
    asked.filter((path) => /^\/(goals|library|spaces)/.test(path)),
    [],
  );
  assert.deepEqual(errors, []);
});

test("a source that fails is named, and the others still answer", options, async (t) => {
  const down = () => new Response("Unavailable", { status: 503 });
  const answers: Answers = { ...everything, "/goals": down };
  const { hits, kinds, search, show, status } = await open(t, "/desk", answers);
  await show();
  await search("ferry");
  assert.deepEqual(await kinds(), ["file", "space", "chat", "message"]);
  assert.equal(await status.textContent(), "4 results · Couldn’t search goals.");

  for (const path of ["/threads", "/search", "/library/search", "/spaces/list"]) answers[path] = down;
  await search("noon");
  assert.equal(await hits.count(), 0);
  assert.equal(await status.textContent(), "Search didn’t work. Try again.");
});

test("Clear goes back to the recent chats, and the next opening starts empty", options, async (t) => {
  const { dialog, field, hits, links, page, search, show, status } = await open(t, "/desk");
  await show();
  const clear = page.getByRole("button", { name: "Clear search" });
  assert.equal(await clear.isVisible(), false);
  await search("nothing like this");
  // The canned message search answers whatever is asked.
  assert.deepEqual(await links(), ["/#thread/7/message/42", "/gallery?id=0123456789ab"]);
  await clear.click();
  await page.locator("zorro-finder h2", { hasText: "Recent chats" }).waitFor();
  assert.deepEqual(await links(), ["/#thread/7", "/#thread/main"]);
  assert.equal(await field.inputValue(), "");
  assert.equal(await field.evaluate((input) => input.matches(":focus")), true);
  assert.equal(await clear.isVisible(), false);

  await search("ferry");
  await page.mouse.click(5, 5);
  await dialog.waitFor({ state: "hidden" });
  await show();
  await status.getByText("Type to search.").waitFor();
  assert.equal(await field.inputValue(), "");
  assert.equal(await hits.count(), 2);
});

test("what a title or message says is shown as text, and searched for as typed", options, async (t) => {
  const title = "<img src=x onerror='window.broken=true'> (a+b)";
  const { errors, hits, page, search, show } = await open(t, "/desk", {
    ...goals,
    "/goals": { goals: [{ title, status: "done", why: "Because", notes: [] }] },
  });
  await show();
  await search("(a+b)");
  assert.equal(await hits.locator(".title").textContent(), title);
  assert.equal(await hits.locator("img").count(), 0);
  assert.equal(await hits.locator("mark").textContent(), "(a+b)");
  assert.match((await hits.textContent()) ?? "", /Done · Because/);
  // A goal without an id is known by its title.
  assert.equal(await hits.getAttribute("href"), `/desk#goals?goal=${encodeURIComponent(title)}`);
  assert.equal(await page.evaluate("window.broken"), undefined);
  assert.deepEqual(errors, []);
});

test("on a phone the dialog fits the screen", options, async (t) => {
  const { dialog, hits, page, show } = await open(t, "/");
  await page.setViewportSize({ width: 390, height: 844 });
  await show();
  await hits.first().waitFor();
  const box = await dialog.boundingBox();
  assert.ok(box && box.x >= 0 && box.x + box.width <= 390 && box.y >= 0 && box.y + box.height <= 844);
  assert.equal(await page.evaluate("document.documentElement.scrollWidth <= innerWidth"), true);
});

test("the dialog only asks for addresses that a plugin serves", () => {
  const folder = join(ROOT, "plugins");
  const sources = readdirSync(folder, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts"))
    .map((file) => readFileSync(join(folder, file), "utf8"))
    .join("\n");
  const served = new Set(Array.from(sources.matchAll(/"GET (\/[^"]*)"/g), ([, path]) => path!));
  const calls = Array.from(script.matchAll(/read\(["`](\/[^"`?]+)/g), ([, path]) => path!);
  assert.deepEqual([...new Set(calls)].sort(), [
    "/goals",
    "/library/search",
    "/search",
    "/spaces/list",
    "/threads",
  ]);
  // Spaces are a plugin of their own, which not every copy of the project has.
  assert.deepEqual(
    calls.filter((path) => path !== "/spaces/list" && !served.has(path)),
    [],
  );
});
