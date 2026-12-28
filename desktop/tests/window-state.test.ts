/** Adapted from Friday's desktop shell (MIT, see NOTICE.md). */
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_SIZE, MIN_SIZE, parseWindowState, restoreBounds } from "../src/window-state.ts";

const primary = { x: 0, y: 0, width: 2560, height: 1400 };
const right = { x: 2560, y: 0, width: 1920, height: 1040 };

test("the first start is centred", () => {
  assert.deepEqual(restoreBounds(null, [primary, right], primary), { x: 640, y: 270, ...DEFAULT_SIZE });
});

test("a window returns to a second display", () => {
  const saved = { x: 2700, y: 100, width: 1200, height: 800 };
  assert.deepEqual(restoreBounds(saved, [primary, right], primary), saved);
});

test("a window from an unplugged display is centred at its old size", () => {
  const saved = { x: 2700, y: 100, width: 1200, height: 800 };
  assert.deepEqual(restoreBounds(saved, [primary], primary), { x: 680, y: 300, width: 1200, height: 800 });
});

test("a window always fits the display", () => {
  assert.deepEqual(restoreBounds({ x: -200, y: -50, width: 4000, height: 3000 }, [primary], primary), primary);
  assert.deepEqual(restoreBounds({ x: 10, y: 20, width: 100, height: 100 }, [primary], primary), { x: 10, y: 20, ...MIN_SIZE });
  const tiny = { x: 0, y: 0, width: 320, height: 400 };
  assert.deepEqual(restoreBounds(null, [tiny], tiny), tiny);
});

test("damaged bounds are ignored", () => {
  const bounds = { x: 1, y: 2, width: 3, height: 4 };
  assert.deepEqual(parseWindowState({ bounds, maximized: true, extra: 1 }), { bounds, maximized: true });
  assert.deepEqual(parseWindowState({ bounds, maximized: "yes" }), { bounds, maximized: false });
  for (const bad of [
    null,
    undefined,
    "text",
    {},
    { bounds: null },
    { bounds: { ...bounds, x: "1" } },
    { bounds: { ...bounds, y: Number.NaN } },
    { bounds: { ...bounds, x: 1.5 } },
    { bounds: { ...bounds, x: 2 ** 40 } },
    { bounds: { ...bounds, width: 0 } },
    { bounds: { ...bounds, height: -4 } },
  ])
    assert.equal(parseWindowState(bad), null, JSON.stringify(bad));
});
