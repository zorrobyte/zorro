/** The one browser while it runs: started when needed, closed when idle, and what is known about its page. */
import type { Browser, BrowserSettings, OpenBrowser, PageDialog, SavedFile } from "./browser.ts";
import { messageOf } from "./results.ts";

const IDLE = 15 * 60_000;

export interface Session {
  readonly browser: Browser | undefined;
  /** Being started. */
  readonly opening: boolean;
  /** Why the browser is not running, when it should be. */
  readonly trouble: string | undefined;
  /** A dialog of the page that waits for the owner. */
  readonly dialog: (PageDialog & { settle(answer: { accept: boolean; text?: string }): void }) | undefined;
  title: string;
  /** The site that is turning Zorro away. */
  blocked: { site: string; reason: string } | undefined;
  /** Zorro is in the middle of a step, so the owner's input has to wait. */
  acting: boolean;
  /** The task at work. */
  task: string | undefined;
  /** The task at work, for a line of history. */
  ofTask(): { taskId?: string };
  /** The browser, started if it is not running. */
  use(): Promise<Browser>;
  shut(): Promise<void>;
}

export function createSession(options: {
  open: OpenBrowser;
  settings: BrowserSettings;
  closing: AbortSignal;
  /** Whether the owner, rather than Zorro, is using the browser right now. */
  ownerControls(): boolean;
  /** Whether someone or something still needs the browser. */
  needed(): boolean;
  /** A file the owner downloaded. */
  downloaded(file: SavedFile): void;
  /** The browser went away, and its page with it. */
  emptied(): void;
  changed(): void;
  log(message: string): void;
}): Session {
  const { open, settings, closing, changed, log } = options;
  let browser: Browser | undefined;
  let opening: Promise<Browser> | undefined;
  let trouble: string | undefined;
  let dialog: Session["dialog"];
  let idle: ReturnType<typeof setTimeout> | undefined;

  const rest = () => {
    clearTimeout(idle);
    idle = setTimeout(() => {
      if (options.needed()) rest();
      else void session.shut();
    }, IDLE);
    idle.unref();
  };

  const gone = () => {
    browser = undefined;
    opening = undefined;
    session.title = "";
    session.blocked = undefined;
    dialog?.settle({ accept: false });
    options.emptied();
    changed();
  };

  const session: Session = {
    get browser() {
      return browser;
    },
    get opening() {
      return opening !== undefined && browser === undefined;
    },
    get trouble() {
      return trouble;
    },
    get dialog() {
      return dialog;
    },
    title: "",
    blocked: undefined,
    acting: false,
    task: undefined,
    ofTask: () => (session.task ? { taskId: session.task } : {}),
    async use() {
      closing.throwIfAborted();
      rest();
      if (!opening) {
        trouble = undefined;
        const starting: Promise<Browser> = open(settings, {
          owner: options.ownerControls,
          dialog: (asked) =>
            new Promise((resolve) => {
              dialog = {
                ...asked,
                settle: (answer) => {
                  dialog = undefined;
                  resolve(answer);
                  changed();
                },
              };
              changed();
            }),
          downloaded: options.downloaded,
          closed: () => {
            if (opening !== starting) return;
            trouble = "The browser stopped unexpectedly. It starts again when it is needed.";
            gone();
          },
        });
        opening = starting;
        changed();
        try {
          const started = await starting;
          // It may have been shut down, or have crashed, while it was starting.
          if (opening === starting) browser = started;
        } catch (error) {
          if (opening === starting) opening = undefined;
          trouble = messageOf(error);
          log(trouble);
          throw error;
        } finally {
          changed();
        }
      }
      return opening ?? Promise.reject(new Error("The browser was closed."));
    },
    async shut() {
      clearTimeout(idle);
      const current = await opening?.catch(() => undefined);
      gone();
      await current?.close().catch((error) => log(messageOf(error)));
    },
  };
  return session;
}
