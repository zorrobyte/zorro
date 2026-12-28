/**
 * The real app in the installed Chrome, signed in through the gateway over HTTPS, for the browser tests.
 *
 * Every test has a home folder, browser profile, access key and certificate of its own. The model is scripted, and
 * nothing may leave this computer. Without macOS, Google Chrome or playwright-core the tests are skipped.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { connect, type Server } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream";
import type { TestContext } from "node:test";
import { createServer as createTlsServer } from "node:tls";
import {
  createModels,
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxProvider,
  type Models,
} from "@earendil-works/pi-ai";
import type { Page } from "playwright-core";
import { gateway } from "../app/gateway.ts";
import { createActionsPlugin } from "../plugins/actions/index.ts";
import { createPreferences } from "../plugins/preferences/index.ts";
import type { Config } from "../src/config.ts";
import { findPlugins, openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";
import { serve } from "../src/server.ts";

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
/** For every test that uses the browser. */
export const options = { skip, timeout: 90_000 };

/** What the model answers to a message that contains the key. The signal aborts when the owner presses Stop. */
export type Script = Record<string, string | ((signal: AbortSignal) => Promise<string>)>;

function portOf(server: Server) {
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return address.port;
}

/**
 * The plugins as they are, except those that would start another program or act on this computer. Memory is the real
 * one: it writes Markdown in the temporary home, and has no model to learn with, since none is configured.
 */
async function isolatedPlugins(config: Config, models: Models): Promise<Record<string, Plugin>> {
  return {
    ...(await findPlugins(config)),
    // Offers the scripted models instead of the configured servers.
    preferences: createPreferences(() => models),
    actions: createActionsPlugin({
      available: () => false,
      execute: async () => {
        throw new Error("Tests do not run actions");
      },
    }),
  };
}

export async function fixture(t: TestContext, script: Script = {}) {
  const undo: (() => unknown)[] = [];
  t.after(async () => {
    for (const step of undo.reverse()) await step();
  });
  const home = mkdtempSync(join(tmpdir(), "zorro-browser-"));
  undo.push(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));

  /** Every address outside this app that the server or a page asked for. */
  const outside: string[] = [];
  const { fetch: realFetch } = globalThis;
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const { href, hostname } = new URL(input instanceof Request ? input.url : input);
    if (hostname === "127.0.0.1") return realFetch(input, init);
    outside.push(href);
    throw new Error("Tests are offline");
  });

  const faux = fauxProvider({
    models: [
      { id: "plain", name: "Plain" },
      { id: "thinker", name: "Thinker", reasoning: true },
    ],
  });
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  /** What the model was sent, request by request, and the id of the model it was sent to. */
  const requests: string[] = [];
  const asked: string[] = [];
  const respond: FauxResponseFactory = async (context, request, _state, { id }) => {
    requests.push(JSON.stringify(context.messages));
    asked.push(id);
    // By content and not by turn, so chats can overlap.
    const question = JSON.stringify(context.messages.findLast((message) => message.role === "user"));
    const reply = Object.entries(script).find(([words]) => question?.includes(words))?.[1];
    if (typeof reply !== "function") return fauxAssistantMessage(reply ?? "Nothing to add.");
    assert.ok(request?.signal, "the model request can be stopped");
    return fauxAssistantMessage(await reply(request.signal));
  };
  faux.setResponses(Array.from({ length: 100 }, () => respond));

  const config: Config = {
    owner: "Owner",
    timezone: "UTC",
    port: 7800,
    model: `${model.provider}/${model.id}`,
    thinking: "off",
    providers: {},
    // No reviews of its own. Notices the owner asked for are still delivered, and looked for every second.
    plugins: { proactive: { settings: { enabled: false }, pollMilliseconds: 1_000 }, web: false },
  };
  const app = await openZorro({
    config,
    home,
    models,
    persona: "test",
    plugins: await isolatedPlugins(config, models),
  });
  undo.push(() => app.close());
  const listen = async (...args: Parameters<typeof serve>) => {
    const server = await serve(...args);
    undo.push(() => {
      server.close();
      server.closeAllConnections();
    });
    return portOf(server);
  };
  const backend = await listen(0, app.fetch);

  // The gateway only signs in over HTTPS, so this stands in for the reverse proxy and passes bytes on unchanged.
  const [keyFile, certFile] = [join(home, "tls.key"), join(home, "tls.crt")];
  const certificate = [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=127.0.0.1",
  ];
  execFileSync("/usr/bin/openssl", [...certificate, "-keyout", keyFile, "-out", certFile], {
    env: { HOME: home, PATH: "/usr/bin:/bin" },
    stdio: "pipe",
  });
  let front = 0;
  const edge = createTlsServer({ key: readFileSync(keyFile), cert: readFileSync(certFile) }, (socket) => {
    pipeline(socket, connect(front, "127.0.0.1"), socket, () => {});
  });
  undo.push(() => edge.close());
  edge.listen(0, "127.0.0.1");
  await once(edge, "listening");
  const origin = `https://127.0.0.1:${portOf(edge)}`;
  const accessKey = randomBytes(24).toString("hex");
  front = await listen(0, gateway(backend, origin, accessKey), origin);

  const browser = await playwright!.chromium.launch({
    executablePath: chrome,
    headless: true,
    chromiumSandbox: true,
    args: ["--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1"],
  });
  undo.push(() => browser.close());
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 1280, height: 800 },
  });
  context.setDefaultTimeout(15_000);
  const errors: string[] = [];
  context.on("request", (request) => {
    const url = new URL(request.url());
    if (/^https?:$/.test(url.protocol) && url.origin !== origin) outside.push(url.href);
  });
  context.on("page", (page) =>
    page.on("pageerror", (error) => errors.push(`${page.url()}: ${error.message}`)),
  );
  const page = await context.newPage();

  const signIn = async (key = accessKey) => {
    await page.goto(origin);
    await page.getByLabel("Access key").fill(key);
    await page.getByRole("button", { name: "Sign in" }).click();
  };
  /** Signs in and waits until the chat is connected. */
  const openChat = async () => {
    await signIn();
    await page.getByText("What’s on your mind?").waitFor();
    await page.locator("#threads a", { hasText: "Main chat" }).waitFor();
  };
  const clean = () => {
    assert.deepEqual(errors, [], "no page script fails");
    assert.deepEqual(outside, [], "nothing leaves this computer");
  };
  return { app, asked, clean, context, openChat, origin, page, requests, signIn };
}

export const composer = (page: Page) => page.getByRole("textbox", { name: "Message Zorro" });
export const heading = (page: Page, name: string) => page.locator("h1", { hasText: name }).waitFor();
export const bubble = (page: Page, role: "owner" | "zorro", text: string) =>
  page.locator(`#log .${role}[data-message]`, { hasText: text });
export const status = (page: Page, name: string) => page.locator("#status", { hasText: name }).waitFor();
export const morePages = (page: Page) => page.locator("#pages details#more");
/**
 * Shows the menu of pages and returns it. The chat has it behind "Sidebar options", the desk beside its heading. It
 * opens nothing else: on a phone the drawer has to be open already, and "More pages" stays as it is.
 */
export async function openPages(page: Page) {
  const pages = page.locator("#pages");
  if (!(await pages.isVisible()))
    await page.getByRole("button", { name: "Sidebar options", exact: true }).click();
  await pages.waitFor();
  return pages;
}
/** Follows a link in the menu of the chat or the desk, opening "More pages" when the link is in there. */
export async function follow(page: Page, name: string) {
  const pages = await openPages(page);
  const more = morePages(page);
  const folded = await more.locator("a").allTextContents();
  if (folded.includes(name) && (await more.getAttribute("open")) === null)
    await more.locator("summary").click();
  await pages.getByRole("link", { name, exact: true }).click();
}
export async function backToChat(page: Page) {
  await page.locator('a[href="/"]').first().click();
  await composer(page).waitFor();
}
export async function send(page: Page, text: string) {
  await composer(page).fill(text);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await bubble(page, "owner", text).waitFor();
}
