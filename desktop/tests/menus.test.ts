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
  login: "unsupported",
  closeToTray: true,
  keepAwake: false,
  globalShortcut: false,
  notifications: false,
  microphone: false,
  microphoneBlocked: false,
  quickChat: false,
  quickChatKeys: "Ctrl+Alt+J",
  keysTaken: [],
};

function recorder() {
  const calls: string[] = [];
  const actions: MenuActions = {
    run: (id) => calls.push(`run ${id}`),
    toggle: (id) => calls.push(`toggle ${id}`),
    chooseQuickChatKeys: (keys) => calls.push(`keys ${keys}`),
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

test("the places are those of one owner, with keys in order and no network of people", () => {
  for (const mac of [true, false]) {
    const { actions } = recorder();
    const state = { ...STATE, mac };
    const items = [...flat(appMenu(state, actions)), ...flat(trayMenu(state, actions))];
    const numbered = items.flatMap(({ label, accelerator }) =>
      /^CmdOrCtrl\+\d$/.test(String(accelerator)) ? [[label, accelerator]] : [],
    );
    assert.deepEqual(numbered, [
      ["Chat", "CmdOrCtrl+1"],
      ["Goals", "CmdOrCtrl+2"],
      ["Feed", "CmdOrCtrl+3"],
      ["Ideas", "CmdOrCtrl+4"],
      ["Gallery", "CmdOrCtrl+5"],
    ]);
    for (const { label } of items) assert.doesNotMatch(label ?? "", /network|invit|account|subscri|billing/i);
  }
  for (const { path } of Object.values(COMMANDS)) assert.doesNotMatch(path, /^\/network/);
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
  assert.deepEqual(boxes(STATE), [true, false, false, false, false, false]);
  assert.deepEqual(boxes({ ...STATE, mac: true, keepAwake: true }), [true, false, false, false, false]);
  assert.deepEqual(boxes({ ...STATE, quickChat: true }), [true, false, false, true, false, false]);
  assert.deepEqual(boxes({ ...STATE, microphone: true }), [true, false, false, false, false, true]);
  click(appMenu(STATE, actions), "Keep Computer Awake");
  click(appMenu(STATE, actions), "Allow Microphone");
  assert.deepEqual(calls, ["toggle keepAwake", "toggle microphone"]);
});

test("the quick chat keys are a choice of one, with the owner's own among them", () => {
  const { calls, actions } = recorder();
  const radios = (quickChatKeys: string) =>
    flat(appMenu({ ...STATE, quickChatKeys }, actions)).filter(({ type }) => type === "radio");
  assert.deepEqual(radios("Ctrl+Alt+J").map(({ label, checked }) => [label, checked]), [
    ["Ctrl+Alt+J", true],
    ["Ctrl+Shift+Space", false],
    ["Alt+Shift+J", false],
  ]);
  const own = radios("Ctrl+Alt+Q");
  assert.equal(own.length, 4);
  assert.deepEqual(own.filter(({ checked }) => checked).map(({ label }) => label), ["Ctrl+Alt+Q"]);
  click(appMenu(STATE, actions), "Ctrl+Shift+Space");
  assert.deepEqual(calls, ["keys Ctrl+Shift+Space"]);
});

test("the menu says when the system blocks the microphone", () => {
  const { actions } = recorder();
  const notes = (state: MenuState) => flat(appMenu(state, actions)).filter(({ enabled }) => enabled === false);
  assert.deepEqual(notes({ ...STATE, microphone: true }), []);
  const [note, ...others] = notes({ ...STATE, microphone: true, microphoneBlocked: true });
  assert.match(note?.label ?? "", /Microphone.*Privacy Settings/);
  assert.equal(note?.click, undefined);
  assert.equal(others.length, 0);
});

test("opening at login is offered only where it works, and shows what the system says", () => {
  const { calls, actions } = recorder();
  const shown = (login: MenuState["login"]) =>
    flat(appMenu({ ...STATE, login }, actions))
      .filter(({ label }) => /at Login/.test(label ?? ""))
      .map(({ type, checked, enabled }) => (type === "checkbox" ? checked : enabled === false && "note"));
  assert.deepEqual(shown("unsupported"), []);
  assert.deepEqual(shown("off"), [false]);
  assert.deepEqual(shown("on"), [true]);
  assert.deepEqual(shown("blocked"), [true, "note"]);
  assert.deepEqual(shown("unknown"), ["note"]);
  click(appMenu({ ...STATE, login: "off" }, actions), "Open at Login");
  assert.deepEqual(calls, ["toggle openAtLogin"]);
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
