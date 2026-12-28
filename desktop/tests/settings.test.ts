import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { parseSettings, SettingsStore } from "../src/settings.ts";

const DEFAULTS = {
  origin: null,
  window: null,
  closeToTray: true,
  keepAwake: false,
  globalShortcut: false,
  quickChat: false,
  quickChatKeys: "Ctrl+Alt+J",
  notifications: {},
  microphone: {},
};

function folder(t: TestContext): string {
  const path = mkdtempSync(join(tmpdir(), "zorro-desktop-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

test("everything that reaches further is off until chosen", () => {
  for (const raw of [undefined, null, [], "text", {}, { keepAwake: "yes", globalShortcut: 1, origin: 4, notifications: 7 }])
    assert.deepEqual(parseSettings(raw), DEFAULTS);
});

test("quick chat needs a clear yes and usable keys", () => {
  const read = (raw: object) => {
    const { quickChat, quickChatKeys } = parseSettings(raw);
    return [quickChat, quickChatKeys];
  };
  assert.deepEqual(read({ quickChat: "yes", quickChatKeys: "alt+ctrl+q" }), [false, "Ctrl+Alt+Q"]);
  for (const quickChatKeys of ["Ctrl+C", "Ctrl+Alt+Z", 5])
    assert.deepEqual(read({ quickChat: true, quickChatKeys }), [true, "Ctrl+Alt+J"]);
});

test("only clear answers about notifications are kept", () => {
  const notifications = { "https://a.example": true, "https://b.example": false, "https://c.example": "true" };
  assert.deepEqual(parseSettings({ notifications }).notifications, { "https://a.example": true, "https://b.example": false });
});

test("the microphone needs a clear yes, apart from notifications", (t) => {
  for (const microphone of [true, "yes", ["https://a.example"], { "https://a.example": 1 }])
    assert.deepEqual(parseSettings({ microphone }).microphone, {});
  const path = join(folder(t), "settings.json");
  // A file from before the choice existed.
  writeFileSync(path, JSON.stringify({ keepAwake: true, notifications: { "https://a.example": true } }));
  const store = new SettingsStore(path);
  assert.deepEqual(store.value.microphone, {});
  store.update({ microphone: { "https://a.example": false } });
  const { keepAwake, notifications, microphone } = new SettingsStore(path).value;
  assert.deepEqual({ keepAwake, notifications, microphone }, {
    keepAwake: true,
    notifications: { "https://a.example": true },
    microphone: { "https://a.example": false },
  });
});

test("a change survives a restart and leaves no draft behind", (t) => {
  const path = join(folder(t), "new", "settings.json");
  const store = new SettingsStore(path);
  assert.deepEqual(store.value, DEFAULTS);
  const window = { bounds: { x: 1, y: 2, width: 800, height: 600 }, maximized: false };
  store.update({ keepAwake: true });
  store.update({ window });
  assert.deepEqual(new SettingsStore(path).value, { ...DEFAULTS, keepAwake: true, window });
  assert.deepEqual(readdirSync(join(path, "..")), ["settings.json"]);
});

test("a file with a mistake stops the start and is not overwritten", (t) => {
  const path = join(folder(t), "settings.json");
  writeFileSync(path, '{ "origin": "https://zorro.example", }');
  assert.throws(() => new SettingsStore(path), /not valid JSON/);
  assert.match(readFileSync(path, "utf8"), /zorro\.example/);
});
