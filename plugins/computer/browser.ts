/**
 * A real Chromium with a profile of its own, driven through playwright-core.
 *
 * It gets a home directory, environment and network path made for it, so it finds none of the host's keyrings, browser
 * profiles, environment variables or private addresses. It presents itself as what it is: nothing here hides automation.
 */
import { accessSync, constants } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Dialog, Download, ElementHandle, Frame, Page } from "playwright-core";
import { type Network, openNetwork } from "./network.ts";
import { type Cookie, type PageView, safeName, type Target } from "./policy.ts";

export const VIEWPORT = { width: 1280, height: 800 };

/** A type alias, not an interface: it is stored in a document, and only aliases count as JSON objects. */
export type SavedFile = {
  id: string;
  name: string;
  size: number;
  site: string;
  at: number;
};

export type OwnerInput =
  | { type: "click"; x: number; y: number }
  | { type: "scroll"; x: number; y: number; dy: number }
  | { type: "text"; text: string }
  | { type: "key"; key: string }
  | { type: "open"; url: string }
  | { type: "back" }
  | { type: "forward" }
  | { type: "reload" };

export interface PageDialog {
  type: string;
  message: string;
  value: string;
}

export interface BrowserEvents {
  /** Whether the owner, rather than Zorro, is using the browser right now. */
  owner(): boolean;
  /** A dialog of the page while the owner is in control. */
  dialog(dialog: PageDialog): Promise<{ accept: boolean; text?: string }>;
  /** A file the owner downloaded. */
  downloaded(file: SavedFile): void;
  /** The browser went away without being asked. */
  closed(): void;
}

export interface BrowserSettings {
  /** Everything the browser keeps is below this directory. */
  directory: string;
  executable: string;
  timezone: string;
  blockedHosts: readonly string[];
}

export interface Browser {
  url(): string;
  title(): Promise<string>;
  navigate(url: string): Promise<void>;
  inspect(): Promise<PageView>;
  /** The target as it is now, scrolled into view; undefined when it is gone. */
  target(ref: string): Promise<Target | undefined>;
  click(ref: string): Promise<void>;
  type(ref: string, text: string, submit: boolean): Promise<void>;
  download(ref: string): Promise<SavedFile>;
  /** A JPEG of the view. `mask` covers private fields. */
  screenshot(mask?: boolean): Promise<Buffer>;
  input(input: OwnerInput): Promise<void>;
  /** How many of them the browser took. */
  importCookies(cookies: Cookie[]): Promise<number>;
  /** What happened on the side since the last call, such as a dialog. */
  notes(): string[];
  /** Keep logins that would otherwise end with the browser. */
  save(): Promise<void>;
  close(): Promise<void>;
}

export type OpenBrowser = (settings: BrowserSettings, events: BrowserEvents) => Promise<Browser>;

export const downloadPath = (directory: string, id: string) => join(directory, "downloads", id);

/** Removes every login, cookie and cached page. Downloaded files stay. */
export async function clearProfile(directory: string) {
  for (const name of ["profile", "home", "tmp", "session.json"])
    await rm(join(directory, name), { recursive: true, force: true });
}

const ACTION_TIMEOUT = 10_000;
const PAGE_TIMEOUT = 30_000;
const DOWNLOAD_TIMEOUT = 5 * 60_000;
const MAX_DOWNLOAD = 500 * 1024 * 1024;
const MAX_TARGETS = 400;
const MAX_TEXT = 200_000;
const MAX_TABS = 8;
const PRIVATE_FIELDS =
  'input[type="password"], input[autocomplete="one-time-code"], input[autocomplete^="cc-"]';
const CAPTCHA =
  /recaptcha\/(api2|enterprise)\/(anchor|bframe)|hcaptcha\.com|challenges\.cloudflare\.com|arkoselabs\.com|funcaptcha\.com|captcha-delivery\.com/;

async function within<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  const timer = new AbortController();
  promise.catch(() => {});
  try {
    return await Promise.race([
      promise,
      delay(ms, undefined, { signal: timer.signal }).then(() => {
        throw new Error(message);
      }),
    ]);
  } finally {
    timer.abort();
  }
}

/** Playwright's messages carry a call log; the first line says what went wrong. */
function plain(error: unknown): Error {
  const text = String(error instanceof Error ? error.message : error).split("\n")[0]!;
  if (/ERR_TUNNEL_CONNECTION_FAILED|ERR_PROXY_CONNECTION_FAILED/.test(text))
    return new Error("The site could not be reached. Private networks are out of bounds for the browser.");
  if (/not attached|detached|Execution context was destroyed/.test(text))
    return new Error("The page changed. Inspect it again.");
  if (/Timeout .*exceeded/i.test(text)) return new Error("The page did not respond in time.");
  return new Error(text.replace(/^\w+\.\w+: /, ""));
}

// The next two functions run inside the page, so they can use nothing from this file.

function findControls(limit: number) {
  const wanted =
    "a[href], button, input:not([type=hidden]):not([type=file]), select, textarea, summary, [contenteditable=''], [contenteditable=true], [role=button], [role=link], [role=checkbox], [role=radio], [role=switch], [role=tab], [role=menuitem], [role=option], [role=combobox], [role=textbox], [onclick]";
  const found: Element[] = [];
  const visit = (root: Document | ShadowRoot) => {
    for (const node of root.querySelectorAll("*")) {
      if (found.length >= limit) return;
      if (node.matches(wanted) && node.checkVisibility({ visibilityProperty: true })) {
        const box = node.getBoundingClientRect();
        if (box.width > 0 && box.height > 0) found.push(node);
      }
      if (node.shadowRoot) visit(node.shadowRoot);
    }
  };
  visit(document);
  return found;
}

function readControl(node: Element) {
  const clean = (text: string | null | undefined) => (text ?? "").replace(/\s+/g, " ").trim().slice(0, 160);
  const field = node as HTMLInputElement;
  const tag = node.localName;
  const type = tag === "input" || tag === "button" ? field.type : "";
  const pressed = ["button", "submit", "image", "reset"].includes(type);
  const toggled = type === "checkbox" || type === "radio";
  const editable =
    (tag === "input" && !pressed && !toggled) ||
    tag === "textarea" ||
    tag === "select" ||
    field.isContentEditable;
  const labelledBy = (node.getAttribute("aria-labelledby") ?? "")
    .split(/\s+/)
    .map((id) => (id ? document.getElementById(id)?.textContent : ""))
    .join(" ");
  // biome-ignore lint: useDomNodeTextContent would add hidden text, and only what a person can see may be read here
  const visible = field.innerText;
  const shown = tag === "input" ? (pressed ? field.value : "") : editable ? "" : visible;
  const hints = [
    node.getAttribute("aria-label"),
    labelledBy,
    // biome-ignore lint: useDomNodeTextContent would add the hidden text of a label
    ...Array.from(field.labels ?? [], (label) => label.innerText),
    node.getAttribute("placeholder"),
    node.getAttribute("alt"),
    node.querySelector("img[alt]")?.getAttribute("alt"),
    node.getAttribute("title"),
  ]
    .map((text) => clean(text))
    .filter(Boolean);
  const autocomplete = node.getAttribute("autocomplete") ?? "";
  const secret =
    editable &&
    (type === "password" ||
      /one-time-code|password|^cc-|\bcc-/.test(autocomplete) ||
      /passw|passcode|\botp\b|\b[2m]fa\b|one.?time|(verification|security|auth\w*|login|sms).?code|\bcv[vc]\b|card.?(number|no\b)/i.test(
        [...hints, field.name, node.id].join(" "),
      ));
  const role =
    node.getAttribute("role") ||
    (tag === "a"
      ? "link"
      : pressed || tag === "button" || tag === "summary"
        ? "button"
        : toggled
          ? type
          : tag === "select"
            ? "menu"
            : editable
              ? "field"
              : "control");
  const value =
    !editable || secret
      ? ""
      : tag === "select"
        ? ((node as HTMLSelectElement).selectedOptions[0]?.text ?? "")
        : (field.value ?? visible);
  return {
    role,
    name: clean(shown) || hints[0] || "",
    hints: [...new Set(hints)].slice(0, 4),
    href: tag === "a" ? (node as HTMLAnchorElement).href : "",
    value: clean(value),
    checked: toggled ? field.checked : undefined,
    disabled: field.disabled === true || node.getAttribute("aria-disabled") === "true",
    editable,
    secret,
    submits: Boolean(field.form) && (type === "submit" || type === "image"),
  };
}

function toTarget(ref: string, raw: ReturnType<typeof readControl>): Target {
  const { href, value, checked, ...rest } = raw;
  return {
    ref,
    ...rest,
    ...(href ? { href } : {}),
    ...(value ? { value } : {}),
    ...(checked === undefined ? {} : { checked }),
  };
}

async function loadPlaywright() {
  try {
    return await import("playwright-core");
  } catch {
    throw new Error("The npm package playwright-core is not installed.");
  }
}

export const openBrowser: OpenBrowser = async (settings, events) => {
  const { directory, executable } = settings;
  try {
    accessSync(executable, constants.X_OK);
  } catch {
    throw new Error(`There is no program to run at ${executable}. Set computer.executable to a Chromium.`);
  }
  const { chromium } = await loadPlaywright();
  const folder = (name: string) => join(directory, name);
  for (const name of ["", "profile", "home", "tmp", "downloads"])
    await mkdir(folder(name), { recursive: true, mode: 0o700 });

  const network: Network = await openNetwork({ blockedHosts: settings.blockedHosts });
  const context = await chromium
    .launchPersistentContext(folder("profile"), {
      executablePath: executable,
      headless: true,
      chromiumSandbox: true,
      viewport: VIEWPORT,
      timezoneId: settings.timezone,
      acceptDownloads: true,
      downloadsPath: folder("tmp"),
      proxy: { server: network.url, bypass: "<-loopback>" },
      // Replaces the environment, so Zorro's keys and the desktop's session bus are not inherited.
      env: {
        PATH: "/usr/local/bin:/usr/bin:/bin",
        LANG: "en_US.UTF-8",
        HOME: folder("home"),
        XDG_CONFIG_HOME: folder("home/.config"),
        XDG_CACHE_HOME: folder("home/.cache"),
        TMPDIR: folder("tmp"),
      },
      args: [
        // Everything goes through the proxy: no direct lookups, no QUIC, no peer connections around it.
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
        "--disable-quic",
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
        "--password-store=basic",
      ],
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
      timeout: PAGE_TIMEOUT,
    })
    .catch(async (error) => {
      await network.close();
      throw new Error(`Chromium did not start: ${plain(error).message}`);
    });

  let page: Page;
  let closing = false;
  let counter = 0;
  let expected: PromiseWithResolvers<Download> | undefined;
  let notes: string[] = [];
  const statuses = new WeakMap<Page, number>();
  const handles = new Map<string, ElementHandle<Element>>();

  const keep = async (download: Download): Promise<SavedFile> => {
    const id = crypto.randomUUID();
    const path = downloadPath(directory, id);
    try {
      const failure = await within(download.failure(), DOWNLOAD_TIMEOUT, "The download took too long.");
      if (failure) throw new Error(`The download failed: ${failure}`);
      await download.saveAs(path);
      const { size } = await stat(path);
      if (size > MAX_DOWNLOAD) throw new Error("The file is larger than 500 MB, so it was not kept.");
      const { origin } = new URL(download.url());
      return {
        id,
        name: safeName(download.suggestedFilename()),
        size,
        site: origin === "null" ? "" : origin,
        at: Date.now(),
      };
    } catch (error) {
      await download.cancel().catch(() => {});
      await rm(path, { force: true });
      throw plain(error);
    } finally {
      await download.delete().catch(() => {});
    }
  };

  const onDownload = async (download: Download) => {
    if (expected) {
      expected.resolve(download);
      expected = undefined;
    } else if (events.owner()) events.downloaded(await keep(download));
    else {
      await download.cancel();
      notes.push(
        `The page started downloading ${JSON.stringify(safeName(download.suggestedFilename()))}, which was stopped. Use browser_download on its link to ask for it.`,
      );
    }
  };

  const onDialog = async (dialog: Dialog) => {
    if (dialog.type() === "beforeunload") return dialog.accept();
    if (events.owner()) {
      const answer = await events.dialog({
        type: dialog.type(),
        message: dialog.message().slice(0, 2_000),
        value: dialog.defaultValue(),
      });
      return answer.accept ? dialog.accept(answer.text) : dialog.dismiss();
    }
    const message = JSON.stringify(dialog.message().slice(0, 500));
    if (dialog.type() === "alert") {
      notes.push(`The page showed a message: ${message}.`);
      return dialog.accept();
    }
    notes.push(
      `The page asked ${message} and got the answer Cancel. If it has to be OK, ask the owner to take over.`,
    );
    return dialog.dismiss();
  };

  const attach = (opened: Page) => {
    page = opened;
    opened.on("dialog", (dialog) => void onDialog(dialog).catch(() => {}));
    opened.on(
      "download",
      (download) => void onDownload(download).catch((error) => notes.push(plain(error).message)),
    );
    opened.on("response", (response) => {
      try {
        if (response.request().isNavigationRequest() && response.frame() === opened.mainFrame())
          statuses.set(opened, response.status());
      } catch {
        // A response without a frame is not the page.
      }
    });
    opened.on("close", () => {
      if (page !== opened || closing) return;
      const last = context.pages().at(-1);
      if (last) page = last;
      else void context.newPage().catch(() => {});
    });
    const tabs = context.pages();
    if (tabs.length > MAX_TABS) void tabs[0]!.close().catch(() => {});
  };
  context.on("page", attach);
  context.on("close", () => {
    if (closing) return;
    closing = true;
    void network.close();
    events.closed();
  });

  const sessionFile = folder("session.json");
  const save = async () => {
    // Chromium drops cookies without an end date when it closes, and with them many logins.
    const cookies = (await context.cookies()).filter((cookie) => cookie.expires === -1);
    await writeFile(sessionFile, JSON.stringify(cookies), { mode: 0o600 });
  };
  try {
    await context.addCookies(JSON.parse(await readFile(sessionFile, "utf8")));
  } catch {
    // None were saved.
  }
  const first = context.pages()[0];
  if (first) attach(first);
  else page = await context.newPage();

  const settle = async () => {
    await page.waitForLoadState("load", { timeout: 4_000 }).catch(() => {});
    await delay(300);
  };

  const held = (ref: string) => {
    const handle = handles.get(ref);
    if (!handle) throw new Error(`There is no control ${ref} on the page now. Inspect it again.`);
    return handle;
  };

  /** Runs one step and reports trouble in plain words. */
  const step = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      throw plain(error);
    }
  };

  /** Frames worth reading. Advertising and tracking frames are mostly invisible. */
  const frames = async () => {
    const readable: Frame[] = [];
    let captcha = false;
    for (const frame of page.frames().slice(0, 40)) {
      if (frame !== page.mainFrame()) {
        const box = await frame
          .frameElement()
          .then((element) => element.boundingBox())
          .catch(() => null);
        if (!box || box.width < 30 || box.height < 30) continue;
      }
      if (CAPTCHA.test(frame.url())) captcha ||= !frame.url().includes("size=invisible");
      else readable.push(frame);
    }
    return { readable, captcha };
  };

  const read = async (): Promise<PageView> => {
    for (const handle of handles.values()) void handle.dispose().catch(() => {});
    handles.clear();
    const { readable, captcha } = await frames();
    const texts: string[] = [];
    const targets: Target[] = [];
    let more = false;
    for (const frame of readable) {
      try {
        // biome-ignore lint: useDomNodeTextContent would add hidden text, scripts and styles, and lose the line breaks
        texts.push(await frame.evaluate(() => document.body?.innerText ?? ""));
        const list = await frame.evaluateHandle(findControls, MAX_TARGETS + 1 - targets.length);
        for (const item of (await list.getProperties()).values()) {
          const handle = item.asElement() as ElementHandle<Element> | null;
          if (!handle) continue;
          if (targets.length >= MAX_TARGETS) {
            more = true;
            break;
          }
          // References are never reused, so an old one cannot point at something new.
          const ref = `e${++counter}`;
          targets.push(toTarget(ref, await handle.evaluate(readControl)));
          handles.set(ref, handle);
        }
        await list.dispose();
      } catch (error) {
        if (frame === page.mainFrame()) throw error;
      }
    }
    const status = statuses.get(page);
    return {
      url: page.url(),
      title: await page.title(),
      ...(status === undefined ? {} : { status }),
      text: texts
        .join("\n\n")
        .replace(/[ \t]+/g, " ")
        .replace(/\s*\n\s*\n\s*/g, "\n\n")
        .trim()
        .slice(0, MAX_TEXT),
      targets,
      more,
      captcha,
    };
  };

  return {
    url: () => page.url(),
    title: () => within(page.title(), 1_000, "The page is busy.").catch(() => ""),
    navigate: (url) =>
      step(async () => {
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: PAGE_TIMEOUT }).catch((error) => {
          // An address that is a file: the download handler has already left a note.
          if (!/Download is starting|ERR_ABORTED/.test(String(error))) throw error;
        });
        await settle();
      }),
    inspect: () =>
      step(async () => {
        const reading = () => within(read(), PAGE_TIMEOUT, "The page did not respond in time.");
        try {
          return await reading();
        } catch (error) {
          // Pages often redirect just after loading.
          if (!/context was destroyed|navigation|detached/i.test(String(error))) throw error;
          await settle();
          return reading();
        }
      }),
    async target(ref) {
      const handle = handles.get(ref);
      if (!handle) return undefined;
      try {
        await handle.scrollIntoViewIfNeeded({ timeout: ACTION_TIMEOUT });
        const box = await handle.boundingBox();
        const target = toTarget(ref, await handle.evaluate(readControl));
        return box ? { ...target, box } : target;
      } catch {
        return undefined;
      }
    },
    click: (ref) =>
      step(async () => {
        await held(ref).click({ timeout: ACTION_TIMEOUT });
        await settle();
      }),
    type: (ref, text, submit) =>
      step(async () => {
        const handle = held(ref);
        if (await handle.evaluate((node) => node.localName === "select"))
          await handle.selectOption({ label: text }, { timeout: ACTION_TIMEOUT });
        else await handle.fill(text, { timeout: ACTION_TIMEOUT });
        if (submit) {
          await handle.press("Enter", { timeout: ACTION_TIMEOUT });
          await settle();
        }
      }),
    download: (ref) =>
      step(async () => {
        const waiting = Promise.withResolvers<Download>();
        expected = waiting;
        try {
          await held(ref).click({ timeout: ACTION_TIMEOUT });
          return await keep(await within(waiting.promise, PAGE_TIMEOUT, "No download started."));
        } finally {
          if (expected === waiting) expected = undefined;
        }
      }),
    screenshot: (mask = false) =>
      step(() =>
        page.screenshot({
          type: "jpeg",
          quality: 60,
          timeout: 5_000,
          ...(mask ? { mask: page.frames().map((frame) => frame.locator(PRIVATE_FIELDS)) } : {}),
        }),
      ),
    input: (input) =>
      step(async () => {
        const work = async () => {
          if (input.type === "click") await page.mouse.click(input.x, input.y);
          else if (input.type === "scroll") {
            await page.mouse.move(input.x, input.y);
            await page.mouse.wheel(0, input.dy);
          } else if (input.type === "text") {
            if (input.text.length > 500) await page.keyboard.insertText(input.text);
            else await page.keyboard.type(input.text);
          } else if (input.type === "key") await page.keyboard.press(input.key);
          else if (input.type === "open")
            await page.goto(input.url, { waitUntil: "commit", timeout: PAGE_TIMEOUT });
          else if (input.type === "back") await page.goBack({ waitUntil: "commit" });
          else if (input.type === "forward") await page.goForward({ waitUntil: "commit" });
          else await page.reload({ waitUntil: "commit" });
        };
        // A click that opens a dialog ends only when the dialog is answered, which is another request.
        const working = work();
        working.catch(() => {});
        await Promise.race([working, delay(3_000)]);
      }),
    async importCookies(cookies) {
      let taken = cookies.length;
      try {
        await context.addCookies(cookies);
      } catch {
        // One bad cookie refuses the whole list, so find out which.
        taken = 0;
        for (const cookie of cookies)
          await context.addCookies([cookie]).then(
            () => taken++,
            () => {},
          );
      }
      await save();
      return taken;
    },
    notes() {
      const taken = notes;
      notes = [];
      return taken;
    },
    save,
    async close() {
      if (closing) return;
      await save().catch(() => {});
      closing = true;
      try {
        await context.close();
      } finally {
        await network.close();
      }
    },
  };
};
