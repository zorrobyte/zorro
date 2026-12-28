/**
 * Lends the microphone to Zorro's own page, one request at a time, while the owner's menu choice is on.
 * Electron is only a type here, so tests can pass stand-ins.
 */
import type { MediaAccessPermissionRequest, PermissionCheckHandlerHandlerDetails, WebContents } from "electron";
import { mayListen, sameOrigin, type SystemAccess } from "./policy.ts";

/** A click or key counts for this long, about as long as in Chromium. */
export const GESTURE_MS = 5000;
const GESTURES: ReadonlySet<string> = new Set(["mouseDown", "mouseUp", "rawKeyDown", "keyDown", "touchEnd", "gestureTap"]);

export interface MicrophoneHost {
  /** The owner's choice in the menu. The page can't change it or ask for it. */
  chosen(): boolean;
  /** Whether Zorro's window is the one in use. */
  focused(): boolean;
  /** What the system's privacy settings say now. Reading this never shows a question. */
  system(): SystemAccess;
  /** Shows the system's own question. */
  askSystem(): Promise<boolean>;
  /** The system's answer may have changed. */
  systemChanged(): void;
  /** Ends the current document, and with it every recording it holds. */
  dropPage(): void;
  /** Milliseconds from a clock that never goes back. */
  now(): number;
}

export class Microphone {
  readonly #contents: WebContents;
  readonly #origin: string;
  readonly #host: MicrophoneHost;
  #lastGesture = Number.NEGATIVE_INFINITY;
  /** Counts documents, so an answer never reaches a later one. */
  #page = 0;
  #lent = false;
  #asking: Promise<boolean> | undefined;

  constructor(contents: WebContents, origin: string, host: MicrophoneHost) {
    this.#contents = contents;
    this.#origin = origin;
    this.#host = host;
    contents.on("input-event", (_event, { type }) => {
      if (GESTURES.has(type)) this.#lastGesture = host.now();
    });
    // Not sent for moves within a document, whose recordings go on.
    contents.on("did-navigate", () => this.#pageEnded());
    contents.on("render-process-gone", () => this.#pageEnded());
  }

  /** Whether the page may know that it has access, for example to read device names. Opens nothing. */
  allows(contents: WebContents | null, requestingOrigin: string, details: PermissionCheckHandlerHandlerDetails): boolean {
    return (
      contents === this.#contents &&
      sameOrigin(requestingOrigin, this.#origin) &&
      mayListen({ ...details, mediaTypes: [details.mediaType] }, this.#origin) &&
      this.#host.chosen() &&
      this.#host.system() === "allowed"
    );
  }

  async request(contents: WebContents, details: MediaAccessPermissionRequest): Promise<boolean> {
    const page = this.#page;
    if (contents !== this.#contents || !mayListen(details, this.#origin)) return false;
    if (!this.#host.chosen() || !this.#host.focused()) return false;
    if (this.#host.now() - this.#lastGesture > GESTURE_MS) return false;
    if (!(await this.#systemAllows())) return false;
    // The system's question can stay open for long.
    if (page !== this.#page || !this.#host.chosen()) return false;
    this.#lent = true;
    return true;
  }

  /** Call after the choice was turned off. Chromium has no way to take back an open microphone, so the page must go. */
  revoke(): void {
    if (this.#lent) this.#host.dropPage();
  }

  #pageEnded(): void {
    this.#page++;
    this.#lent = false;
    this.#lastGesture = Number.NEGATIVE_INFINITY;
  }

  async #systemAllows(): Promise<boolean> {
    const access = this.#host.system();
    if (access === "allowed") return true;
    try {
      if (access === "blocked") return false;
      // Several requests at once share one question.
      this.#asking ??= this.#host.askSystem().finally(() => {
        this.#asking = undefined;
      });
      return await this.#asking;
    } finally {
      this.#host.systemChanged();
    }
  }
}
