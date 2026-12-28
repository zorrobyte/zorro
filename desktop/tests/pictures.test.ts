import assert from "node:assert/strict";
import { test } from "node:test";
import { drawMark } from "../src/icon.ts";
import { noticePage } from "../src/notice.ts";

function pixel(size: number, style: "tile" | "template", x: number, y: number): number[] {
  const { data } = drawMark(size, style);
  return [...data.subarray((y * size + x) * 4, (y * size + x) * 4 + 4)];
}

test("the mark has clear corners, a rust tile and a light letter", () => {
  assert.equal(drawMark(100, "tile").data.length, 100 * 100 * 4);
  assert.deepEqual(pixel(100, "tile", 0, 0), [0, 0, 0, 0]);
  assert.deepEqual(pixel(100, "tile", 50, 10), [0x21, 0x3a, 0xab, 255]); // blue, green, red, alpha
  assert.deepEqual(pixel(100, "tile", 50, 27), [0xf2, 0xfb, 0xff, 255]);
});

test("the menu bar version is a black letter on nothing", () => {
  assert.deepEqual(pixel(36, "template", 18, 1), [0, 0, 0, 0]);
  assert.deepEqual(pixel(36, "template", 18, 18), [0, 0, 0, 255]);
});

test("the notice leads back to the page and has no way to run code", () => {
  const page = noticePage("https://zorro.example/desk?a=1&b=2#goals", "<img src=x onerror=alert(1)>");
  assert.ok(page.startsWith("data:text/html;charset=utf-8,"));
  const html = decodeURIComponent(page.slice(page.indexOf(",") + 1));
  assert.match(html, /default-src 'none'/);
  assert.match(html, /<a href="https:\/\/zorro\.example\/desk\?a=1&#38;b=2#goals">/);
  assert.doesNotMatch(html, /<img|<script/);
});
