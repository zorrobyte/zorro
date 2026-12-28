import assert from "node:assert/strict";
import { test } from "node:test";
import { parseOrigin, savedOrigin } from "../src/policy/origin.ts";

test("an address becomes its exact HTTPS origin", () => {
  for (const [input, origin] of [
    ["https://zorro.example.com", "https://zorro.example.com"],
    ["  zorro.example.com  ", "https://zorro.example.com"],
    ["HTTPS://Zorro.Example.com/desk?x=1#goals", "https://zorro.example.com"],
    ["https://zorro.example.com:443/", "https://zorro.example.com"],
    ["zorro.example.com:8443", "https://zorro.example.com:8443"],
    ["zorro.example.com/spaces?id=1", "https://zorro.example.com"],
    ["https://[fd00::1]:8443", "https://[fd00::1]:8443"],
    ["https://xn--bcher-kva.example", "https://xn--bcher-kva.example"],
  ] as const)
    assert.deepEqual(parseOrigin(input), { ok: true, origin }, input);
});

test("anything that is not a plain HTTPS address is refused", () => {
  for (const input of [
    "",
    "   ",
    "http://zorro.example.com",
    "ftp://zorro.example.com",
    "file:///etc/hosts",
    "javascript:alert(1)",
    "https://",
    "https://zorro example.com",
    "https:\\\\zorro.example.com",
    "https://zorro.example.com:99999",
    `https://${"a".repeat(3000)}.example`,
  ])
    assert.equal(parseOrigin(input).ok, false, input);
});

test("credentials are refused and not repeated in the message", () => {
  for (const input of ["https://ross:hunter2@zorro.example.com", "ross:hunter2@zorro.example.com"]) {
    const parsed = parseOrigin(input);
    assert.equal(parsed.ok, false);
    assert.ok(!parsed.ok && /password/.test(parsed.error) && !parsed.error.includes("hunter2"));
  }
});

test("a saved value must still be an exact origin", () => {
  assert.equal(savedOrigin("https://zorro.example.com"), "https://zorro.example.com");
  for (const value of [null, "", "http://zorro.example.com", "https://zorro.example.com/", "zorro.example.com"])
    assert.equal(savedOrigin(value), undefined, String(value));
});
