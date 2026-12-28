/**
 * What the page may do. No Electron at run time, so plain Node can test it.
 * Adapted in part from Friday's desktop shell (MIT, see NOTICE.md).
 */
import type { WebPreferences } from "electron";

/** Zorro's app process in local mode. */
export const DEFAULT_ORIGIN = "http://127.0.0.1:7802";
const LOOPBACK = ["127.0.0.1", "localhost"];

/** There is no preload script, so the page has no bridge to this process at all. */
export const WEB_PREFERENCES = {
  sandbox: true,
  contextIsolation: true,
  nodeIntegration: false,
  nodeIntegrationInWorker: false,
  nodeIntegrationInSubFrames: false,
  webSecurity: true,
  allowRunningInsecureContent: false,
  webviewTag: false,
  navigateOnDragDrop: false,
} satisfies WebPreferences;

/** The exact origin of a Zorro address: HTTPS anywhere, plain HTTP only on this machine. */
export function parseOrigin(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw Error("Zorro's address must be a full web address, such as https://zorro.example");
  }
  // The address is not repeated in errors, because it could hold a password.
  if (url.username || url.password) throw Error("Zorro's address must not contain a user name or password");
  if (url.pathname !== "/" || url.search || url.hash)
    throw Error("Zorro's address must be only an origin, without a path");
  if (url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.includes(url.hostname)))
    return url.origin;
  throw Error("Zorro's address must use HTTPS, or HTTP on 127.0.0.1 or localhost");
}

/** `--origin=` wins over ZORRO_DESKTOP_ORIGIN, which wins over the settings file. */
export function resolveOrigin(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  saved: string | null,
): string {
  const flag = "--origin=";
  const given = argv.find((arg) => arg.startsWith(flag))?.slice(flag.length);
  return parseOrigin(given ?? (env.ZORRO_DESKTOP_ORIGIN || saved || DEFAULT_ORIGIN));
}

export function sameOrigin(url: string, origin: string): boolean {
  return URL.canParse(url) && new URL(url).origin === origin;
}

/** "app" stays in the window, "external" may be offered to the browser, "blocked" goes nowhere. */
export function classify(url: string, origin: string): "app" | "external" | "blocked" {
  if (!URL.canParse(url) || url.length > 8192) return "blocked";
  // By scheme first: a blob: address has the origin of the page that made it.
  if (!["https:", "http:"].includes(new URL(url).protocol)) return "blocked";
  return sameOrigin(url, origin) ? "app" : "external";
}

export function mayNavigate(url: string, origin: string, isMainFrame: boolean): boolean {
  return classify(url, origin) === "app" || (!isMainFrame && /^about:(blank|srcdoc)$/.test(url));
}

/** Everything that is not listed is refused, including microphone, camera, screen, location and devices. */
export function permissionRule(permission: string): "allow" | "ask" | "deny" {
  if (permission === "notifications") return "ask";
  // Writing text after a click on "Copy". Reading the clipboard is refused.
  return permission === "clipboard-sanitized-write" ? "allow" : "deny";
}

/** On macOS the Dock brings a hidden window back. Elsewhere only the tray can. */
export function hidesOnClose(state: {
  platform: string;
  quitting: boolean;
  closeToTray: boolean;
  hasTray: boolean;
}): boolean {
  if (state.quitting) return false;
  return state.platform === "darwin" || (state.closeToTray && state.hasTray);
}
