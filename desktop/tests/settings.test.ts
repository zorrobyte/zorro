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
  notifications: {},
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

test("only clear answers about notifications are kept", () => {
  const notifications = { "https://a.example": true, "https://b.example": false, "https://c.example": "true" };
  assert.deepEqual(parseSettings({ notifications }).notifications, { "https://a.example": true, "https://b.example": false });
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
