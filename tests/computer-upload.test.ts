/** Files the owner gives a page while in control of the browser: who may, when, and that each goes out once. */
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  type AssistantMessage,
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import type { Browser, BrowserEvents, OpenBrowser } from "../plugins/computer/browser.ts";
import type { OwnerFile } from "../plugins/computer/files.ts";
import { createComputerPlugin } from "../plugins/computer/index.ts";
import { MAX_UPLOAD, type Offer } from "../plugins/computer/uploads.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";

type App = Awaited<ReturnType<typeof openZorro>>;
type Status = {
  control: string;
  pending?: { id: string };
  log: { kind: string; summary: string; status: string; site?: string }[];
};

const FORM = "https://forms.example.com/apply?step=2";
const SECRET = "the owner's own words";

/** A browser in memory whose page has one file field. `given` lists the files that reached it. */
function fakeBrowser() {
  const given: OwnerFile[] = [];
  const page = {
    url: FORM,
    outcome: "given" as "given" | "uncertain",
    /** Happens after the owner has agreed and before the page would get the file. */
    meanwhile: async () => {},
  };
  let events: BrowserEvents | undefined;
  let searches = 0;
  const unexpected = async (): Promise<never> => assert.fail("The test does not use this");
  const browser: Browser = {
    url: () => page.url,
    title: async () => "Form",
    navigate: unexpected,
    inspect: async () => ({ url: page.url, title: "", text: "", targets: [], more: false, captcha: false }),
    target: async () => undefined,
    click: unexpected,
    type: unexpected,
    download: unexpected,
    screenshot: async () => Buffer.from("picture"),
    input: async () => {},
    files: {
      find: async () => ({ ref: `f${++searches}`, url: page.url, label: "Your CV", accept: ".pdf" }),
      give: async (ref, file, current) => {
        await page.meanwhile();
        if (ref !== `f${searches}` || !current()) throw new Error("The page changed");
        given.push(file);
        return page.outcome;
      },
    },
    importCookies: unexpected,
    notes: () => [],
    save: async () => {},
    close: async () => {},
  };
  const open: OpenBrowser = async (_settings, given) => {
    events = given;
    return browser;
  };
  return { browser, given, page, open, crash: () => events!.closed() };
}

async function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "zorro-upload-"));
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  const chat: AssistantMessage[] = [];
  const worker: AssistantMessage[] = [];
  const requests: string[] = [];
  const answer = (...args: unknown[]) => {
    const text = JSON.stringify(args[0]);
    requests.push(text);
    const replies = text.includes('"browser_navigate"') ? worker : chat;
    return replies.shift() ?? fauxAssistantMessage("Nothing more.");
  };
  faux.setResponses(Array.from({ length: 50 }, () => answer));
  const config: Config = {
    owner: "Owner",
    timezone: "UTC",
    port: 7800,
    model: `${model.provider}/${model.id}`,
    thinking: "off",
    providers: {},
    plugins: { computer: { enabled: true, executable: "/opt/chromium/chrome" } },
  };
  const fake = fakeBrowser();
  const plugins = { computer: createComputerPlugin(fake.open) };
  const app = await openZorro({ config, home, models, persona: "test", plugins });
  t.after(async () => {
    await app.close();
    rmSync(home, { recursive: true, force: true });
  });
  return { ...fake, app, home, chat, worker, requests };
}

const post = (app: App, path: string, body: unknown = {}) =>
  app.fetch(
    new Request(`http://localhost/computer/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
const stateOf = async (app: App): Promise<Status> =>
  (await app.fetch(new Request("http://localhost/computer/state"))).json();
const take = async (app: App) => assert.equal((await post(app, "control", { to: "owner" })).status, 200);

async function start(app: App): Promise<Offer> {
  const response = await post(app, "upload/start");
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return body.upload;
}
const file = (content: string | Buffer = SECRET, name = "my cv.pdf") => ({
  name,
  type: "application/pdf",
  data: Buffer.from(content).toString("base64"),
});
const send = (app: App, { id }: Offer, chosen: object = file()) =>
  post(app, "upload/send", { id, ...chosen });
const uploads = async (app: App) =>
  (await stateOf(app)).log.filter(({ summary }) => summary === "You gave the page a file");

test("the owner is shown the site and the field, and the page gets the file once", {
  timeout: 20_000,
}, async (t) => {
  const { app, home, given, requests } = await fixture(t);
  await take(app);
  const offer = await start(app);
  assert.deepEqual(
    { ...offer, id: "" },
    {
      id: "",
      site: "https://forms.example.com",
      url: FORM,
      label: "Your CV",
      accept: ".pdf",
      maxBytes: MAX_UPLOAD,
    },
  );
  // Asking gives nothing away yet.
  assert.deepEqual(given, []);
  assert.deepEqual(await uploads(app), []);

  const answers = await Promise.all([send(app, offer), send(app, offer)]);
  assert.deepEqual(answers.map(({ status }) => status).sort(), [200, 409]);
  const accepted = answers.find(({ status }) => status === 200)!;
  assert.deepEqual(await accepted.json(), { ok: true, outcome: "given" });
  assert.deepEqual(given, [file()]);
  assert.equal((await send(app, offer)).status, 409);
  assert.equal(given.length, 1);

  const [entry, ...others] = await uploads(app);
  assert.deepEqual([entry?.kind, entry?.status, entry?.site], ["owner", "done", offer.site]);
  assert.deepEqual(others, []);
  // Nothing of the file stays behind, and no model hears of it.
  assert.doesNotMatch(JSON.stringify(await stateOf(app)), /my cv/);
  assert.deepEqual(requests, []);
  for (const entry of readdirSync(home, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const stored = readFileSync(join(entry.parentPath, entry.name));
    for (const trace of [SECRET, file().data, "my cv"])
      assert.equal(stored.includes(trace), false, `${entry.name} contains ${trace}`);
  }
});

test("only the owner in control can upload, and the model has no tool for it", {
  timeout: 20_000,
}, async (t) => {
  const { app, browser, given, chat, worker, requests } = await fixture(t);
  assert.equal((await post(app, "upload/start")).status, 409);
  assert.equal((await post(app, "upload/send", { id: "x", ...file() })).status, 409);
  chat.push(
    fauxAssistantMessage(fauxToolCall("browser_task", { task: "Apply." }), { stopReason: "toolUse" }),
    fauxAssistantMessage("On it."),
  );
  worker.push(fauxAssistantMessage("Done."));
  const { main, ctx, message } = app.zorro;
  await (await main.submit(message("Apply", "owner"), ctx)).wait(ctx);
  for (let i = 0; i < 500 && !requests.some((text) => text.includes('"browser_navigate"')); i++)
    await delay(10);
  assert.ok(requests.some((text) => text.includes('"browser_navigate"')));
  assert.ok(!requests.some((text) => /browser_upload|upload\/s/.test(text)));

  // A browser that cannot do it says so.
  await take(app);
  delete browser.files;
  assert.equal((await post(app, "upload/start")).status, 409);
  assert.deepEqual(given, []);
});

test("a cancelled upload is over", { timeout: 20_000 }, async (t) => {
  const { app, given } = await fixture(t);
  await take(app);
  const offer = await start(app);
  assert.equal((await post(app, "upload/cancel", { id: "other" })).status, 409);
  assert.equal((await post(app, "upload/cancel")).status, 409);
  assert.equal((await post(app, "upload/cancel", { id: offer.id })).status, 200);
  assert.equal((await post(app, "upload/cancel", { id: offer.id })).status, 409);
  assert.equal((await send(app, offer)).status, 409);

  // Asking again replaces what was open.
  const first = await start(app);
  const second = await start(app);
  assert.equal((await send(app, first)).status, 409);
  assert.deepEqual(given, []);
  assert.equal((await send(app, second)).status, 200);
  assert.equal(given.length, 1);
});

test("an upload ends when the page is used, control changes or the browser stops", {
  timeout: 20_000,
}, async (t) => {
  const { app, given, crash } = await fixture(t);
  await take(app);
  const used = await start(app);
  assert.equal((await post(app, "input", { type: "key", key: "Enter" })).status, 200);
  assert.equal((await send(app, used)).status, 409);

  const returned = await start(app);
  await post(app, "control", { to: "zorro" });
  assert.equal((await send(app, returned)).status, 409);
  await take(app);
  assert.equal((await send(app, returned)).status, 409);

  const stopped = await start(app);
  crash();
  assert.equal((await send(app, stopped)).status, 409);
  assert.deepEqual(given, []);
  assert.deepEqual(await uploads(app), []);
});

test("an upload ends with the task it was started in", { timeout: 20_000 }, async (t) => {
  const { app, given, chat, worker } = await fixture(t);
  chat.push(
    fauxAssistantMessage(fauxToolCall("browser_task", { task: "Apply." }), { stopReason: "toolUse" }),
    fauxAssistantMessage("On it."),
  );
  worker.push(
    fauxAssistantMessage(fauxToolCall("browser_navigate", { url: FORM, why: "To apply" }), {
      stopReason: "toolUse",
    }),
  );
  const { main, ctx, message } = app.zorro;
  await (await main.submit(message("Apply", "owner"), ctx)).wait(ctx);
  for (let i = 0; i < 500 && !(await stateOf(app)).pending; i++) await delay(10);
  assert.ok((await stateOf(app)).pending);
  await take(app);
  const offer = await start(app);
  assert.equal((await post(app, "stop")).status, 200);
  assert.equal((await stateOf(app)).control, "owner");
  assert.equal((await send(app, offer)).status, 409);
  assert.deepEqual(given, []);
});

test("the last check is made right before the page gets the file", { timeout: 20_000 }, async (t) => {
  const { app, given, page } = await fixture(t);
  await take(app);
  const offer = await start(app);
  page.meanwhile = async () => {
    await post(app, "control", { to: "zorro" });
  };
  assert.equal((await send(app, offer)).status, 409);
  assert.deepEqual(given, []);
  assert.deepEqual(
    (await uploads(app)).map(({ status }) => status),
    ["failed"],
  );
});

test("files that are too large, empty or damaged are refused, and another can be chosen", {
  timeout: 20_000,
}, async (t) => {
  const { app, given } = await fixture(t);
  await take(app);
  const offer = await start(app);
  const large = await send(app, offer, file(Buffer.alloc(MAX_UPLOAD + 1)));
  assert.equal(large.status, 409);
  assert.match((await large.json()).error, /larger than 2 MB/);
  assert.equal((await send(app, offer, file(Buffer.alloc(2 * MAX_UPLOAD)))).status, 400);
  for (const wrong of [
    file(""),
    { ...file(), data: "not base64!" },
    { ...file(), data: 5 },
    { ...file(), name: "" },
    {},
  ])
    assert.equal((await send(app, offer, wrong)).status, 409, JSON.stringify(wrong));
  assert.deepEqual(given, []);

  const largest = { ...file(Buffer.alloc(MAX_UPLOAD, "a"), "../../a.pdf"), type: "text/html\r\nx: y" };
  assert.equal((await send(app, offer, largest)).status, 200);
  // The path is gone from the name, and a type that is none is not passed on.
  assert.deepEqual(given, [{ name: "-..-a.pdf", type: "application/octet-stream", data: largest.data }]);
});

test("a page that does not answer may have the file, and is not given it again", {
  timeout: 20_000,
}, async (t) => {
  const { app, given, page } = await fixture(t);
  await take(app);
  page.outcome = "uncertain";
  const offer = await start(app);
  assert.deepEqual(await (await send(app, offer)).json(), { ok: true, outcome: "uncertain" });
  assert.equal((await uploads(app))[0]?.status, "uncertain");
  assert.equal((await send(app, offer)).status, 409);
  assert.equal(given.length, 1);
});

test("files go only to a website", { timeout: 20_000 }, async (t) => {
  const { app, page } = await fixture(t);
  await take(app);
  page.url = "about:blank";
  assert.equal((await post(app, "upload/start")).status, 409);
});
