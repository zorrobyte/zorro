/** The real shell, menus and settings file on a stand-in for Electron: the keys that work in every app. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setImmediate as settled } from "node:timers/promises";
import type { MenuItemConstructorOptions } from "electron";
import { SettingsStore } from "../src/settings.ts";
import { fake } from "./fake-electron.ts";

const electron = new URL("./fake-electron.ts", import.meta.url).href;
registerHooks({
  resolve: (specifier, context, next) => next(specifier === "electron" ? electron : specifier, context),
});
// The shell reads this when it is loaded. Each test file has a process of its own.
Object.defineProperty(process, "platform", { value: "darwin" });
const { Shell } = await import("../src/shell.ts");

const ORIGIN = "https://zorro.example";
const TOGGLE = "Quick Chat From Anywhere";

function start(t: TestContext, { saved = {}, taken = [] as string[] } = {}) {
  Object.assign(fake, { errors: [], menu: [], keys: new Map(), taken: new Set(taken), loads: [], page: undefined, windows: 0 });
  t.mock.method(console, "warn", () => {});
  const home = mkdtempSync(join(tmpdir(), "zorro-shortcuts-"));
  const file = join(home, "settings.json");
  writeFileSync(file, JSON.stringify(saved));
  const shell = new Shell(ORIGIN, new SettingsStore(file));
  t.after(() => {
    shell.dispose();
    rmSync(home, { recursive: true, force: true });
  });
  const window = fake.window;
  assert.ok(window);
  return { shell, window, contents: window.webContents, saved: () => new SettingsStore(file).value };
}

const flat = (items: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] =>
  items.flatMap((item) => [item, ...(Array.isArray(item.submenu) ? flat(item.submenu) : [])]);
const item = (label: string) => flat(fake.menu).find((entry) => entry.label === label);
const notes = () => flat(fake.menu).flatMap(({ enabled, label }) => (enabled === false ? [label] : []));
const chosen = () => flat(fake.menu).flatMap(({ type, checked, label }) => (type === "radio" && checked ? [label] : []));
const click = (label: string) => {
  const found = item(label);
  assert.ok(found?.click, label);
  (found.click as () => void)();
};
const held = () => [...fake.keys.keys()];
const press = async (keys: string) => {
  const run = fake.keys.get(keys);
  assert.ok(run, `${keys} is not Zorro's`);
  run();
  await settled();
};

/** A chat with words in its message box, as the script sees it. */
function chat() {
  const box = {
    value: "half a thought",
    focuses: 0,
    focus(): void {
      this.focuses++;
    },
  };
  const document = { getElementById: (id: string) => (id === "text" ? box : id === "form" ? {} : null) };
  return { box, page: { document, window: {} } };
}
/** A page without a chat, where nothing is being written. */
const desk = () => ({
  window: {},
  document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], activeElement: null },
});

test("no key is taken until the owner turns it on, and quitting gives it back", (t) => {
  const { shell, saved } = start(t);
  assert.deepEqual(held(), []);
  assert.equal(item(TOGGLE)?.checked, false);

  click(TOGGLE);
  assert.deepEqual(held(), ["Ctrl+Alt+J"]);
  assert.equal(item(TOGGLE)?.checked, true);
  assert.equal(saved().quickChat, true);

  click(TOGGLE);
  assert.deepEqual(held(), []);
  assert.equal(saved().quickChat, false);

  click(TOGGLE);
  click("Show or Hide With Ctrl+Alt+Z Anywhere");
  assert.deepEqual(held(), ["Ctrl+Alt+J", "Ctrl+Alt+Z"]);
  shell.dispose();
  assert.deepEqual(held(), []);
});

test("keys of another app are refused with a message, and the option stays off", (t) => {
  const { saved } = start(t, { taken: ["Ctrl+Alt+J", "Ctrl+Alt+Z"] });
  click(TOGGLE);
  click("Show or Hide With Ctrl+Alt+Z Anywhere");
  assert.deepEqual(fake.errors, [
    "Shortcut not available: Ctrl+Alt+J is in use by another app.",
    "Shortcut not available: Ctrl+Alt+Z is in use by another app.",
  ]);
  assert.equal(item(TOGGLE)?.checked, false);
  assert.equal(saved().quickChat, false);
  assert.equal(saved().globalShortcut, false);
  assert.deepEqual(held(), []);
});

test("other keys replace the old ones only when they are free", (t) => {
  const { saved } = start(t, { saved: { quickChat: true }, taken: ["Alt+Shift+J"] });
  click("Ctrl+Shift+Space");
  assert.deepEqual(held(), ["Ctrl+Shift+Space"]);
  assert.deepEqual(chosen(), ["Ctrl+Shift+Space"]);

  click("Alt+Shift+J");
  assert.match(fake.errors.join(), /Alt\+Shift\+J is in use/);
  assert.deepEqual(held(), ["Ctrl+Shift+Space"], "the old keys still work");
  assert.deepEqual(chosen(), ["Ctrl+Shift+Space"]);
  assert.equal(saved().quickChatKeys, "Ctrl+Shift+Space");
});

test("choosing keys does not turn the option on", (t) => {
  const { saved } = start(t);
  click("Ctrl+Shift+Space");
  assert.deepEqual(held(), []);
  assert.equal(saved().quickChat, false);
  click(TOGGLE);
  assert.deepEqual(held(), ["Ctrl+Shift+Space"]);
});

test("keys that are taken at the start are named in the menu until others are chosen", (t) => {
  const { saved } = start(t, { saved: { quickChat: true }, taken: ["Ctrl+Alt+J"] });
  assert.deepEqual(fake.errors, [], "no dialog at every start");
  assert.deepEqual(notes(), ["Ctrl+Alt+J Is in Use by Another App"]);
  assert.equal(saved().quickChat, true);
  click("Ctrl+Shift+Space");
  assert.deepEqual(notes(), []);
  assert.deepEqual(held(), ["Ctrl+Shift+Space"]);
});

test("keys from the settings file work and are listed", (t) => {
  start(t, { saved: { quickChat: true, quickChatKeys: "shift+ctrl+alt+9" } });
  assert.deepEqual(held(), ["Ctrl+Alt+Shift+9"]);
  assert.deepEqual(chosen(), ["Ctrl+Alt+Shift+9"]);
});

test("in a chat, quick chat shows the one window and goes to the message box without touching the words", async (t) => {
  const { window, contents } = start(t, { saved: { quickChat: true } });
  const { box, page } = chat();
  contents.url = `${ORIGIN}/#thread/side`;
  fake.page = page;
  window.visible = false;
  window.minimized = true;
  await press("Ctrl+Alt+J");
  assert.deepEqual([window.visible, window.minimized, window.focused, contents.focuses], [true, false, true, 1]);
  assert.equal(box.focuses, 1);
  assert.equal(box.value, "half a thought");
  assert.deepEqual(fake.loads, [`${ORIGIN}/`], "only the start loaded anything");

  await press("Ctrl+Alt+J");
  assert.equal(window.visible, true, "a second press does not hide it");
  assert.equal(fake.windows, 1);
});

test("from another page it opens the chat, once for several presses", async (t) => {
  const { contents } = start(t, { saved: { quickChat: true } });
  contents.url = `${ORIGIN}/gallery`;
  fake.page = desk();
  fake.keys.get("Ctrl+Alt+J")?.();
  await press("Ctrl+Alt+J");
  assert.deepEqual(fake.loads.slice(1), [`${ORIGIN}/`]);
});

test("a page with unsaved words, or one that can't answer, stays on show", async (t) => {
  const { window, contents } = start(t, { saved: { quickChat: true } });
  contents.url = `${ORIGIN}/desk#goals`;
  const page = desk();
  const area = { value: "new", defaultValue: "", getClientRects: () => [{}] };
  fake.page = { ...page, document: { ...page.document, querySelectorAll: () => [area] } };
  window.visible = false;
  await press("Ctrl+Alt+J");
  assert.equal(window.visible, true);
  fake.page = undefined;
  await press("Ctrl+Alt+J");
  assert.deepEqual(fake.loads.slice(1), []);
});

test("from the notice it tries Zorro again, but never interrupts a start", async (t) => {
  const { contents } = start(t, { saved: { quickChat: true } });
  contents.url = "";
  contents.loading = true;
  await press("Ctrl+Alt+J");
  assert.deepEqual(fake.loads.slice(1), []);
  contents.url = "data:text/html,notice";
  contents.loading = false;
  await press("Ctrl+Alt+J");
  assert.deepEqual(fake.loads.slice(1), [`${ORIGIN}/`]);
});

test("the older key still shows and hides the window", async (t) => {
  const { window } = start(t, { saved: { globalShortcut: true } });
  window.focused = true;
  await press("Ctrl+Alt+Z");
  assert.equal(window.visible, false);
  await press("Ctrl+Alt+Z");
  assert.equal(window.visible, true);
});
