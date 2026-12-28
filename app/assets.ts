import { existsSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";

const PUBLIC = join(import.meta.dirname, "public");

const TYPES: Record<string, string> = {
  ".html": "text/html",
  ".css": "text/css",
  ".js": "text/javascript",
  ".svg": "image/svg+xml",
  ".webmanifest": "application/manifest+json",
};

const FILES: Record<string, string> = {
  "/": "page.html",
  "/desk": "desk.html",
  "/desk.js": "desk.js",
  "/nav.js": "nav.js",
  "/voice.js": "voice.js",
  "/shell.js": "shell.js",
  "/shell.css": "shell.css",
  "/appearance.js": "appearance.js",
  "/language.js": "language.js",
  "/appearance.css": "appearance.css",
  "/manifest.webmanifest": "manifest.webmanifest",
  "/mark.svg": "mark.svg",
};

/** Each adds one feature. The app works without its file, and then its pages do not ask for it. */
const FEATURES = [
  "approvals.js",
  "finder.js",
  "agent.js",
  "settings.js",
  "service-settings.js", // settings.js imports it, so no page has a tag for it
  "outcomes.js",
  "stream.js",
  "call.js",
  "keys.js",
];

export function clientRoutes(): Record<string, () => Response> {
  const present = FEATURES.filter((file) => existsSync(join(PUBLIC, file)));
  const absent = FEATURES.filter((file) => !present.includes(file));
  const files = { ...FILES, ...Object.fromEntries(present.map((file) => [`/${file}`, file])) };
  const routes: Record<string, () => Response> = {};
  for (const [path, file] of Object.entries(files)) {
    const bytes = readFileSync(join(PUBLIC, file));
    const type = TYPES[extname(file)]!;
    const body =
      type === "text/html"
        ? absent.reduce(
            (html, name) => html.replace(`<script src="/${name}" defer></script>\n`, ""),
            bytes.toString(),
          )
        : bytes;
    routes[`GET ${path}`] = () =>
      new Response(body, {
        headers: {
          "content-type": `${type}; charset=utf-8`,
          "cache-control": "no-cache",
          "x-content-type-options": "nosniff",
        },
      });
  }
  return routes;
}
