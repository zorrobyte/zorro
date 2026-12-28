/**
 * Help & support at /help: a guide to this installation, and a report about a problem that the owner can save.
 *
 * There is nobody at the other end. The report is made in the browser and only leaves it as a file or a copy that the
 * owner takes along. This plugin has no route that accepts anything, stores nothing and logs nothing.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sendJson } from "../../src/http.ts";
import type { Plugin } from "../../src/plugin.ts";
import { diagnose } from "./diagnostics.ts";
import { PAGE, PAGE_POLICY } from "./page.ts";

const HEADERS = { "cache-control": "no-cache", "x-content-type-options": "nosniff" };

const asset = (name: string, type: string) => {
  const text = readFileSync(join(import.meta.dirname, name), "utf8");
  return () => new Response(text, { headers: { ...HEADERS, "content-type": `${type}; charset=utf-8` } });
};

export interface HelpOptions {
  /** Milliseconds the status plugin has to answer. It gives memory five seconds of its own. */
  timeout?: number;
}

/** The plugin with its time limit; tests bring their own. */
export const createHelp =
  ({ timeout = 8_000 }: HelpOptions = {}): Plugin =>
  (zorro) => ({
    routes: {
      "GET /help": () =>
        new Response(PAGE, {
          headers: {
            ...HEADERS,
            "content-type": "text/html; charset=utf-8",
            "content-security-policy": PAGE_POLICY,
          },
        }),
      "GET /help/app.js": asset("app.js", "text/javascript"),
      "GET /help/report.js": asset("report.js", "text/javascript"),
      "GET /help/style.css": asset("style.css", "text/css"),
      "GET /help/data": async () => sendJson(await diagnose(zorro, timeout)),
    },
  });

export default createHelp();
