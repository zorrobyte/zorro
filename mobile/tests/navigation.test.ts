import assert from "node:assert/strict";
import { test } from "node:test";
import { backAction, decideNavigation, openScript, resumeUrl } from "../src/policy/navigation.ts";

const origin = "https://zorro.example.com";

test("the page stays on the chosen origin", () => {
  for (const url of [`${origin}/`, `${origin}/desk#goals?goal=1`, `${origin}/spaces?id=1`, "about:blank"])
    assert.equal(decideNavigation(url, origin), "allow", url);
});

test("other sites, mail and phone links leave the app", () => {
  for (const url of [
    "https://example.org/",
    "http://example.org/",
    "http://zorro.example.com/",
    "https://zorro.example.com:8443/",
    "https://zorro.example.com.evil.example/",
    "https://zorro.example.com@evil.example/",
    "mailto:someone@example.org",
    "tel:+15550100",
  ])
    assert.equal(decideNavigation(url, origin), "external", url);
});

test("schemes that run code, read files or start other apps are blocked", () => {
  for (const url of [
    "javascript:alert(1)",
    "file:///etc/hosts",
    "content://media/1",
    "data:text/html,hi",
    `blob:${origin}/1`,
    "intent://scan/#Intent;scheme=zxing;end",
    "market://details?id=x",
    "itms-apps://x",
    "https://user:pass@zorro.example.com/",
    "not a url",
    "",
  ])
    assert.equal(decideNavigation(url, origin), "block", url);
});

test("a frame can show content but never opens another app", () => {
  for (const url of [`${origin}/files`, "https://example.org/", "about:srcdoc", `blob:${origin}/1`, "data:,x"])
    assert.equal(decideNavigation(url, origin, false), "allow", url);
  for (const url of ["http://example.org/", "mailto:a@example.org", "tel:1", "intent://x", "javascript:1"])
    assert.equal(decideNavigation(url, origin, false), "block", url);
});

test("a retry returns to the same page, or to the start page when it cannot be reopened", () => {
  assert.equal(resumeUrl(`${origin}/desk#feed`, origin), `${origin}/desk#feed`);
  for (const url of [undefined, "", `${origin}/session`, `${origin}/logout`, "https://example.org/", "about:blank"])
    assert.equal(resumeUrl(url, origin), `${origin}/`, String(url));
});

test("the open script cannot carry another address or extra code", () => {
  assert.equal(openScript(`${origin}/files/1`, origin), `location.assign("${origin}/files/1"); true;`);
  assert.equal(openScript("javascript:alert(1)", origin), `location.assign("${origin}/"); true;`);
  const script = openScript(`${origin}/x");alert(1);("`, origin);
  const literal = script.slice("location.assign(".length, -"); true;".length);
  assert.ok(JSON.parse(literal).startsWith(`${origin}/x`));
});

test("back closes the setup, then goes back in the page, then leaves", () => {
  assert.equal(backAction({ changingServer: true, canGoBack: true }), "close-setup");
  assert.equal(backAction({ changingServer: false, canGoBack: true }), "page-back");
  assert.equal(backAction({ changingServer: false, canGoBack: false }), "leave");
});
