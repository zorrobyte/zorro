/** The real shell, menus and settings file on a stand-in for Electron: from a click in the menu to the system and back. */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import type { MenuItemConstructorOptions } from "electron";
import { SettingsStore } from "../src/settings.ts";
import { app, fake } from "./fake-electron.ts";

const electron = new URL("./fake-electron.ts", import.meta.url).href;
registerHooks({
  resolve: (specifier, context, next) => next(specifier === "electron" ? electron : specifier, context),
});
// The shell reads this when it is loaded. Each test file has a process of its own.
Object.defineProperty(process, "platform", { value: "darwin" });
const { Shell } = await import("../src/shell.ts");

function start(t: TestContext, { status = "not-registered", isPackaged = true } = {}) {
  Object.assign(fake, { status, afterRegister: "enabled", refusal: "", reads: 0, writes: [], errors: [], menu: [] });
  app.isPackaged = isPackaged;
  const home = mkdtempSync(join(tmpdir(), "zorro-login-"));
  const file = join(home, "settings.json");
  const shell = new Shell("https://zorro.example", new SettingsStore(file));
  t.after(() => {
    shell.dispose();
    rmSync(home, { recursive: true, force: true });
  });
  return { shell, file };
}

function options(): MenuItemConstructorOptions[] {
  const submenu = fake.menu.find(({ label }) => label === "&Options")?.submenu;
  assert.ok(Array.isArray(submenu));
  return submenu;
}
const box = () => options().find(({ label }) => label === "Open at Login");
const notes = () => options().flatMap(({ enabled, label }) => (enabled === false ? [label] : []));
const click = () => {
  const item = box();
  assert.ok(item?.click);
  (item.click as () => void)();
};

test("starting, looking and quitting never change the login item", (t) => {
  const { shell } = start(t);
  assert.equal(box()?.checked, false);
  fake.window?.emit("focus");
  fake.window?.emit("show");
  shell.quitting();
  assert.deepEqual(fake.writes, []);
});

test("a click turns it on, another one takes it back, and no second copy is kept", (t) => {
  const { file } = start(t);
  click();
  assert.equal(fake.status, "enabled");
  assert.equal(box()?.checked, true);
  click();
  assert.equal(fake.status, "not-registered");
  assert.equal(box()?.checked, false);
  assert.deepEqual(fake.writes, [true, false]);
  assert.deepEqual(fake.errors, []);
  assert.equal(existsSync(file), false);
});

test("a change in the system's settings shows when the owner comes back", (t) => {
  start(t, { status: "enabled" });
  const before = fake.menu;
  fake.window?.emit("focus");
  assert.equal(fake.menu, before, "an open menu is not replaced for nothing");

  fake.status = "requires-approval";
  fake.window?.emit("focus");
  assert.equal(box()?.checked, true);
  assert.match(notes().join(), /Opening at Login Is Off/);

  fake.status = "not-registered";
  fake.window?.emit("focus");
  assert.equal(box()?.checked, false);
  assert.deepEqual(notes(), []);
  assert.deepEqual(fake.writes, []);
});

test("a click means what the menu showed, even if the system has changed since", (t) => {
  start(t);
  fake.status = "enabled";
  click();
  assert.deepEqual(fake.writes, [true]);
  assert.equal(box()?.checked, true);
});

test("a refusal is told, and the box shows the truth", (t) => {
  start(t);
  fake.refusal = "Operation not permitted";
  click();
  assert.equal(fake.errors.length, 1);
  assert.match(fake.errors[0] ?? "", /^Open at Login: .*Operation not permitted/);
  assert.equal(box()?.checked, false);
});

test("an entry that waits for approval says so, and can be taken back", (t) => {
  start(t);
  fake.afterRegister = "requires-approval";
  click();
  assert.match(fake.errors.join(), /Allow it in System Settings/);
  assert.equal(notes().length, 1);
  click();
  assert.deepEqual(fake.writes, [true, false]);
  assert.equal(fake.errors.length, 1);
  assert.equal(box()?.checked, false);
  assert.deepEqual(notes(), []);
});

test("a developer's start has no such option and never asks the system", (t) => {
  start(t, { isPackaged: false });
  fake.window?.emit("focus");
  assert.equal(box(), undefined);
  assert.equal(fake.reads, 0);
  assert.deepEqual(fake.writes, []);
});
