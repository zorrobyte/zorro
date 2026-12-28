/**
 * Moves what another assistant knows about the owner into Hindsight, at /import-memory.
 *
 * This plugin gives out the prompt and reads the pasted answer. It stores nothing. The page checks and imports each
 * chosen statement through the memory plugin's /knowledge routes, which screen it again.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Plugin } from "../../src/plugin.ts";
import { readJson, sendJson } from "../actions/json.ts";
import { MAX_PASTE, PAGE, PAGE_POLICY } from "./page.ts";
import { preview } from "./parse.ts";

// The longest paste still fits when every character is sent as a six-byte escape.
const MAX_BODY = MAX_PASTE * 6 + 1024;

const HEADERS = { "cache-control": "no-cache", "x-content-type-options": "nosniff" };

const asset = (name: string, type: string) => {
  const text = readFileSync(join(import.meta.dirname, name), "utf8");
  return () => new Response(text, { headers: { ...HEADERS, "content-type": `${type}; charset=utf-8` } });
};

const plugin: Plugin = (zorro) => ({
  routes: {
    "GET /import-memory": () =>
      new Response(PAGE, {
        headers: {
          ...HEADERS,
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": PAGE_POLICY,
        },
      }),
    "GET /import-memory/app.js": asset("app.js", "text/javascript"),
    "GET /import-memory/style.css": asset("style.css", "text/css"),

    "POST /import-memory/preview": async (request) => {
      const text = (await readJson(request, MAX_BODY))?.text;
      if (typeof text !== "string" || !text.trim())
        return sendJson({ error: "Paste the answer of your other assistant first." }, 400);
      if (text.length > MAX_PASTE)
        return sendJson({ error: "This is too long. Paste it in smaller parts." }, 413);
      const result = preview(text, zorro.config.owner);
      if (!result.items.length)
        return sendJson({ error: "No facts found in this text. Paste the whole list." }, 422);
      return sendJson(result);
    },
  },
});
export default plugin;
