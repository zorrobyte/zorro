/**
 * The owner's gallery at /gallery. It keeps nothing itself: the library, workspace and spaces plugins hold the files, and
 * the render plugin holds the images that are being made.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Plugin } from "../../src/plugin.ts";
import { PAGE, PAGE_POLICY } from "./page.ts";

const HEADERS = {
  "cache-control": "no-cache",
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
};

const asset = (name: string, type: string) => {
  const text = readFileSync(join(import.meta.dirname, name), "utf8");
  return () => new Response(text, { headers: { ...HEADERS, "content-type": `${type}; charset=utf-8` } });
};

const plugin: Plugin = () => ({
  routes: {
    "GET /gallery": () =>
      new Response(PAGE, {
        headers: {
          ...HEADERS,
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": PAGE_POLICY,
        },
      }),
    "GET /gallery/app.js": asset("app.js", "text/javascript"),
    "GET /gallery/model.js": asset("model.js", "text/javascript"),
    "GET /gallery/renders.js": asset("renders.js", "text/javascript"),
    "GET /gallery/style.css": asset("style.css", "text/css"),
  },
});
export default plugin;
