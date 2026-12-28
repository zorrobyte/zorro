import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import type { Session, WebContents } from "electron";
import { guardSession } from "../src/guard.ts";
import { GESTURE_MS, Microphone } from "../src/microphone.ts";
import type { SystemAccess } from "../src/policy.ts";
import { SettingsStore } from "../src/settings.ts";

const ORIGIN = "https://zorro.example";
const REQUEST = { isMainFrame: true, requestingUrl: `${ORIGIN}/desk`, securityOrigin: `${ORIGIN}/`, mediaTypes: ["audio"] };
const CHECK = { isMainFrame: true, requestingUrl: `${ORIGIN}/desk`, securityOrigin: `${ORIGIN}/`, mediaType: "audio" };

type Request = (contents: unknown, permission: string, callback: (allowed: boolean) => void, details: object) => void;
type Check = (contents: unknown, permission: string, origin: string, details: object) => boolean;

/** The real guard, microphone and settings file, with stand-ins for Electron and the system. */
function setup(t: TestContext, { chosen = true, system = "allowed" as SystemAccess } = {}) {
  const home = mkdtempSync(join(tmpdir(), "zorro-microphone-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const settings = new SettingsStore(join(home, "settings.json"));
  const choose = (on: boolean) => settings.update({ microphone: { ...settings.value.microphone, [ORIGIN]: on } });
  if (chosen) choose(true);

  const contents = new EventEmitter();
  const state = { system, focused: true, time: 1000, asked: 0, dropped: 0, changed: 0 };
  let answer = Promise.withResolvers<boolean>();
  const microphone = new Microphone(contents as unknown as WebContents, ORIGIN, {
    chosen: () => settings.value.microphone[ORIGIN] === true,
    focused: () => state.focused,
    system: () => state.system,
    askSystem: () => {
      state.asked++;
      answer = Promise.withResolvers<boolean>();
      return answer.promise;
    },
    systemChanged: () => state.changed++,
    dropPage: () => state.dropped++,
    now: () => state.time,
  });

  let request!: Request;
  let check!: Check;
  const session = Object.assign(new EventEmitter(), {
    setPermissionRequestHandler: (handler: Request) => (request = handler),
    setPermissionCheckHandler: (handler: Check) => (check = handler),
    setDevicePermissionHandler: () => {},
  });
  const consent = { saved: () => undefined, ask: () => assert.fail("asked about notifications") };
  guardSession(session as unknown as Session, ORIGIN, consent, microphone);

  return {
    contents,
    microphone,
    settings,
    state,
    choose,
    gesture: (type = "mouseDown") => contents.emit("input-event", {}, { type }),
    navigate: () => contents.emit("did-navigate", {}, `${ORIGIN}/`),
    answer: (allowed: boolean) => answer.resolve(allowed),
    fail: () => answer.reject(Error("no answer")),
    request: (details: object = {}, from: unknown = contents, permission = "media") =>
      new Promise<boolean>((resolve) => request(from, permission, resolve, { ...REQUEST, ...details })),
    check: (details: object = {}, from: unknown = contents, origin = `${ORIGIN}/`) =>
      check(from, "media", origin, { ...CHECK, ...details }),
  };
}

test("the microphone is off until the owner turns it on, and asking changes nothing", async (t) => {
  const mic = setup(t, { chosen: false, system: "ask" });
  mic.gesture();
  assert.equal(await mic.request(), false);
  assert.equal(mic.check(), false);
  assert.equal(mic.state.asked, 0);
  assert.deepEqual(mic.settings.value.microphone, {});
  mic.state.system = "allowed";
  assert.equal(await mic.request(), false);
  mic.choose(true);
  assert.equal(await mic.request(), true);
  assert.equal(mic.check(), true);
});

test("a yes for another address does not count", async (t) => {
  const mic = setup(t, { chosen: false });
  mic.settings.update({ microphone: { "https://other.example": true } });
  mic.gesture();
  assert.equal(await mic.request(), false);
});

test("only sound can be asked for, never the camera or the screen", async (t) => {
  const mic = setup(t);
  mic.gesture();
  for (const mediaTypes of [["video"], ["audio", "video"], [], undefined])
    assert.equal(await mic.request({ mediaTypes }), false, String(mediaTypes));
  assert.equal(await mic.request({}, mic.contents, "display-capture"), false);
  for (const mediaType of ["video", "unknown", undefined]) assert.equal(mic.check({ mediaType }), false, mediaType);
  assert.equal(await mic.request(), true);
});

test("frames, other sites and other pages of the session are refused", async (t) => {
  const mic = setup(t);
  mic.gesture();
  const foreign = "https://frame.example/";
  assert.equal(await mic.request({ isMainFrame: false }), false);
  assert.equal(await mic.request({ isMainFrame: false, requestingUrl: foreign, securityOrigin: foreign }), false);
  assert.equal(await mic.request({ requestingUrl: foreign }), false);
  assert.equal(await mic.request({ securityOrigin: foreign }), false);
  assert.equal(await mic.request({ requestingUrl: "about:blank" }), false);
  assert.equal(await mic.request({}, new EventEmitter()), false);

  assert.equal(mic.check({ isMainFrame: false }), false);
  assert.equal(mic.check({ requestingUrl: undefined }), false);
  assert.equal(mic.check({ securityOrigin: foreign }), false);
  assert.equal(mic.check({}, mic.contents, foreign), false);
  assert.equal(mic.check({}, null), false);
  assert.equal(mic.check({}, new EventEmitter()), false);
  assert.equal(mic.check(), true);
});

test("a request needs a recent click or key in the window in use", async (t) => {
  const mic = setup(t);
  assert.equal(await mic.request(), false);
  for (const type of ["mouseMove", "mouseWheel", "mouseEnter"]) mic.gesture(type);
  assert.equal(await mic.request(), false);

  mic.gesture("rawKeyDown");
  mic.state.time += GESTURE_MS;
  assert.equal(await mic.request(), true);
  mic.state.time += 1;
  assert.equal(await mic.request(), false);

  mic.gesture();
  mic.state.focused = false;
  assert.equal(await mic.request(), false);
});

test("a click on one page does not count for the next", async (t) => {
  const mic = setup(t);
  mic.gesture();
  mic.navigate();
  assert.equal(await mic.request(), false);
  mic.gesture();
  assert.equal(await mic.request(), true);
});

test("the system is asked only on use, and once for several requests", async (t) => {
  const mic = setup(t, { chosen: false, system: "ask" });
  mic.choose(true);
  mic.gesture();
  assert.equal(mic.check(), false);
  assert.equal(mic.state.asked, 0);
  const both = Promise.all([mic.request(), mic.request()]);
  assert.equal(mic.state.asked, 1);
  // The owner may take their time.
  mic.state.time += 10 * GESTURE_MS;
  mic.answer(true);
  assert.deepEqual(await both, [true, true]);
  assert.ok(mic.state.changed > 0);
});

test("a no from the system, or no answer, is a no", async (t) => {
  const mic = setup(t, { system: "ask" });
  mic.gesture();
  const refused = mic.request();
  mic.answer(false);
  assert.equal(await refused, false);
  const failed = mic.request();
  mic.fail();
  assert.equal(await failed, false);
  assert.equal(mic.state.asked, 2);

  mic.state.system = "blocked";
  assert.equal(await mic.request(), false);
  assert.equal(mic.check(), false);
  assert.equal(mic.state.asked, 2);
  mic.microphone.revoke();
  assert.equal(mic.state.dropped, 0);
});

test("an answer that comes after a change of mind or page is not used", async (t) => {
  const mic = setup(t, { system: "ask" });
  mic.gesture();
  const off = mic.request();
  mic.choose(false);
  mic.microphone.revoke();
  mic.answer(true);
  assert.equal(await off, false);

  mic.choose(true);
  for (const end of [mic.navigate, () => mic.contents.emit("render-process-gone", {}, { reason: "crashed" })]) {
    mic.gesture();
    const late = mic.request();
    end();
    mic.answer(true);
    assert.equal(await late, false);
  }
  mic.microphone.revoke();
  assert.equal(mic.state.dropped, 0);
});

test("turning it off ends a page that got the microphone, and only then", async (t) => {
  const mic = setup(t);
  mic.microphone.revoke();
  assert.equal(mic.state.dropped, 0);

  mic.gesture();
  assert.equal(await mic.request(), true);
  // Moving within the page keeps its recordings.
  mic.contents.emit("did-navigate-in-page", {}, `${ORIGIN}/desk#goals`, true);
  mic.choose(false);
  mic.microphone.revoke();
  assert.equal(mic.state.dropped, 1);
  assert.equal(await mic.request(), false);
  assert.equal(mic.check(), false);

  mic.navigate();
  mic.microphone.revoke();
  assert.equal(mic.state.dropped, 1);
});
