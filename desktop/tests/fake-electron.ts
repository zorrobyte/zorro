/** Stands in for the "electron" module, with as much of it as the shell needs to start. Touches no system. */
import { EventEmitter } from "node:events";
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
  setWindowOpenHandler(): void {}
  async loadURL(): Promise<void> {}
}

export class BrowserWindow extends EventEmitter {
  readonly webContents = new Contents();
  constructor() {
    super();
    fake.window = this;
  }
  isDestroyed(): boolean {
    return false;
  }
  isVisible(): boolean {
    return true;
  }
  isMinimized(): boolean {
    return false;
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
export const globalShortcut = { unregisterAll: () => {} };
export const powerSaveBlocker = {};
export const shell = {};
