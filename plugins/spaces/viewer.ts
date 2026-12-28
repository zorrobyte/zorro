/**
 * How a Space runs without being trusted.
 *
 * Its code runs in a frame with an opaque origin: no cookies, no storage, no access to Zorro's pages and no network.
 * The frame's address serves an empty loader, never the Space itself. The page around it hands the content over with
 * `postMessage`. That matters because a sandbox cannot stop a page from navigating itself, which could carry data
 * out: inside our page `frame-src` blocks that, and opened on its own the loader has nothing to run.
 */
import { randomUUID } from "node:crypto";
import { escapeHtml } from "../library/markdown.ts";
import { MAX_STATE } from "./store.ts";

/** What a Space may load, wherever it runs. A meta tag can carry these too. */
const OFFLINE = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "font-src data:",
  "media-src data: blob:",
  "connect-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "webrtc 'block'",
];
export const FRAME_POLICY = ["sandbox allow-scripts", ...OFFLINE, "frame-ancestors 'self'"].join("; ");

export const FRAME_HTML = `<!doctype html>
<meta charset="utf-8">
<title>Space</title>
<script>
  addEventListener("message", function load(event) {
    const data = event.data;
    if (parent === window || event.source !== parent) return;
    if (data?.zorro !== "space" || data.type !== "open" || typeof data.document !== "string") return;
    removeEventListener("message", load);
    document.open();
    document.write(data.document);
    document.close();
  });
</script>`;

/** Runs in the Space before its own code, as a function, so that code can use any names it likes. */
const RUNTIME = `({ nonce, state, locked }) => {
    const waiting = new Map();
    let next = 0;
    // Not covered by connect-src everywhere, so the usual ways to it are closed as well.
    for (const name of ["RTCPeerConnection", "webkitRTCPeerConnection"])
      Object.defineProperty(window, name, { value: undefined });
    addEventListener("message", (event) => {
      const data = event.data;
      if (event.source !== parent || data?.zorro !== "space" || data.type !== "saved" || data.nonce !== nonce) return;
      const done = waiting.get(data.id);
      waiting.delete(data.id);
      if (data.ok) done?.resolve();
      else done?.reject(new Error(data.error));
    });
    Object.defineProperty(window, "zorro", { value: Object.freeze({
      state: state === undefined ? undefined : JSON.parse(state),
      readOnly: locked !== undefined,
      save(value) {
        if (locked !== undefined) return Promise.reject(new Error(locked));
        const text = JSON.stringify(value);
        if (text === undefined) return Promise.reject(new TypeError("Only JSON values can be saved."));
        return new Promise((resolve, reject) => {
          const id = ++next;
          waiting.set(id, { resolve, reject });
          parent.postMessage({ zorro: "space", type: "save", nonce, id, state: text }, "*");
        });
      },
    }) });
  }`;

export type Content = { html: string; css: string; js: string };
type Setup = {
  title: string;
  /** The saved state as JSON text. */
  state?: string;
  /** Why nothing can be saved, where that is so. */
  locked?: string;
};

// Neither may end the element it is put into. Both escapes mean the same character in a string.
const inlineJs = (js: string) => js.replace(/<(?=\/script|!--)/gi, "\\x3c");
const inlineCss = (css: string) => css.replace(/<(?=\/style)/gi, "\\3c ");

function compose({ html, css, js }: Content, { title, state, locked }: Setup, nonce: string, meta = "") {
  const setup = JSON.stringify({ nonce, state, locked }).replaceAll("<", "\\u003c");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">${meta}
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<script>(${RUNTIME})(${setup});</script>
<style>${inlineCss(css)}</style>
</head>
<body>
${html}
<script>${inlineJs(js)}</script>
</body>
</html>`;
}

/** The document for the frame, with the nonce its messages have to carry. */
export function openSpace(content: Content, setup: Setup) {
  const nonce = randomUUID();
  return { document: compose(content, setup, nonce), nonce };
}

/** One file that opens anywhere, still without network. */
export const exportSpace = (content: Content, title: string, state?: string) =>
  compose(
    content,
    { title, state, locked: "This is a downloaded copy, so changes are not saved." },
    "",
    `\n<meta http-equiv="Content-Security-Policy" content="${OFFLINE.join("; ")}">`,
  );

/**
 * The other side of the frame, for the pages that show one. `play` fills `holder` with a running Space; `save` gets
 * the state as JSON text, one call at a time, and is left out where nothing can be saved.
 */
export const PLAYER = `
  let hearing;
  function stopPlaying() {
    if (hearing) removeEventListener("message", hearing);
    hearing = undefined;
  }
  function play(holder, title, opened, save) {
    stopPlaying();
    const frame = document.createElement("iframe");
    frame.title = title;
    frame.setAttribute("sandbox", "allow-scripts");
    frame.setAttribute("referrerpolicy", "no-referrer");
    let sent = false, pending = 0, last = Promise.resolve();
    frame.onload = () => {
      // Writing the document fires this again, and a Space that navigated away gets nothing.
      if (sent) return;
      sent = true;
      frame.contentWindow.postMessage({ zorro: "space", type: "open", document: opened.document }, "*");
    };
    hearing = (event) => {
      const data = event.data;
      if (event.source !== frame.contentWindow || event.origin !== "null") return;
      if (!data || typeof data !== "object" || data.zorro !== "space" || data.type !== "save") return;
      if (data.nonce !== opened.nonce || !Number.isSafeInteger(data.id) || typeof data.state !== "string") return;
      const { id, state } = data;
      const reply = (ok, error) =>
        frame.contentWindow?.postMessage({ zorro: "space", type: "saved", nonce: opened.nonce, id, ok, error }, "*");
      if (!save) return reply(false, "Nothing can be saved here.");
      if (state.length > ${MAX_STATE}) return reply(false, "The state is too large.");
      if (pending >= 20) return reply(false, "Too many saves at once.");
      pending++;
      last = last.then(() => save(state)).then(() => reply(true), (error) => reply(false, error.message))
        .then(() => { pending--; });
    };
    addEventListener("message", hearing);
    frame.src = "/spaces/frame";
    holder.replaceChildren(frame);
  }
`;
