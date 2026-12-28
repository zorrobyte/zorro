/**
 * Opens Zorro when the owner signs in to the computer, through Electron's own login item calls.
 * The system holds the only copy of this choice, so a change made there is never overruled from here.
 * Electron's `app` is passed in, so tests can pass stand-ins.
 */

/** The part of Electron's answer that is used. Which optional fields exist depends on the system. */
export interface LoginReading {
  openAtLogin: boolean;
  /** macOS 13 and later. */
  status?: string;
  /** Windows. False when the entry is there but was turned off in Settings or Task Manager. */
  executableWillLaunchAtLogin?: boolean;
}

export interface LoginApp {
  readonly isPackaged: boolean;
  getLoginItemSettings(): LoginReading;
  setLoginItemSettings(change: { openAtLogin: boolean }): void;
}

/**
 * "blocked": Zorro is registered, but the system's settings keep it from starting.
 * "unknown": the system gave no answer. "unsupported": there is no choice to offer.
 */
export type LoginState = "on" | "off" | "blocked" | "unknown" | "unsupported";

/** The system's own place for this choice, as its settings name it. */
const PLACES: Readonly<Record<string, string>> = {
  darwin: "System Settings, General, Login Items",
  win32: "Settings, Apps, Startup",
};

/** `npm start` runs the shared Electron program, which must never be registered in Zorro's name. */
export function canOpenAtLogin(platform: string, isPackaged: boolean): boolean {
  return isPackaged && platform in PLACES;
}

export function loginState(platform: string, reading: LoginReading): LoginState {
  if (platform === "darwin" && reading.status === "requires-approval") return "blocked";
  if (!reading.openAtLogin) return "off";
  return platform === "win32" && reading.executableWillLaunchAtLogin === false ? "blocked" : "on";
}

/** Blocked counts too, so that the owner can take the entry back. */
export function isRegistered(state: LoginState): boolean {
  return state === "on" || state === "blocked";
}

export class LoginItem {
  readonly #app: LoginApp;
  readonly #platform: string;

  constructor(app: LoginApp, platform: string) {
    this.#app = app;
    this.#platform = platform;
  }

  /** Asks the system each time. Changes nothing. */
  state(): LoginState {
    if (!canOpenAtLogin(this.#platform, this.#app.isPackaged)) return "unsupported";
    try {
      return loginState(this.#platform, this.#app.getLoginItemSettings());
    } catch (error) {
      console.error("The login item could not be read:", (error as Error).message);
      return "unknown";
    }
  }

  /** Call only for the owner's own click. Gives what to tell the owner, or undefined when the system confirms the change. */
  set(on: boolean): string | undefined {
    if (!canOpenAtLogin(this.#platform, this.#app.isPackaged)) return "This copy of Zorro can’t open at login.";
    const place = PLACES[this.#platform];
    try {
      this.#app.setLoginItemSettings({ openAtLogin: on });
    } catch (error) {
      return `The system refused the change: ${(error as Error).message}\n\nYou can look in ${place}.`;
    }
    // Electron does not report every failure, so only the system's own answer counts.
    const state = this.state();
    if (state === "unknown") return `The system did not confirm the change. Look in ${place}.`;
    if (on && state === "blocked") return `Zorro is registered, but the system keeps it off. Allow it in ${place}.`;
    if (isRegistered(state) === on) return undefined;
    return `The system did not make the change. You can make it in ${place}.`;
  }
}
