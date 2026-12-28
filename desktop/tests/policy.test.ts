import assert from "node:assert/strict";
import { test } from "node:test";
import {
  classify,
  DEFAULT_ORIGIN,
  hidesOnClose,
  mayNavigate,
  parseOrigin,
  permissionRule,
  resolveOrigin,
  sameOrigin,
  systemAccess,
  WEB_PREFERENCES,
} from "../src/policy.ts";

const LOCAL = "http://127.0.0.1:7802";

test("an address is HTTPS, or HTTP on this machine", () => {
  assert.equal(parseOrigin("https://zorro.example/"), "https://zorro.example");
  assert.equal(parseOrigin(" https://zorro.example:8443 "), "https://zorro.example:8443");
  assert.equal(parseOrigin("http://localhost:7800"), "http://localhost:7800");
  assert.equal(parseOrigin(DEFAULT_ORIGIN), LOCAL);
  for (const bad of [
    "",
    "zorro.example",
    "http://zorro.example",
    "http://192.168.1.4:7802",
    "http://127.0.0.1.evil.example",
    "http://localhost.evil.example",
    "https://zorro.example/desk",
    "https://zorro.example/?a=1",
    "https://zorro.example/#a",
    "file:///etc/passwd",
    "javascript:alert(1)",
  ])
    assert.throws(() => parseOrigin(bad), /Zorro's address/, bad);
});

test("a password in an address is refused and not repeated", () => {
  assert.throws(
    () => parseOrigin("https://me:hunter2@zorro.example"),
    (error: Error) => /password/.test(error.message) && !error.message.includes("hunter2"),
  );
});

test("the flag wins over the environment, which wins over the settings", () => {
  const env = { ZORRO_DESKTOP_ORIGIN: "https://env.example" };
  assert.equal(resolveOrigin(["electron", ".", "--origin=https://flag.example"], env, "https://saved.example"), "https://flag.example");
  assert.equal(resolveOrigin([], env, "https://saved.example"), "https://env.example");
  assert.equal(resolveOrigin([], { ZORRO_DESKTOP_ORIGIN: "" }, "https://saved.example"), "https://saved.example");
  assert.equal(resolveOrigin([], {}, null), DEFAULT_ORIGIN);
  assert.throws(() => resolveOrigin(["--origin="], env, null));
});

test("origins match exactly", () => {
  assert.ok(sameOrigin(`${LOCAL}/desk#goals`, LOCAL));
  assert.ok(sameOrigin(`blob:${LOCAL}/1-2-3`, LOCAL));
  for (const other of ["http://127.0.0.1:7800/", "http://localhost:7802/", "https://127.0.0.1:7802/", "data:text/html,a", "nonsense"])
    assert.equal(sameOrigin(other, LOCAL), false, other);
});

test("addresses are Zorro's own, for the browser, or blocked", () => {
  assert.equal(classify(`${LOCAL}/library/file?id=1`, LOCAL), "app");
  assert.equal(classify("https://example.com/a", LOCAL), "external");
  assert.equal(classify(`${LOCAL}@evil.example/`, LOCAL), "external");
  for (const url of [
    "file:///etc/passwd",
    "javascript:alert(1)",
    "data:text/html,a",
    `blob:${LOCAL}/1`,
    "mailto:a@b.example",
    "ms-settings:privacy",
    "about:blank",
    `https://example.com/${"a".repeat(9000)}`,
    "",
  ])
    assert.equal(classify(url, LOCAL), "blocked", url.slice(0, 40));
});

test("only frames may show an empty document", () => {
  assert.ok(mayNavigate(`${LOCAL}/desk`, LOCAL, true));
  assert.ok(mayNavigate("about:srcdoc", LOCAL, false));
  assert.equal(mayNavigate("about:blank", LOCAL, true), false);
  assert.equal(mayNavigate("https://example.com/", LOCAL, true), false);
  assert.equal(mayNavigate("https://example.com/", LOCAL, false), false);
});

test("unlisted permissions are refused", () => {
  assert.equal(permissionRule("notifications"), "ask");
  assert.equal(permissionRule("clipboard-sanitized-write"), "allow");
  for (const name of ["media", "display-capture", "clipboard-read", "geolocation", "openExternal", "fileSystem", "hid", "new-thing"])
    assert.equal(permissionRule(name), "deny", name);
});

test("only macOS is asked, and an unclear answer there is a no", () => {
  const read = (platform: string) =>
    ["granted", "not-determined", "denied", "restricted", "unknown", undefined].map((status) => systemAccess(platform, status));
  assert.deepEqual(read("darwin"), ["allowed", "ask", "blocked", "blocked", "blocked", "blocked"]);
  assert.deepEqual(read("win32"), ["allowed", "allowed", "blocked", "blocked", "allowed", "allowed"]);
  assert.equal(systemAccess("linux", undefined), "allowed");
});

test("the page has no Node and no bridge", () => {
  assert.equal(WEB_PREFERENCES.sandbox, true);
  assert.equal(WEB_PREFERENCES.contextIsolation, true);
  assert.equal(WEB_PREFERENCES.webSecurity, true);
  assert.equal(WEB_PREFERENCES.nodeIntegration, false);
  assert.equal(WEB_PREFERENCES.webviewTag, false);
  assert.equal("preload" in WEB_PREFERENCES, false);
});

test("closing hides only if the window can come back", () => {
  const state = { platform: "linux", quitting: false, closeToTray: true, hasTray: true };
  assert.equal(hidesOnClose(state), true);
  assert.equal(hidesOnClose({ ...state, hasTray: false }), false);
  assert.equal(hidesOnClose({ ...state, closeToTray: false }), false);
  assert.equal(hidesOnClose({ ...state, platform: "darwin", closeToTray: false, hasTray: false }), true);
  assert.equal(hidesOnClose({ ...state, platform: "darwin", quitting: true }), false);
});
