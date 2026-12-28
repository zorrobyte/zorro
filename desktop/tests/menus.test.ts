import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import type { MenuItemConstructorOptions } from "electron";
import { COMMANDS, type Command, callScript } from "../src/commands.ts";
import { appMenu, type MenuActions, type MenuState, trayMenu } from "../src/menus.ts";
import { classify, DEFAULT_ORIGIN } from "../src/policy.ts";

const STATE: MenuState = {
  mac: false,
  visible: true,
  closeToTray: true,
  keepAwake: false,
  globalShortcut: false,
  notifications: false,
};

function recorder() {
  const calls: string[] = [];
  const actions: MenuActions = {
    run: (id) => calls.push(`run ${id}`),
    toggle: (id) => calls.push(`toggle ${id}`),
    toggleWindow: () => calls.push("window"),
    reload: () => calls.push("reload"),
    back: () => calls.push("back"),
    forward: () => calls.push("forward"),
  };
  return { calls, actions };
}

const flat = (items: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] =>
  items.flatMap((item) => [item, ...(Array.isArray(item.submenu) ? flat(item.submenu) : [])]);

const click = (items: MenuItemConstructorOptions[], label: string) => {
  const item = flat(items).find((entry) => entry.label === label);
  assert.ok(item?.click, label);
  (item.click as () => void)();
};

test("every place is reachable from the menu bar, without a key used twice", () => {
  for (const mac of [true, false]) {
    const { calls, actions } = recorder();
    const items = flat(appMenu({ ...STATE, mac }, actions));
    for (const [id, { label }] of Object.entries(COMMANDS)) {
      click(items, label);
      assert.equal(calls.at(-1), `run ${id}`);
    }
    const keys = items.flatMap(({ accelerator }) => (accelerator ? [accelerator] : []));
    assert.equal(new Set(keys).size, keys.length);
    assert.ok(items.some(({ role }) => role === "quit"));
  }
});

test("the page keeps its own search key", () => {
  const items = flat(appMenu(STATE, recorder().actions));
  assert.equal(items.find(({ label }) => label === COMMANDS.search.label)?.registerAccelerator, false);
  assert.equal(items.find(({ label }) => label === COMMANDS.chat.label)?.registerAccelerator, true);
});

test("options show their state, and macOS has no tray choice", () => {
  const { calls, actions } = recorder();
  const boxes = (state: MenuState) =>
    flat(appMenu(state, actions)).flatMap(({ type, checked }) => (type === "checkbox" ? [checked] : []));
  assert.deepEqual(boxes(STATE), [true, false, false, false]);
  assert.deepEqual(boxes({ ...STATE, mac: true, keepAwake: true }), [true, false, false]);
  click(appMenu(STATE, actions), "Keep Computer Awake");
  assert.deepEqual(calls, ["toggle keepAwake"]);
});

test("the tray shows or hides the window and can quit", () => {
  const { calls, actions } = recorder();
  click(trayMenu(STATE, actions), "Hide Zorro");
  click(trayMenu({ ...STATE, visible: false }, actions), "Show Zorro");
  assert.deepEqual(calls, ["window", "window"]);
  assert.ok(trayMenu(STATE, actions).some(({ role }) => role === "quit"));
});

test("commands stay on Zorro's origin", () => {
  for (const { path } of Object.values(COMMANDS))
    assert.equal(classify(new URL(path, DEFAULT_ORIGIN).href, DEFAULT_ORIGIN), "app");
});

test("a page without a panel says so instead of failing", () => {
  for (const { call } of Object.values(COMMANDS) as Command[]) {
    if (!call) continue;
    let opened = 0;
    assert.equal(runInNewContext(callScript(call), { window: {} }), false);
    assert.equal(runInNewContext(callScript(call), { window: { [call]: () => opened++ } }), true);
    assert.equal(opened, 1);
  }
});
