/** The gateway's sign-ins: who is signed in, the page at /devices that ends them, and the brake on wrong keys. */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { clearTimeout, setTimeout } from "node:timers";

export const LIFETIME = 7 * 86400000;
/** One more sign-in ends the session that has gone the longest without a request. */
export const MAX_SESSIONS = 20;
/** Wrong access keys in one window, from everyone together, before sign-in pauses for the rest of it. */
export const MAX_FAILURES = 10;
export const FAILURE_WINDOW = 60_000;
const MAX_REVOKE = 1024;

interface Session {
  /** Names the session on the page. Unlike the token in the cookie, it gives no access. */
  id: string;
  label: string;
  signedIn: number;
  lastRequest: number;
  expires: number;
  work: Work;
  timer: NodeJS.Timeout;
}

/**
 * What cuts off each request under way. Plain functions rather than a shared signal, because they also keep alive what
 * they stop: a signal that depends on something garbage collected never fires.
 */
export type Work = Set<() => void>;

const BROWSERS: [RegExp, string][] = [
  [/Electron\//, "Desktop app"],
  [/Edg(?:e|A|iOS)?\//, "Edge"],
  [/OPR\//, "Opera"],
  [/SamsungBrowser\//, "Samsung Internet"],
  [/Firefox\/|FxiOS\//, "Firefox"],
  [/Chrome\/|CriOS\//, "Chrome"],
  [/Safari\//, "Safari"],
];
const SYSTEMS: [RegExp, string][] = [
  [/iPhone/, "iPhone"],
  [/iPad/, "iPad"],
  [/Android/, "Android"],
  [/Windows/, "Windows"],
  [/CrOS/, "ChromeOS"],
  [/Macintosh/, "Mac"],
  [/Linux/, "Linux"],
];

/** Only these few words are kept of a User-Agent: enough to recognise a device, too little to track one. */
export function deviceLabel(userAgent: string | null) {
  const match = (known: [RegExp, string][]) => known.find(([pattern]) => pattern.test(userAgent ?? ""))?.[1];
  return `${match(BROWSERS) ?? "Unknown browser"} on ${match(SYSTEMS) ?? "unknown system"}`;
}

/** Sessions by the token in their cookie. They live in memory, so a restart of the app ends them all. */
export function sessionStore() {
  const sessions = new Map<string, Session>();
  /** Also cuts off the session's open streams, uploads and downloads. */
  const end = (token: string) => {
    const session = sessions.get(token);
    if (!session) return;
    sessions.delete(token);
    clearTimeout(session.timer);
    for (const stop of session.work) stop();
  };
  const endWhere = (matches: (session: Session, token: string) => boolean) => {
    const ending = [...sessions].filter(([token, session]) => matches(session, token));
    for (const [token] of ending) end(token);
    return ending.length;
  };
  return {
    end,
    endWhere,
    has: (token: string) => sessions.has(token),
    /** Starts a session and returns its token. */
    open(userAgent: string | null) {
      while (sessions.size >= MAX_SESSIONS) {
        const [quietest] = [...sessions].sort(([, a], [, b]) => a.lastRequest - b.lastRequest);
        end(quietest![0]);
      }
      const token = randomBytes(32).toString("hex");
      const now = Date.now();
      sessions.set(token, {
        id: randomUUID(),
        label: deviceLabel(userAgent),
        signedIn: now,
        lastRequest: now,
        expires: now + LIFETIME,
        work: new Set(),
        timer: setTimeout(end, LIFETIME, token).unref(),
      });
      return token;
    },
    /** The session a request belongs to, if it is still open. */
    use(token: string) {
      const now = Date.now();
      // The timers stand still while the machine sleeps.
      endWhere(({ expires }) => expires <= now);
      const session = sessions.get(token);
      if (session) session.lastRequest = now;
      return session;
    },
    /** What the page shows, with the session that asks first. */
    list: (current: string) =>
      [...sessions]
        .map(([token, { id, label, signedIn, lastRequest, expires }]) => ({
          id,
          label,
          current: token === current,
          signedIn,
          lastRequest,
          expires,
        }))
        .sort((a, b) => Number(b.current) - Number(a.current) || b.lastRequest - a.lastRequest),
  };
}
export type SessionStore = ReturnType<typeof sessionStore>;

/**
 * Counts wrong keys for the whole gateway. Behind the proxy every request comes from this machine, and a forwarding
 * header says whatever its sender likes, so there is no address to count by.
 */
export function signInThrottle() {
  let failures = 0;
  let until = 0;
  return {
    /** Seconds until a key is looked at again, or 0. */
    wait() {
      const left = until - Date.now();
      // More than a window left means that the clock was set back.
      if (left <= 0 || left > FAILURE_WINDOW) failures = 0;
      return failures < MAX_FAILURES ? 0 : Math.ceil(left / 1000);
    },
    failed() {
      if (failures++ === 0) until = Date.now() + FAILURE_WINDOW;
    },
  };
}

/** The body of a small request. An oversized one is not read to its end and gives undefined. */
export async function readSmall(request: Request, limit: number) {
  const reader = request.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let size = 0;
  let body = "";
  while (size <= limit) {
    const { done, value } = await reader.read();
    if (done) return body;
    size += value.byteLength;
    body += decoder.decode(value, { stream: true });
  }
  return undefined;
}

const json = (value: unknown, status = 200) =>
  Response.json(value, {
    status,
    headers: { "cache-control": "no-store", "cross-origin-resource-policy": "same-origin" },
  });

/** What a request wants to end: one session or a group. Undefined if it does not say so clearly, and confirm it. */
function chosen(text: string | undefined): { id?: string; scope?: "others" | "all" } | undefined {
  let body: { id?: unknown; scope?: unknown; confirm?: unknown } | null;
  try {
    body = JSON.parse(text ?? "");
  } catch {
    return undefined;
  }
  if (body?.confirm !== true) return undefined;
  const { id, scope } = body;
  if (typeof id === "string" && scope === undefined) return { id };
  if (id === undefined && (scope === "others" || scope === "all")) return { scope };
  return undefined;
}

const METHODS: Record<string, string> = { "/devices/data": "GET", "/devices/revoke": "POST" };

/**
 * Answers for what the page at /devices calls, and returns undefined for every other path. The gateway has checked the
 * origin and the session by then. Without `sessions`, in local mode, there is no sign-in and so nothing to end.
 */
export async function deviceRoutes(request: Request, current: string, sessions?: SessionStore) {
  const method = METHODS[new URL(request.url).pathname];
  if (!method) return undefined;
  if (request.method !== method) return new Response(null, { status: 405, headers: { allow: method } });
  const overview = () => ({ remote: !!sessions, devices: sessions?.list(current) ?? [] });
  if (method === "GET") return json(overview());
  if (!sessions) return json({ error: "Zorro runs in local mode, where nobody signs in." }, 409);

  const text = await readSmall(request, MAX_REVOKE);
  // Another device can have ended this session while its request was still arriving.
  if (!sessions.has(current)) return new Response("Sign in again", { status: 401 });
  const target = chosen(text);
  if (!target) return json({ error: "Choose what to sign out, and confirm it." }, 400);
  const { id, scope } = target;
  const ended = sessions.endWhere((session, token) =>
    id === undefined ? scope === "all" || token !== current : session.id === id,
  );
  if (!sessions.has(current)) return json({ ended, signedOut: true });
  if (id !== undefined && !ended) return json({ error: "That device is already signed out." }, 404);
  return json({ ended, signedOut: false, ...overview() });
}

// Colours come from shell.css.
const STYLE = `
  * { box-sizing: border-box; } [hidden] { display: none !important; }
  body { margin: 0 auto; max-width: 720px; padding: 0 16px calc(24px + env(safe-area-inset-bottom));
    background: var(--bg); color: var(--fg); font: 16px/1.5 system-ui, sans-serif; }
  a { color: var(--go); text-decoration: none; }
  header { display: flex; align-items: center; gap: 12px; padding: 12px 0; border-bottom: 1px solid var(--line); }
  h1 { font-size: 18px; margin: 0; }
  ul { list-style: none; margin: 0; padding: 0; }
  li { display: flex; align-items: center; gap: 12px; padding: 12px 0; border-bottom: 1px solid var(--line); }
  li div { flex: 1; min-width: 0; }
  .dim { color: var(--dim); font-size: 14px; margin: 0; }
  .row { display: flex; flex-wrap: wrap; gap: 8px; margin: 20px 0; }
  button { font: inherit; font-size: 15px; font-weight: 600; color: var(--fg); background: var(--mine); border: 0;
    border-radius: 12px; padding: 0 16px; min-height: 44px; cursor: pointer; }
  button:disabled { opacity: .5; cursor: default; }
  .danger, #note.bad { color: var(--bad); }
  :focus-visible { outline: 2px solid var(--go); outline-offset: 1px; }
  #note { min-height: 24px; margin: 12px 0; }
`;

// The script must not contain backslashes, backticks or a dollar sign before a brace: they mean something here.
const SCRIPT = `
  const $ = (id) => document.getElementById(id);
  const el = (tag, props, ...kids) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...kids);
    return node;
  };
  const when = (time) => new Date(time).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
  const note = (text, bad) => { $("note").textContent = text; $("note").className = bad ? "bad" : ""; };
  let busy = false;

  async function call(path, body) {
    let response;
    try {
      response = await fetch(path, body && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    } catch {
      throw new Error("Couldn’t reach Zorro. Try again.");
    }
    if (response.status === 401) {
      location.replace("/");
      throw new Error("You are signed out.");
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "Something went wrong. Try again.");
    return data;
  }

  function draw({ remote, devices }) {
    $("local").hidden = remote;
    $("remote").hidden = !remote;
    $("others").disabled = devices.length < 2;
    $("devices").replaceChildren(...devices.map((device) => {
      const name = device.current ? device.label + " (this device)" : device.label;
      const button = el("button", { type: "button", textContent: "Sign out" });
      button.setAttribute("aria-label", "Sign out " + name + ", signed in " + when(device.signedIn));
      button.onclick = () => revoke(
        device.current ? "Sign out this device?" : "Sign out " + device.label + ", signed in " + when(device.signedIn) + "?",
        { id: device.id });
      return el("li", {}, el("div", {}, el("strong", { textContent: name }),
        el("p", { className: "dim", textContent: "Signed in " + when(device.signedIn) + " · last request " + when(device.lastRequest) + " · expires " + when(device.expires) })),
        button);
    }));
  }

  async function load() {
    if (busy) return;
    try {
      const data = await call("/devices/data");
      if (!busy) draw(data);
    } catch (error) {
      note(error.message, true);
    }
  }
  async function revoke(question, target) {
    if (busy || !confirm(question + " Open streams, uploads and downloads there stop at once.")) return;
    busy = true;
    note("Signing out…");
    try {
      const result = await call("/devices/revoke", { ...target, confirm: true });
      if (result.signedOut) return location.replace("/");
      draw(result);
      note(result.ended === 1 ? "Signed out 1 device." : "Signed out " + result.ended + " devices.");
      busy = false;
    } catch (error) {
      busy = false;
      await load();
      note(error.message, true);
    }
  }
  $("others").onclick = () => revoke("Sign out every device but this one?", { scope: "others" });
  $("all").onclick = () => revoke("Sign out every device, this one too?", { scope: "all" });
  document.addEventListener("visibilitychange", () => { if (!document.hidden) load(); });
  load();
`;

const PAGE = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Devices · Zorro</title>
<link rel="icon" href="/mark.svg"><link rel="stylesheet" href="/shell.css">
<style>${STYLE}</style>
<header><a href="/">← Chat</a><h1>Devices</h1></header>
<main>
  <p id="note" role="status"></p>
  <p id="local" hidden>Zorro runs in local mode. Only this computer can open it and nobody signs in, so there are no devices to manage.</p>
  <div id="remote" hidden>
    <ul id="devices"></ul>
    <div class="row"><button type="button" id="others">Sign out other devices</button><button type="button" id="all" class="danger">Sign out everywhere</button></div>
    <p class="dim">A sign-in lasts ${LIFETIME / 86400000} days, and at most ${MAX_SESSIONS} are open at a time. Anyone who has the access key can sign in again, so change the key if it is no longer secret.</p>
  </div>
</main>
<script>${SCRIPT}</script>
</html>`;

const PAGE_POLICY = [
  "default-src 'none'",
  `script-src 'sha256-${createHash("sha256").update(SCRIPT).digest("base64")}'`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

export const devicesPage = () =>
  new Response(PAGE, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": PAGE_POLICY,
    },
  });
