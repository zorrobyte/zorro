/**
 * Podcasts from the gallery: what the page works out, and the whole way in the installed Chrome with the real library.
 * The voice service, the podcast routes and the Tasks page are stand-ins. Like in gallery.test.ts, the browser tests
 * are skipped without macOS, Google Chrome or playwright-core. Nothing leaves this computer.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import gallery from "../plugins/gallery/index.ts";
import library from "../plugins/library/index.ts";
import { SPOKEN_RATE, toWav } from "../plugins/speech/wav.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";
import { serve } from "../src/server.ts";
import { usable } from "./fixtures/ui-smoke.ts";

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

// ---- Logic ----

/** Stands in for the browser window. */
function fakePage() {
  const stored: Record<string, string> = { "zorro:draft": "Waiting" };
  const visited: string[] = [];
  return {
    stored,
    visited,
    sessionStorage: {
      setItem(key: string, value: string) {
        stored[key] = value;
      },
    },
    location: { assign: (to: string) => visited.push(to) },
  };
}

test("a repeating podcast goes to Tasks with its topic in storage only", () => {
  for (const cadence of ["daily", "weekly"]) {
    const page = fakePage();
    model.handOffPodcast({ topic: " Garden \n birds & bees ", cadence, schedule: true }, page);
    assert.deepEqual(page.visited, [`/tasks?draft=podcast&frequency=${cadence}`]);
    // The message that waits for the chat is another draft, and stays.
    assert.deepEqual(page.stored, {
      "zorro:draft": "Waiting",
      "zorro:podcast-draft": "Garden birds & bees",
    });
  }
});

test("one episode goes to the chat, and so does a repeating one without the Tasks page", () => {
  const once = fakePage();
  model.handOffPodcast({ topic: "Garden birds", cadence: "once", schedule: true }, once);
  assert.deepEqual(once.visited, ["/"]);
  assert.match(once.stored["zorro:draft"]!, /^Make a podcast about: Garden birds\n\nMake one episode\./);
  assert.match(once.stored["zorro:draft"]!, /speech_narrate/);
  assert.equal(once.stored["zorro:podcast-draft"], undefined);

  const alone = fakePage();
  model.handOffPodcast({ topic: "Garden birds", cadence: "daily", schedule: false }, alone);
  assert.deepEqual(alone.visited, ["/"]);
  assert.match(alone.stored["zorro:draft"]!, /every day/);

  assert.equal(model.podcastStep({ cadence: "once", schedule: true }).button, "Prepare episode");
  assert.equal(model.podcastStep({ cadence: "weekly", schedule: true }).button, "Review schedule");
  assert.equal(model.podcastStep({ cadence: "weekly", schedule: false }).button, "Prepare episode");
});

test("an unfinished request goes nowhere, and neither does one that cannot be kept", () => {
  const page = fakePage();
  for (const wanted of [
    { topic: "", cadence: "daily" },
    { topic: "Birds", cadence: "" },
    { topic: "Birds", cadence: "constructor" },
    { topic: "x".repeat(model.MAX_TOPIC + 1), cadence: "weekly" },
  ])
    model.handOffPodcast(wanted, page);
  assert.deepEqual([page.visited, page.stored], [[], { "zorro:draft": "Waiting" }]);

  const full = {
    ...page,
    sessionStorage: {
      setItem() {
        throw new Error("full");
      },
    },
  };
  assert.throws(
    () => model.handOffPodcast({ topic: "Birds", cadence: "daily" }, full),
    /couldn’t keep the topic/,
  );
  assert.deepEqual(page.visited, []);
});

test("a script is sent word for word, with a title from its first words", () => {
  const text = "  Hello there.\n\nThis is #1.  ";
  assert.deepEqual(model.scriptBody({ text }), { title: "Hello there. This is #1.", text });
  assert.deepEqual(model.scriptBody({ title: " My  show ", text, voice: "af_heart", speed: "0.8" }), {
    title: "My show",
    text,
    voice: "af_heart",
    speed: 0.8,
  });
  assert.equal(model.scriptBody({ title: "Empty", text: " \n " }), undefined);
  assert.equal(model.scriptBody({ text: "x".repeat(model.MAX_SCRIPT + 1) }), undefined);
  assert.equal(model.scriptBody({ title: "x".repeat(151), text }), undefined);
  const long = model.scriptBody({ text: "seven77 ".repeat(100) });
  assert.match(long.title, /^(seven77 )+seven77$/);
  assert.ok(long.title.length <= 60);
});

test("a sample is the start of the script, cut between words", () => {
  assert.equal(model.sampleBody({ text: "  " }), undefined);
  assert.deepEqual(model.sampleBody({ text: " Short. ", voice: "af_heart" }), {
    text: "Short.",
    voice: "af_heart",
  });
  const { text } = model.sampleBody({ text: "word ".repeat(200) });
  assert.match(text, /^(word )+word$/);
  assert.ok(text.length <= 200);
  // Nor is an emoji cut in two.
  assert.equal(model.sampleBody({ text: `a${"🐦".repeat(200)}` }).text.isWellFormed(), true);
});

test("the script form says whether recording can work, and how to set it up", () => {
  assert.match(model.scriptNote({}), /^Checking/);
  assert.match(model.scriptNote({ script: { ready: true } }), /ready to record/);
  assert.match(
    model.scriptNote({ script: { ready: false }, speech: null }),
    /speech plugin is switched off.*plugins\.speech\.url/,
  );
  assert.match(
    model.scriptNote({
      script: { ready: false },
      speech: { enabled: false, ready: false, detail: "Speech is not set up." },
    }),
    /Speech is not set up\. .*tokenEnv/,
  );
  const speech = { enabled: true, ready: true, detail: "" };
  assert.match(
    model.scriptNote({ script: { ready: false, reason: "The library is off." }, speech }),
    /can’t be recorded now\. The library is off\./,
  );
});

test("the page posts only where the owner pressed a button for it", () => {
  const folder = join(import.meta.dirname, "../plugins/gallery");
  const script = ["app.js", "model.js", "renders.js"]
    .map((name) => readFileSync(join(folder, name), "utf8"))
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

// ---- The page ----

/** Half a second of silence in the format of the voice service. */
function sound() {
  const wav = toWav(new Uint8Array(SPOKEN_RATE));
  const view = new DataView(wav.buffer);
  view.setUint32(24, SPOKEN_RATE, true);
  view.setUint32(28, SPOKEN_RATE * 2, true);
  return wav;
}

type Recorded = { requestId: string; title: string; text: string; voice?: string; speed?: number };

/** Stands in for the voice service and the podcast routes. What it records is kept by the real library. */
function studio() {
  const recorded: Recorded[] = [];
  const samples: unknown[] = [];
  const plugin: Plugin = (zorro) => ({
    routes: {
      "GET /speech/status": () => Response.json({ enabled: true, ready: true, detail: "Ready." }),
      "GET /speech/voices": () =>
        Response.json({ enabled: true, voices: [{ id: "af_heart", name: "Heart", lang: "en" }] }),
      "POST /speech/tts": async (request) => {
        samples.push(await request.json());
        return new Response(sound(), { headers: { "content-type": "audio/wav" } });
      },
      "GET /podcasts/status": () => Response.json({ ready: true }),
      "POST /podcasts/record": async (request) => {
        const body = (await request.json()) as Recorded;
        recorded.push(body);
        const { title, requestId } = body;
        const recordings = zorro.services.recordings!;
        const recording =
          (await recordings.check({ title, requestId })) ??
          (await recordings.save({ title, requestId, bytes: Buffer.from(sound()) }));
        return Response.json({ recording });
      },
    },
  });
  return { plugin, recorded, samples };
}

const html = (title: string) => () =>
  new Response(`<!doctype html><title>${title}</title><p>${title}</p>`, {
    headers: { "content-type": "text/html" },
  });
const chat: Plugin = () => ({ routes: { "GET /": html("Chat") } });
const tasks: Plugin = () => ({ routes: { "GET /tasks": html("Tasks") } });

async function browse(t: TestContext, plugins: Record<string, Plugin>) {
  const home = mkdtempSync(join(tmpdir(), "zorro-gallery-podcast-"));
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
  const app = await openZorro({
    config,
    home,
    models,
    persona: "test",
    plugins: { chat, gallery, library, ...plugins },
  });
  t.after(async () => {
    await app.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const server: Server = await serve(0, app.fetch);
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
  // The narrowest phone that has to work.
  const page = await browser.newPage({ viewport: { width: 375, height: 667 } });
  page.setDefaultTimeout(15_000);
  const errors: string[] = [];
  const posts: string[] = [];
  const addresses: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (line) => {
    if (/Content Security Policy/i.test(line.text())) errors.push(line.text());
  });
  page.on("request", (request) => {
    addresses.push(request.url());
    if (request.method() === "POST") posts.push(new URL(request.url()).pathname);
  });
  return {
    addresses,
    errors,
    origin,
    page,
    posts,
    dialog: page.getByRole("dialog", { name: "New podcast" }),
    items: async (): Promise<{ id: string; title: string }[]> =>
      (await (await app.fetch(new Request("http://localhost/library"))).json()).items,
    /** Opens the dialog from the list of podcasts. */
    start: async () => {
      await page.goto(`${origin}/gallery?view=podcasts`);
      await page.getByRole("button", { name: "New podcast" }).click();
    },
    stored: (key: string) => page.evaluate((name) => sessionStorage.getItem(name), key),
  };
}

test("a daily podcast is reviewed in Tasks, and nothing is made on the way", inBrowser, async (t) => {
  const f = await browse(t, { studio: studio().plugin, tasks });
  const { addresses, dialog, errors, origin, page, posts } = f;
  await f.start();
  await page.locator("#topic:focus").waitFor();
  await page.evaluate(() => sessionStorage.setItem("zorro:draft", "Waiting"));
  const go = page.locator("#podcastGo");
  await page.getByLabel("Topic").fill("Garden birds");
  await page.getByLabel("How often").selectOption("once");
  assert.equal(await go.textContent(), "Prepare episode");
  await page.getByLabel("How often").selectOption("daily");
  assert.equal(await go.textContent(), "Review schedule");
  await page.locator("#voice", { hasText: "ready to record" }).waitFor();
  await usable(page, "#podcast");

  // Leaving the dialog leaves nothing behind.
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.equal(await f.stored("zorro:podcast-draft"), null);

  await page.getByRole("button", { name: "New podcast" }).click();
  assert.equal(await go.isDisabled(), true);
  await page.getByLabel("Topic").fill("Garden birds");
  await page.getByLabel("How often").selectOption("daily");
  await go.click();
  await page.waitForURL(`${origin}/tasks?draft=podcast&frequency=daily`);
  assert.equal(await f.stored("zorro:podcast-draft"), "Garden birds");
  assert.equal(await f.stored("zorro:draft"), "Waiting");
  assert.deepEqual(posts, []);
  assert.deepEqual(
    addresses.filter((address) => /garden|birds/i.test(address)),
    [],
  );
  assert.deepEqual(errors, []);
});

test("one episode waits in the chat, unsent", inBrowser, async (t) => {
  const f = await browse(t, { studio: studio().plugin, tasks });
  const { errors, origin, page, posts } = f;
  await f.start();
  await page.getByLabel("Topic").fill("Garden birds");
  await page.getByLabel("How often").selectOption("once");
  await page.getByRole("button", { name: "Prepare episode" }).click();
  await page.waitForURL(`${origin}/`);
  assert.match((await f.stored("zorro:draft")) ?? "", /^Make a podcast about: Garden birds\n\nMake one/);
  assert.equal(await f.stored("zorro:podcast-draft"), null);
  assert.deepEqual(posts, []);
  assert.deepEqual(errors, []);
});

test("a script is heard, recorded word for word and played from the library", inBrowser, async (t) => {
  const { plugin, recorded, samples } = studio();
  const f = await browse(t, { studio: plugin });
  const { errors, page, posts } = f;
  await f.start();
  await page.getByRole("button", { name: "I have a script" }).click();
  assert.equal(await page.getByLabel("Topic").isVisible(), false);
  const record = page.locator("#record");
  await page.locator("#scriptState", { hasText: "ready to record" }).waitFor();
  assert.equal(await record.isDisabled(), true);
  const text = "Hello there.\nThis is my own script. ";
  await page.locator("#scriptText").fill(text);
  await page.locator("#scriptVoice").selectOption("af_heart");
  await page.locator("#scriptSpeed").selectOption("1.2");
  await usable(page, "#podcast");
  assert.deepEqual(posts, [], "writing asks for nothing");

  await page.locator("#sample").click();
  const sample = page.locator("#sampleSound audio");
  await sample.waitFor();
  assert.deepEqual(samples, [{ text: text.trim(), voice: "af_heart", speed: 1.2 }]);
  assert.equal(await sample.evaluate((audio: HTMLAudioElement) => audio.paused), true);
  assert.deepEqual(await f.items(), [], "a sample is not kept");
  await usable(page, "#podcast");
  // Another voice is another sound.
  await page.locator("#scriptVoice").selectOption("");
  await sample.waitFor({ state: "detached" });

  await record.click();
  await page.locator("#recorded:focus", { hasText: "in your library" }).waitFor();
  assert.deepEqual(posts, ["/speech/tts", "/podcasts/record"]);
  const [{ requestId, ...sent }] = recorded as [Recorded];
  assert.match(requestId, /^gallery:[0-9a-f]{32}$/);
  assert.deepEqual(sent, { title: "Hello there. This is my own script.", text, speed: 1.2 });
  assert.equal(await page.locator("#scriptText").inputValue(), "");
  const [item] = await f.items();
  assert.equal(item!.title, sent.title);

  await page.getByRole("link", { name: /^Play “Hello there/ }).click();
  await page.waitForURL(`${f.origin}/gallery?view=podcasts&id=${item!.id}`);
  const player = page.locator("#stage audio");
  await player.waitFor();
  const length = await player.evaluate(
    (audio: HTMLAudioElement) =>
      new Promise<number>((resolve, reject) => {
        if (audio.readyState) return resolve(audio.duration);
        audio.addEventListener("loadedmetadata", () => resolve(audio.duration));
        audio.addEventListener("error", () => reject(new Error("The recording does not play")));
      }),
  );
  assert.ok(Math.abs(length - 0.5) < 0.05, `${length} seconds`);
  assert.deepEqual(errors, []);
});

test("recording again after a lost answer finds the same recording", inBrowser, async (t) => {
  const { plugin, recorded } = studio();
  const f = await browse(t, { studio: plugin });
  const { errors, page } = f;
  let lost = false;
  await page.route("**/podcasts/record", async (route) => {
    if (lost) return route.continue();
    lost = true;
    await route.fetch();
    await route.abort();
  });
  await f.start();
  await page.getByRole("button", { name: "I have a script" }).click();
  await page.locator("#scriptText").fill("Hello there.");
  await page.locator("#scriptVoice").selectOption("af_heart");
  await page.locator("#record").click();
  await page.locator("#scriptProblem", { hasText: "won’t make a second recording" }).waitFor();
  assert.equal(await page.locator("#recorded").isVisible(), false);

  // The words, the voice and the name of the request also survive a reload.
  await f.start();
  await page.getByRole("button", { name: "I have a script" }).click();
  assert.equal(await page.locator("#scriptText").inputValue(), "Hello there.");
  await page.locator("#record").click();
  await page.locator("#recorded", { hasText: "in your library" }).waitFor();
  assert.equal(recorded.length, 2);
  assert.deepEqual(recorded[0], recorded[1]);
  assert.equal((await f.items()).length, 1);
  assert.deepEqual(errors, []);
});

test("without a voice service the dialog shows the setup, and records nothing", inBrowser, async (t) => {
  const f = await browse(t, {});
  const { errors, page, posts } = f;
  await f.start();
  await page.locator("#voice.notice", { hasText: "plugins.speech.url" }).waitFor();
  await usable(page, "#podcast");
  await page.getByRole("button", { name: "I have a script" }).click();
  await page.locator("#scriptState.notice", { hasText: "plugins.speech.url" }).waitFor();
  await page.locator("#scriptText").fill("Hello there.");
  assert.equal(await page.locator("#record").isDisabled(), true);
  assert.equal(await page.locator("#sample").isDisabled(), true);
  await usable(page, "#podcast");
  assert.deepEqual([posts, await f.items()], [[], []]);
  assert.deepEqual(errors, []);
});
