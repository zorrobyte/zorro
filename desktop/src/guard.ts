/**
 * Applies the policy to the page and its session. Electron is only a type here, so tests can pass stand-ins.
 * Adapted in part from Friday's desktop shell (MIT, see NOTICE.md).
 */
import type { Session, WebContents } from "electron";
import type { Microphone } from "./microphone.ts";
import { classify, mayNavigate, permissionRule, sameOrigin } from "./policy.ts";

/** Chromium's code for a load that was stopped on purpose, also by this guard or a download. */
const ABORTED = -3;

export interface PageActions {
  openHere(url: string): void;
  offerExternal(url: string): void;
  loadFailed(url: string, reason: string): void;
  loaded(): void;
  /** Whether to leave a page that asks to stay open. */
  confirmLeave(): boolean;
}

export function guardPage(contents: WebContents, origin: string, actions: PageActions): void {
  // No second window, ever. Zorro's own links that ask for one open in this window.
  contents.setWindowOpenHandler(({ url }) => {
    const kind = classify(url, origin);
    if (kind === "app") actions.openHere(url);
    else if (kind === "external") actions.offerExternal(url);
    return { action: "deny" };
  });
  const check = (event: { url: string; isMainFrame: boolean; preventDefault(): void }) => {
    if (mayNavigate(event.url, origin, event.isMainFrame)) return;
    event.preventDefault();
    if (event.isMainFrame && classify(event.url, origin) === "external") actions.offerExternal(event.url);
  };
  contents.on("will-frame-navigate", (event) => check(event));
  contents.on("will-redirect", (event) => check(event));
  contents.on("will-attach-webview", (event) => event.preventDefault());
  contents.on("will-prevent-unload", (event) => {
    if (actions.confirmLeave()) event.preventDefault(); // Prevents the prevention: the page closes.
  });
  contents.on("did-navigate", (_event, url) => {
    if (sameOrigin(url, origin)) actions.loaded();
  });
  contents.on("did-fail-load", (_event, code, description, url, isMainFrame) => {
    // The notice page itself has another origin, so its failure can't start a loop.
    if (isMainFrame && code !== ABORTED && sameOrigin(url, origin)) actions.loadFailed(url, description);
  });
  contents.on("render-process-gone", (_event, { reason }) => {
    if (reason !== "clean-exit") actions.loadFailed(`${origin}/`, `The page stopped (${reason})`);
  });
}

export interface Consent {
  /** The owner's earlier answer, or undefined when there is none. */
  saved(): boolean | undefined;
  ask(): Promise<boolean>;
}

export function guardSession(
  session: Session,
  origin: string,
  consent: Consent,
  microphone: Pick<Microphone, "allows" | "request">,
): void {
  let asking: Promise<boolean> | undefined;
  const decide = () => {
    const saved = consent.saved();
    if (saved !== undefined) return Promise.resolve(saved);
    // Several requests at once share one question.
    asking ??= consent.ask().finally(() => {
      asking = undefined;
    });
    return asking;
  };
  session.setPermissionRequestHandler((contents, permission, callback, details) => {
    if (permission === "media") {
      microphone.request(contents, details).then(callback, () => callback(false));
      return;
    }
    const rule = permissionRule(permission);
    if (rule === "deny" || !details.isMainFrame || !sameOrigin(details.requestingUrl, origin)) callback(false);
    else if (rule === "allow") callback(true);
    else decide().then(callback, () => callback(false));
  });
  session.setPermissionCheckHandler((contents, permission, requestingOrigin, details) => {
    if (permission === "media") return microphone.allows(contents, requestingOrigin, details);
    const rule = permissionRule(permission);
    if (rule === "deny" || !sameOrigin(requestingOrigin, origin)) return false;
    return rule === "allow" || consent.saved() === true;
  });
  session.setDevicePermissionHandler(() => false);
  // Electron asks where to save each file, because no path is set here.
  session.on("will-download", (event, item) => {
    if (!sameOrigin(item.getURL(), origin)) event.preventDefault();
  });
}
