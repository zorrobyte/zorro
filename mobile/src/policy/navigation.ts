import { parseUrl } from "./origin.ts";

/** Stay in the app, hand over to the system browser or mail app, or do nothing. */
export type Decision = "allow" | "external" | "block";

const EXTERNAL = new Set(["https:", "http:", "mailto:", "tel:"]);
const EMPTY = new Set(["about:blank", "about:srcdoc"]);
/** Local content that a page may preview in a frame. */
const FRAME_ONLY = new Set(["blob:", "data:"]);
/**
 * Addresses that are no page to return to. The first two only answer a form post. The others are the owner's private
 * downloads, which a retry must not start again without the question that the settings ask.
 */
const NOT_PAGES = new Set(["/session", "/logout", "/threads/export", "/knowledge/export"]);

export const homeUrl = (origin: string) => `${origin}/`;

function ownUrl(value: string, origin: string) {
  const url = parseUrl(value);
  // `blob:https://host/id` has the origin of its page, so the scheme counts too.
  return url?.protocol === "https:" && url.origin === origin && !url.username && !url.password ? url : undefined;
}

/**
 * The page itself only ever shows the chosen origin. A frame may load other HTTPS content, which the server's
 * content policy limits, but it can never open another app. Only iOS tells frames apart. When that is unknown,
 * pass `true`: the frame then follows the rules of the page.
 */
export function decideNavigation(value: string, origin: string, topFrame = true): Decision {
  if (EMPTY.has(value) || ownUrl(value, origin)) return "allow";
  const url = parseUrl(value);
  if (!url) return "block";
  if (!topFrame) return url.protocol === "https:" || FRAME_ONLY.has(url.protocol) ? "allow" : "block";
  // Only an address of our own with credentials in it still has this origin here.
  if (url.origin === origin) return "block";
  return EXTERNAL.has(url.protocol) ? "external" : "block";
}

/** Where to continue after a failure: the same page if it can be opened again, otherwise the start page. */
export function resumeUrl(value: string | undefined, origin: string): string {
  const url = value === undefined ? undefined : ownUrl(value, origin);
  return url && !NOT_PAGES.has(url.pathname) ? url.href : homeUrl(origin);
}

/** Script that opens one of the server's own pages in the current view and keeps its history. */
export function openScript(value: string, origin: string): string {
  return `location.assign(${JSON.stringify(resumeUrl(value, origin))}); true;`;
}

export type BackAction = "close-setup" | "page-back" | "leave";

/** What Android's back button does. "leave" lets the system put the app away. */
export function backAction(state: { changingServer: boolean; canGoBack: boolean }): BackAction {
  if (state.changingServer) return "close-setup";
  return state.canGoBack ? "page-back" : "leave";
}
