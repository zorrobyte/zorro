/**
 * The shortcuts of keys.js in the whole app: the real pages in the installed Chrome, with real key presses. What each
 * key does by itself is in chat-keys.test.ts, and browser-fixture.ts says what is isolated.
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import { type TestContext, test } from "node:test";
import type { Page } from "playwright-core";
import { bubble, composer, fixture, options, type Script, send, status } from "./browser-fixture.ts";

/** Keeps the key presses, so that a test can see whether the app took one or left it to the browser. */
const RECORD = `
  window.pressed = [];
  window.addEventListener("keydown", (event) => window.pressed.push(event), true);`;
const as = (property: "platform" | "userAgent", value: string) =>
  `Object.defineProperty(Navigator.prototype, "${property}", { get: () => ${JSON.stringify(value)} });`;
const MAC = as("platform", "MacIntel");
const WINDOWS = as("platform", "Win32");
const DESKTOP_APP = as("userAgent", "Mozilla/5.0 Chrome/140.0.0.0 Electron/38.0.0 Safari/537.36");

async function start(
  t: TestContext,
  { script = {}, browser = "" }: { script?: Script; browser?: string } = {},
) {
  const app = await fixture(t, script);
  const { context, openChat, page } = app;
  // The keyboard cases below describe a Mac unless a different platform is requested.
  await context.addInitScript((browser === WINDOWS ? WINDOWS : MAC + browser) + RECORD);
  await openChat();
  // The first thread can paint while the remaining deferred scripts are still loading.
  await page.bringToFront();
  await page.waitForFunction("window.zorroKeys !== undefined && !document.hidden");
  return {
    ...app,
    /** Presses keys and tells whether the app took them. */
    press: async (keys: string) => {
      await page.keyboard.press(keys);
      return page.evaluate<boolean>("window.pressed.at(-1).defaultPrevented");
    },
    focused: () => page.evaluate<string>("document.activeElement.id"),
    browsing: () => page.evaluate<boolean>("document.body.classList.contains('browsing')"),
  };
}

const finder = (page: Page) => page.getByRole("dialog", { name: "Search", exact: true });
const shortcuts = (page: Page) => page.locator("dialog#shortcuts");
/** Opens the list of shortcuts from the rail. The name of the button depends on the language, its place does not. */
async function list(page: Page) {
  await page.locator("#rail .last button").last().click();
  await shortcuts(page).waitFor();
}
/** Each line of the list: its name and its keys. */
const lines = (page: Page) =>
  shortcuts(page)
    .locator("button")
    .evaluateAll((buttons) =>
      buttons.map((button) => [...button.children].map((child) => child.textContent)),
    );

const waitsForStop = async (signal: AbortSignal) => {
  if (!signal.aborted) await once(signal, "abort");
  return "Once upon a time";
};

test("the list of shortcuts has the added ones, follows the language, and runs them", options, async (t) => {
  const { clean, focused, origin, page } = await start(t);
  const added = async () => (await lines(page)).slice(-4);
  await list(page);
  assert.deepEqual(await added(), [
    ["Open the chat", "⌘J"],
    ["Search in this chat", "⇧⌘K"],
    ["Go to the message box", "⇧Esc"],
    ["Stop the answer", "Esc"],
  ]);
  await page.evaluate("window.zorroLanguage.set('fr')");
  assert.deepEqual(await added(), [
    ["Ouvrir la discussion", "⌘J"],
    ["Rechercher dans cette discussion", "⇧⌘K"],
    ["Aller au champ de message", "⇧Échap"],
    ["Arrêter la réponse", "Échap"],
  ]);
  await page.evaluate("window.zorroLanguage.set('en')");

  await shortcuts(page).getByRole("button", { name: "Search in this chat" }).click();
  await shortcuts(page).waitFor({ state: "hidden" });
  assert.equal(await focused(), "words");
  assert.equal(await page.locator("#here").isChecked(), true);

  await page.goto(`${origin}/desk`);
  await list(page);
  const desk = await lines(page);
  assert.deepEqual(desk.at(-1), ["Open the chat", "⌘J"]);
  assert.ok(!desk.some(([name]) => name === "Stop the answer"), "the desk has no answer to stop");
  await shortcuts(page).getByRole("button", { name: "Open the chat" }).click();
  await page.waitForURL(`${origin}/`);
  await composer(page).waitFor();
  clean();
});

test("moving between the search and the message box keeps the draft unsent", options, async (t) => {
  const { clean, focused, page, press, requests } = await start(t);
  const draft = "Half a thought";
  await composer(page).fill(draft);
  assert.equal(await press("Meta+Shift+K"), true);
  assert.equal(await focused(), "words");
  await page.keyboard.insertText("ferry");
  await press("Escape");
  assert.equal(await composer(page).inputValue(), draft);
  assert.equal(await press("Shift+Escape"), true);
  assert.equal(await focused(), "text");
  await page.locator("#options").focus();
  assert.equal(await press("Meta+j"), true);
  assert.equal(await focused(), "text");
  await page.keyboard.insertText(", and the rest");

  // With a draft the button sends, so Escape must not press it.
  assert.equal(await press("Escape"), false);
  assert.equal(await composer(page).inputValue(), `${draft}, and the rest`);
  assert.equal(await page.locator("#log [data-message]").count(), 0);
  assert.deepEqual(requests, []);
  clean();
});

test("on the desk Cmd+J leaves a form alone, and otherwise leads to the chat", options, async (t) => {
  const { clean, origin, page, press } = await start(t);
  await page.goto(`${origin}/desk#goals`);
  const title = page.getByLabel("Title", { exact: true });
  await title.fill("Learn to sail");
  assert.equal(await press("Meta+j"), false);
  assert.equal(new URL(page.url()).pathname, "/desk");
  assert.equal(await title.inputValue(), "Learn to sail");

  await title.fill("");
  await title.blur();
  await page.keyboard.press("Meta+j");
  await page.waitForURL(`${origin}/`);
  await composer(page).waitFor();
  clean();
});

test("Escape closes a dialog, the panel and the drawer before it stops an answer", options, async (t) => {
  const app = await start(t, { script: { "long story": waitsForStop, "Still there": "Yes, still here." } });
  const { browsing, clean, focused, page, press } = app;
  let stops = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/stop") stops++;
  });
  await send(page, "Tell me a long story");
  await status(page, "Working");

  await list(page);
  for (const keys of ["Meta+j", "Meta+Shift+K"])
    assert.equal(await press(keys), false, `${keys} under a dialog`);
  assert.equal(await shortcuts(page).isVisible(), true);
  await page.keyboard.press("Escape");
  await shortcuts(page).waitFor({ state: "hidden" });
  await page.locator("#rail .last button:last-child:focus").waitFor();

  const panel = page.locator("#agent-panel");
  await page.locator("#agent").click();
  await panel.locator("[role=tab][aria-selected=true]:focus").waitFor();
  assert.equal(await press("Escape"), true);
  await panel.waitFor({ state: "hidden" });
  await page.locator("#agent:focus").waitFor();
  assert.equal(stops, 0, "the panel took Escape");

  await page.setViewportSize({ width: 390, height: 800 });
  await page.locator("#menu").waitFor(); // the narrow layout, where the search is in the drawer
  await press("Meta+Shift+K");
  assert.deepEqual([await browsing(), await focused()], [true, "words"]);
  await page.keyboard.press("Escape");
  assert.equal(await browsing(), false);
  await press("Meta+Shift+K");
  await press("Meta+j");
  assert.deepEqual([await browsing(), await focused()], [false, "text"]);
  assert.equal(stops, 0);

  assert.equal(await press("Escape"), true);
  await status(page, "Idle");
  assert.equal(stops, 1);
  await send(page, "Still there?");
  await bubble(page, "zorro", "Yes, still here.").waitFor();
  clean();
});

/** The keys that the app had before, with the modifier of the system. */
async function olderKeys(
  page: Page,
  press: (keys: string) => Promise<boolean>,
  modifier: "Meta" | "Control",
) {
  const folded = () => page.evaluate<boolean>("document.body.classList.contains('side-closed')");
  assert.equal(await press(`${modifier}+b`), true);
  assert.equal(await folded(), true);
  await press(`${modifier}+b`);
  assert.equal(await folded(), false);

  assert.equal(await press(`${modifier}+k`), true);
  await finder(page).waitFor();
  await page.keyboard.press("Escape");
  await finder(page).waitFor({ state: "hidden" });

  const settings = page.getByRole("searchbox", { name: "Search settings" });
  assert.equal(await press(`${modifier}+,`), true);
  await settings.waitFor();
  await page.keyboard.press("Escape");
  await settings.waitFor({ state: "hidden" });

  assert.equal(await press(`${modifier}+Shift+O`), true);
  await page.waitForURL(/#thread\/(?!main)/);
}

test(
  "on a Mac the older shortcuts work, and printing and editing keys stay the browser's",
  options,
  async (t) => {
    const { clean, origin, page, press } = await start(t);
    await olderKeys(page, press, "Meta");
    await composer(page).focus();
    for (const keys of ["Meta+p", "Meta+f", "Meta+Shift+J", "Control+j", "Control+k", "Control+p"])
      assert.equal(await press(keys), false, keys);

    await page.goto(`${origin}/gallery`);
    await page.locator("#rail .avatar img").waitFor();
    assert.equal(await page.evaluate("typeof window.zorroKeys"), "undefined", "the gallery is as it was");
    for (const keys of ["Meta+p", "Meta+j", "Meta+Shift+K"]) assert.equal(await press(keys), false, keys);
    clean();
  },
);

test("elsewhere the keys use Ctrl, except Ctrl+J, which stays the browser's", options, async (t) => {
  const { clean, focused, page, press } = await start(t, { browser: WINDOWS });
  await list(page);
  assert.deepEqual((await lines(page)).slice(-4), [
    ["Open the chat"],
    ["Search in this chat", "Ctrl+Shift+K"],
    ["Go to the message box", "Shift+Esc"],
    ["Stop the answer", "Esc"],
  ]);
  await page.keyboard.press("Escape");
  await shortcuts(page).waitFor({ state: "hidden" });

  assert.equal(await press("Control+Shift+K"), true);
  assert.equal(await focused(), "words");
  for (const keys of ["Control+j", "Control+p"]) assert.equal(await press(keys), false, keys);
  assert.equal(await focused(), "words", "nothing moved");
  await olderKeys(page, press, "Control");
  clean();
});

test("only the desktop app searches files with Cmd+P", options, async (t) => {
  const { clean, page, press } = await start(t, { browser: DESKTOP_APP });
  await list(page);
  assert.deepEqual((await lines(page)).at(-1), ["Search files", "⌘P"]);
  await page.keyboard.press("Escape");
  await shortcuts(page).waitFor({ state: "hidden" });
  assert.equal(await press("Meta+p"), true);
  await finder(page).waitFor();
  clean();
});
