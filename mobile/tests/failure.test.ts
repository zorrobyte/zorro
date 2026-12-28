import assert from "node:assert/strict";
import { test } from "node:test";
import { httpFailure, loadFailure } from "../src/policy/failure.ts";

test("a replaced load or a download is not a failure", () => {
  assert.equal(loadFailure({ code: -999, domain: "NSURLErrorDomain" }), undefined);
  assert.equal(loadFailure({ code: 102, domain: "WebKitErrorDomain" }), undefined);
});

test("iOS and Android codes lead to the same explanation", () => {
  assert.equal(loadFailure({ code: -1009 })?.title, "You are offline");
  for (const [ios, android] of [
    [-1003, -2],
    [-1001, -8],
    [-1202, -11],
    [-1004, -6],
  ] as const)
    assert.deepEqual(loadFailure({ code: ios }), loadFailure({ code: android }));
});

test("a certificate error is recognised from its description", () => {
  const failure = loadFailure({ code: 3, description: "SSL error: The certificate authority is not trusted" });
  assert.equal(failure?.title, "The connection is not secure");
});

test("an unknown code still gives an explanation", () => {
  assert.equal(loadFailure({ code: 12345 })?.title, "Zorro could not be reached");
});

test("the sign-in page and ordinary misses stay visible", () => {
  for (const status of [400, 401, 404, 405]) assert.equal(httpFailure(status), undefined, String(status));
});

test("a refused address and an unavailable server are explained", () => {
  assert.match(httpFailure(403)?.detail ?? "", /ZORRO_ORIGIN/);
  for (const status of [500, 502, 503]) assert.match(httpFailure(status)?.detail ?? "", new RegExp(`${status}`));
});
