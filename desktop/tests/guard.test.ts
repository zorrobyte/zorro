import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import type { Session, WebContents } from "electron";
import { type Consent, guardPage, guardSession } from "../src/guard.ts";

const ORIGIN = "https://zorro.example";

type Open = (details: { url: string }) => { action: string };

class FakeContents extends EventEmitter {
  open: Open = () => ({ action: "allow" });
  setWindowOpenHandler(handler: Open) {
    this.open = handler;
  }
}

function page(leave = false) {
  const contents = new FakeContents();
  const calls: string[] = [];
  guardPage(contents as unknown as WebContents, ORIGIN, {
    openHere: (url) => calls.push(`here ${url}`),
    offerExternal: (url) => calls.push(`offer ${url}`),
    loadFailed: (url, reason) => calls.push(`failed ${url} ${reason}`),
    loaded: () => calls.push("loaded"),
    confirmLeave: () => leave,
  });
  /** Whether the event was stopped. */
  const emit = (name: string, details: object = {}) => {
    let stopped = false;
    contents.emit(name, { ...details, preventDefault: () => (stopped = true) });
    return stopped;
  };
  return { contents, calls, emit };
}

test("no link opens a second window", () => {
  const { contents, calls } = page();
  for (const url of [`${ORIGIN}/file?id=1`, "https://example.com/", "file:///etc/passwd", "about:blank"])
    assert.deepEqual(contents.open({ url }), { action: "deny" });
  assert.deepEqual(calls, [`here ${ORIGIN}/file?id=1`, "offer https://example.com/"]);
});

test("links and redirects can't leave Zorro", () => {
  for (const event of ["will-frame-navigate", "will-redirect"]) {
    const { calls, emit } = page();
    assert.equal(emit(event, { url: `${ORIGIN}/desk`, isMainFrame: true }), false);
    assert.equal(emit(event, { url: "https://example.com/", isMainFrame: true }), true);
    assert.equal(emit(event, { url: "file:///etc/passwd", isMainFrame: true }), true);
    // A frame is stopped without a question.
    assert.equal(emit(event, { url: "https://frame.example/", isMainFrame: false }), true);
    assert.deepEqual(calls, ["offer https://example.com/"], event);
  }
});

test("webviews are refused, and a page can only ask to stay open", () => {
  assert.equal(page().emit("will-attach-webview"), true);
  assert.equal(page(true).emit("will-prevent-unload"), true);
  assert.equal(page(false).emit("will-prevent-unload"), false);
});

test("only a real failure of Zorro's own page counts", () => {
  const { contents, calls } = page();
  const fail = (code: number, url: string, main: boolean) => contents.emit("did-fail-load", {}, code, "REFUSED", url, main);
  fail(-102, `${ORIGIN}/desk`, true);
  fail(-3, `${ORIGIN}/desk`, true);
  fail(-102, `${ORIGIN}/frame`, false);
  fail(-102, "data:text/html,notice", true);
  contents.emit("did-navigate", {}, "data:text/html,notice");
  contents.emit("did-navigate", {}, `${ORIGIN}/desk`);
  contents.emit("render-process-gone", {}, { reason: "clean-exit" });
  contents.emit("render-process-gone", {}, { reason: "crashed" });
  assert.deepEqual(calls, [`failed ${ORIGIN}/desk REFUSED`, "loaded", `failed ${ORIGIN}/ The page stopped (crashed)`]);
});

type Request = (
  contents: null,
  permission: string,
  callback: (allowed: boolean) => void,
  details: { isMainFrame: boolean; requestingUrl: string },
) => void;
type Check = (contents: null, permission: string, origin: string) => boolean;

class FakeSession extends EventEmitter {
  request!: Request;
  check!: Check;
  device!: () => boolean;
  setPermissionRequestHandler(handler: Request) {
    this.request = handler;
  }
  setPermissionCheckHandler(handler: Check) {
    this.check = handler;
  }
  setDevicePermissionHandler(handler: () => boolean) {
    this.device = handler;
  }
}

function session(consent: Consent) {
  const fake = new FakeSession();
  // The microphone has its own tests.
  guardSession(fake as unknown as Session, ORIGIN, consent, { allows: () => false, request: async () => false });
  const request = (permission: string, requestingUrl = `${ORIGIN}/`, isMainFrame = true) =>
    new Promise<boolean>((resolve) => fake.request(null, permission, resolve, { isMainFrame, requestingUrl }));
  return { fake, request };
}

test("notifications need the owner's answer, asked once", async () => {
  let answer: boolean | undefined;
  let asked = 0;
  const { fake, request } = session({
    saved: () => answer,
    ask: async () => {
      asked++;
      answer = true;
      return true;
    },
  });
  assert.equal(fake.check(null, "notifications", ORIGIN), false);
  assert.deepEqual(await Promise.all([request("notifications"), request("notifications")]), [true, true]);
  assert.equal(asked, 1);
  assert.equal(fake.check(null, "notifications", `${ORIGIN}/`), true);
  answer = false;
  assert.equal(await request("notifications"), false);
  assert.equal(fake.check(null, "notifications", ORIGIN), false);
  assert.equal(asked, 1);
});

test("a question that fails counts as no", async () => {
  const { request } = session({ saved: () => undefined, ask: () => Promise.reject(Error("closed")) });
  assert.equal(await request("notifications"), false);
});

test("other permissions, origins, frames and devices are refused without asking", async () => {
  const { fake, request } = session({ saved: () => undefined, ask: () => assert.fail("asked") });
  assert.equal(await request("media"), false);
  assert.equal(await request("geolocation"), false);
  assert.equal(await request("notifications", "https://example.com/"), false);
  assert.equal(await request("notifications", `${ORIGIN}/`, false), false);
  assert.equal(await request("clipboard-sanitized-write", "https://example.com/"), false);
  assert.equal(await request("clipboard-sanitized-write"), true);
  assert.equal(fake.check(null, "clipboard-read", ORIGIN), false);
  assert.equal(fake.check(null, "clipboard-sanitized-write", ORIGIN), true);
  assert.equal(fake.check(null, "clipboard-sanitized-write", ""), false);
  assert.equal(fake.device(), false);
});

test("only Zorro's own files can be downloaded", () => {
  const { fake } = session({ saved: () => undefined, ask: async () => false });
  const stopped = (url: string) => {
    let prevented = false;
    fake.emit("will-download", { preventDefault: () => (prevented = true) }, { getURL: () => url });
    return prevented;
  };
  assert.equal(stopped(`${ORIGIN}/library/file?id=1`), false);
  assert.equal(stopped(`blob:${ORIGIN}/1-2`), false);
  assert.equal(stopped("https://example.com/setup.exe"), true);
  assert.equal(stopped("data:text/plain,a"), true);
});
