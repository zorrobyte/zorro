import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { canOpenAtLogin, isRegistered, LoginItem, type LoginReading, loginState } from "../src/login-item.ts";

const OFF: LoginReading = { openAtLogin: false };
const ON: LoginReading = { openAtLogin: true };

/** A system that answers each change with the next reading, and counts what was asked of it. */
function system(reading: LoginReading, { isPackaged = true, after = reading, refusal = "" } = {}) {
  const calls: string[] = [];
  return {
    calls,
    isPackaged,
    getLoginItemSettings: () => {
      calls.push("read");
      return reading;
    },
    setLoginItemSettings: (change: { openAtLogin: boolean }) => {
      assert.deepEqual(Object.keys(change), ["openAtLogin"]);
      calls.push(`set ${change.openAtLogin}`);
      if (refusal) throw Error(refusal);
      reading = after;
    },
  };
}

test("only a packaged app on macOS or Windows can open at login", () => {
  for (const platform of ["darwin", "win32"]) {
    assert.equal(canOpenAtLogin(platform, true), true);
    assert.equal(canOpenAtLogin(platform, false), false);
  }
  for (const platform of ["linux", "freebsd", ""]) assert.equal(canOpenAtLogin(platform, true), false);
});

test("where it can't work, the system is neither asked nor changed", () => {
  for (const [platform, isPackaged] of [["darwin", false], ["win32", false], ["linux", true]] as const) {
    const app = system(ON, { isPackaged });
    const item = new LoginItem(app, platform);
    assert.equal(item.state(), "unsupported");
    assert.match(item.set(true) ?? "", /can’t open at login/);
    assert.match(item.set(false) ?? "", /can’t open at login/);
    assert.deepEqual(app.calls, []);
  }
});

test("macOS: an entry that waits for approval is not on", () => {
  assert.equal(loginState("darwin", { ...ON, status: "enabled" }), "on");
  // Some versions say "not-found" for an app that was never registered.
  for (const status of ["not-registered", "not-found"]) assert.equal(loginState("darwin", { ...OFF, status }), "off");
  for (const openAtLogin of [true, false])
    assert.equal(loginState("darwin", { openAtLogin, status: "requires-approval" }), "blocked");
  // Older versions give no status.
  assert.equal(loginState("darwin", ON), "on");
  assert.equal(loginState("darwin", OFF), "off");
});

test("Windows: an entry that was turned off in Task Manager is not on", () => {
  assert.equal(loginState("win32", { ...ON, executableWillLaunchAtLogin: true }), "on");
  assert.equal(loginState("win32", { ...ON, executableWillLaunchAtLogin: false }), "blocked");
  assert.equal(loginState("win32", { ...OFF, executableWillLaunchAtLogin: false }), "off");
});

test("a blocked entry is still there to take back", () => {
  assert.deepEqual((["on", "blocked", "off", "unknown", "unsupported"] as const).map(isRegistered), [
    true,
    true,
    false,
    false,
    false,
  ]);
});

test("reading changes nothing and sees each change made elsewhere", () => {
  let reading = OFF;
  const app = { ...system(OFF), getLoginItemSettings: () => reading };
  const item = new LoginItem(app, "darwin");
  assert.equal(item.state(), "off");
  reading = ON;
  assert.equal(item.state(), "on");
  reading = { ...OFF, status: "requires-approval" };
  assert.equal(item.state(), "blocked");
  assert.deepEqual(app.calls, []);
});

test("a change counts only when the system confirms it", () => {
  const on = system(OFF, { after: ON });
  assert.equal(new LoginItem(on, "darwin").set(true), undefined);
  assert.deepEqual(on.calls, ["set true", "read"]);
  const off = system(ON, { after: OFF });
  assert.equal(new LoginItem(off, "win32").set(false), undefined);
  assert.deepEqual(off.calls, ["set false", "read"]);

  // Electron stays silent here, but nothing happened.
  assert.match(new LoginItem(system(OFF), "darwin").set(true) ?? "", /did not make the change.*Login Items/);
  assert.match(new LoginItem(system(ON), "win32").set(false) ?? "", /did not make the change.*Startup/);
});

test("a blocked entry says where to allow it, and can be taken back", () => {
  const waiting = { ...OFF, status: "requires-approval" };
  assert.match(new LoginItem(system(OFF, { after: waiting }), "darwin").set(true) ?? "", /Allow it in System Settings/);
  assert.equal(new LoginItem(system(waiting, { after: OFF }), "darwin").set(false), undefined);
  assert.match(new LoginItem(system(waiting), "darwin").set(false) ?? "", /did not make the change/);
});

test("the system's own error reaches the owner", () => {
  const item = new LoginItem(system(OFF, { refusal: "Operation not permitted" }), "darwin");
  assert.match(item.set(true) ?? "", /refused.*Operation not permitted/);
  assert.equal(item.state(), "off");
});

test("no answer is neither on nor off", (t: TestContext) => {
  const log = t.mock.method(console, "error", () => {});
  const app = {
    ...system(OFF),
    getLoginItemSettings: (): LoginReading => {
      throw Error("no answer");
    },
  };
  const item = new LoginItem(app, "win32");
  assert.equal(item.state(), "unknown");
  assert.match(item.set(true) ?? "", /did not confirm/);
  assert.equal(log.mock.callCount(), 2);
});
