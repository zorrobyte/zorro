/** Stands in for the "electron" module, with as much of it as the shell needs to start. Touches no system. */
import { EventEmitter } from "node:events";
import { runInNewContext } from "node:vm";
import type { MenuItemConstructorOptions } from "electron";

/** What the stand-in system holds, and what the shell did to it. */
export const fake = {
  /** As macOS names it. */
  status: "not-registered",
  /** The status that a registration leads to. */
  afterRegister: "enabled",
  refusal: "",
  reads: 0,
  writes: [] as boolean[],
  errors: [] as string[],
  menu: [] as MenuItemConstructorOptions[],
  window: undefined as BrowserWindow | undefined,
  windows: 0,
  /** What each of Zorro's keys does. */
  keys: new Map<string, () => void>(),
  /** Keys that another app has. */
  taken: new Set<string>(),
  /** Every address the window was sent to. */
  loads: [] as string[],
  /** What scripts find in the page. Without it they fail, as in a page that was just replaced. */
  page: undefined as Record<string, unknown> | undefined,
};

export const app = {
  isPackaged: true,
  dock: { setIcon: () => {} },
  getLoginItemSettings: () => {
    fake.reads++;
    return { openAtLogin: fake.status === "enabled", status: fake.status };
  },
  setLoginItemSettings: ({ openAtLogin }: { openAtLogin: boolean }) => {
    fake.writes.push(openAtLogin);
    if (fake.refusal) throw Error(fake.refusal);
    fake.status = openAtLogin ? fake.afterRegister : "not-registered";
  },
};

class Session extends EventEmitter {
  setPermissionRequestHandler(): void {}
  setPermissionCheckHandler(): void {}
  setDevicePermissionHandler(): void {}
}

class Contents extends EventEmitter {
  readonly session = new Session();
  url = "";
  loading = false;
  focuses = 0;
  setWindowOpenHandler(): void {}
  async loadURL(url: string): Promise<void> {
    fake.loads.push(url);
    this.url = url;
  }
  getURL(): string {
    return this.url;
  }
  isLoadingMainFrame(): boolean {
    return this.loading;
  }
  focus(): void {
    this.focuses++;
  }
  async executeJavaScript(code: string): Promise<unknown> {
    if (!fake.page) throw Error("The page is gone");
    return runInNewContext(code, fake.page);
  }
}

export class BrowserWindow extends EventEmitter {
  readonly webContents = new Contents();
  constructor() {
    super();
    fake.window = this;
    fake.windows++;
  }
  visible = true;
  minimized = false;
  focused = false;
  isDestroyed(): boolean {
    return false;
  }
  isVisible(): boolean {
    return this.visible;
  }
  isMinimized(): boolean {
    return this.minimized;
  }
  isFocused(): boolean {
    return this.focused;
  }
  isFullScreen(): boolean {
    return false;
  }
  restore(): void {
    this.minimized = false;
  }
  show(): void {
    this.visible = true;
  }
  focus(): void {
    this.focused = true;
  }
  hide(): void {
    this.visible = this.focused = false;
  }
}

export class Tray {
  setToolTip(): void {}
  setContextMenu(): void {}
  destroy(): void {}
}

export const Menu = {
  buildFromTemplate: (template: MenuItemConstructorOptions[]) => template,
  setApplicationMenu: (menu: MenuItemConstructorOptions[]) => {
    fake.menu = menu;
  },
};

const display = { workArea: { x: 0, y: 0, width: 1440, height: 900 } };
export const screen = { getAllDisplays: () => [display], getPrimaryDisplay: () => display };
export const nativeImage = { createFromBitmap: () => ({ setTemplateImage: () => {} }) };
export const dialog = { showErrorBox: (title: string, content: string) => void fake.errors.push(`${title}: ${content}`) };
export const systemPreferences = { getMediaAccessStatus: () => "not-determined" };
export const globalShortcut = {
  register: (keys: string, press: () => void) => {
    if (fake.taken.has(keys) || fake.keys.has(keys)) return false;
    fake.keys.set(keys, press);
    return true;
  },
  unregister: (keys: string) => void fake.keys.delete(keys),
  unregisterAll: () => fake.keys.clear(),
};
export const powerSaveBlocker = {};
export const shell = {};
