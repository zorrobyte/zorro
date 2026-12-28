/**
 * The page behind a public link: a small, fixed subset of HTML and CSS that anyone may see without signing in.
 *
 * The source is read strictly and written out again from what was understood. Anything outside the subset is refused
 * rather than removed, so that the page is never quietly something else than its draft. Only comments are left out,
 * because they are often notes that nobody means to publish. The policy forbids the same things once more.
 */
import { escapeHtml } from "../library/markdown.ts";
import { type Failure, fail, MAX_SOURCE } from "./store.ts";
import type { Content } from "./viewer.ts";

/** No scripts, network, forms, pop-ups or origin, whatever the page contains. */
const STATIC = [
  "sandbox",
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "img-src data:",
  "base-uri 'none'",
  "form-action 'none'",
];
export const PUBLIC_POLICY = [...STATIC, "frame-ancestors 'none'"].join("; ");
/** The same page as the owner sees it before approving it, in a frame of the owner's page. */
export const PREVIEW_POLICY = [...STATIC, "frame-ancestors 'self'"].join("; ");

const TAG_NAMES = `a abbr address article aside b bdi bdo blockquote br caption cite code col colgroup dd del details
  dfn div dl dt em figcaption figure footer h1 h2 h3 h4 h5 h6 header hr i img ins kbd li main mark meter nav ol p pre
  progress q rp rt ruby s samp section small span strong sub summary sup table tbody td tfoot th thead time tr u ul
  var wbr`;
const TAGS = new Set(TAG_NAMES.split(/\s+/));
const VOID = new Set(["br", "col", "hr", "img", "wbr"]);
const COMMON = ["class", "dir", "id", "lang", "role", "style", "title"];
const OWN: Record<string, readonly string[]> = {
  a: ["href"],
  col: ["span"],
  colgroup: ["span"],
  details: ["open"],
  img: ["src", "alt", "width", "height"],
  li: ["value"],
  meter: ["value", "min", "max", "low", "high", "optimum"],
  ol: ["start", "reversed", "type"],
  progress: ["value", "max"],
  td: ["colspan", "rowspan", "headers"],
  th: ["colspan", "rowspan", "headers", "scope"],
  time: ["datetime"],
};
const AT_RULES = new Set(["container", "keyframes", "layer", "media", "supports", "-webkit-keyframes"]);

// Used at a position, one piece at a time, so that no source can make them slow.
const CLOSE = /<\/([a-z][a-z0-9-]*)\s*>/iy;
const OPEN = /<([a-z][a-z0-9-]*)/iy;
const ATTRIBUTE = /\s+([a-z][a-z0-9-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/iy;
const END = /\s*(\/?)>/y;

const FRAGMENT = /^#[\w.:-]*$/;
const IMAGE = /^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/]+={0,2}$/i;

const refused = (why: string) => fail(`This can’t become a public page: ${why}`, 422);
const short = (name: string) => name.toLowerCase().slice(0, 40);

/** The CSS without its comments. */
function cleanCss(source: string): string | Failure {
  let css = "";
  let at = 0;
  while (at < source.length) {
    const start = source.indexOf("/*", at);
    css += source.slice(at, start < 0 ? undefined : start);
    if (start < 0) break;
    const end = source.indexOf("*/", start + 2);
    if (end < 0) return refused("a CSS comment is never closed.");
    css += " ";
    at = end + 2;
  }
  // An escape could spell any of the names below, and the other would end the style element.
  if (css.includes("\\") || css.includes("</")) return refused("its CSS contains a backslash or “</”.");
  if (/\b(?:url|src|image|image-set|cross-fade|element|expression)\(/i.test(css))
    return refused("its CSS loads something. Use an img element with a data: address.");
  for (const [, name] of css.matchAll(/@([\w-]*)/g))
    if (!AT_RULES.has(name!.toLowerCase())) return refused(`its CSS uses @${short(name!)}.`);
  return css;
}

/** The value as it may be published. */
function cleanValue(tag: string, name: string, value: string): string | Failure {
  const allowed = COMMON.includes(name) || OWN[tag]?.includes(name) || /^aria-[a-z]+$/.test(name);
  if (!allowed) return refused(`${tag} elements can’t have the attribute ${short(name)}.`);
  if (name === "href" && !FRAGMENT.test(value))
    return refused("links can only lead to a place on the same page, such as #top.");
  if (name === "src" && !IMAGE.test(value))
    return refused("pictures must be PNG, JPEG, GIF or WebP as data: addresses.");
  if (name !== "style") return value;
  // The browser decodes these first, so they could hide something from the check.
  return value.includes("&") ? refused("a style attribute contains “&”.") : cleanCss(value);
}

function cleanHtml(source: string): string | Failure {
  const open: string[] = [];
  let html = "";
  let at = 0;
  const take = (pattern: RegExp) => {
    pattern.lastIndex = at;
    const match = pattern.exec(source);
    if (match) at = pattern.lastIndex;
    return match;
  };
  while (at < source.length) {
    const next = source.indexOf("<", at);
    html += source.slice(at, next < 0 ? undefined : next).replaceAll(">", "&gt;");
    if (next < 0) break;
    at = next;
    if (source.startsWith("<!--", at)) {
      const end = source.indexOf("-->", at + 4);
      if (end < 0) return refused("an HTML comment is never closed.");
      at = end + 3;
      continue;
    }
    const closing = take(CLOSE)?.[1]?.toLowerCase();
    if (closing) {
      if (open.pop() !== closing)
        return refused(`</${short(closing)}> doesn’t match the element that is open there.`);
      html += `</${closing}>`;
      continue;
    }
    const tag = take(OPEN)?.[1]?.toLowerCase();
    if (!tag) return refused("it contains a “<” that starts no element. Write &lt; instead.");
    if (!TAGS.has(tag)) return refused(`${short(tag)} elements aren’t supported.`);
    html += `<${tag}`;
    const names = new Set<string>();
    for (let match = take(ATTRIBUTE); match; match = take(ATTRIBUTE)) {
      const name = match[1]!.toLowerCase();
      if (names.has(name)) return refused(`an element has the attribute ${short(name)} twice.`);
      names.add(name);
      const value = cleanValue(tag, name, match[2] ?? match[3] ?? match[4] ?? "");
      if (typeof value !== "string") return value;
      html += ` ${name}="${value.replaceAll('"', "&quot;")}"`;
    }
    const end = take(END);
    if (!end || (end[1] && !VOID.has(tag))) return refused(`a ${tag} element is not written correctly.`);
    html += ">";
    if (!VOID.has(tag)) open.push(tag);
  }
  return open.length ? refused(`a ${open.at(-1)} element is never closed.`) : html;
}

/** The whole document for a public link, or why there can be none. It never gets to see the saved state. */
export function staticPage(content: Content, title: string): string | Failure {
  if (content.js.trim()) return refused("it uses JavaScript.");
  // Everything but tabs and line ends. Browsers treat some of them in ways of their own.
  if (/[^\P{Cc}\t\n\r]/u.test(content.html + content.css)) return refused("it contains control characters.");
  const html = cleanHtml(content.html);
  if (typeof html !== "string") return html;
  const css = cleanCss(content.css);
  if (typeof css !== "string") return css;
  const document = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${css}</style>
</head>
<body>
${html}
</body>
</html>`;
  if (Buffer.byteLength(document) > MAX_SOURCE) return fail("A public page can be at most 1 MiB.", 413);
  return document;
}

/** What every link shows that is wrong, revoked or was never there, so that nobody can tell which. */
export const NOT_PUBLIC = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Page not found</title>
<p>This page is not available.</p>
</html>`;

/** Where public links lead. Without this option there are none. */
export function publicOriginOf({ publicOrigin }: Record<string, unknown>): string | undefined {
  if (publicOrigin === undefined || publicOrigin === null) return undefined;
  const valid =
    typeof publicOrigin === "string" &&
    publicOrigin.startsWith("https://") &&
    URL.canParse(publicOrigin) &&
    new URL(publicOrigin).origin === publicOrigin;
  if (!valid)
    throw new Error("publicOrigin must be an exact HTTPS origin, such as https://pages.example.com");
  return publicOrigin;
}
