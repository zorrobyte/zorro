/** Creates the one window and remembers where it was. Adapted from Friday's desktop shell (MIT, see NOTICE.md). */
import { BrowserWindow, type NativeImage, screen } from "electron";
import { BACKGROUND } from "./notice.ts";
import { WEB_PREFERENCES } from "./policy.ts";
import { MIN_SIZE, restoreBounds, type WindowState } from "./window-state.ts";

const SAVE_DELAY = 400;

export function createWindow(
  saved: WindowState | null,
  icon: NativeImage,
  save: (state: WindowState) => void,
): BrowserWindow {
  const areas = screen.getAllDisplays().map((display) => display.workArea);
  const window = new BrowserWindow({
    ...restoreBounds(saved?.bounds ?? null, areas, screen.getPrimaryDisplay().workArea),
    minWidth: MIN_SIZE.width,
    minHeight: MIN_SIZE.height,
    title: "Zorro",
    icon,
    backgroundColor: BACKGROUND,
    webPreferences: WEB_PREFERENCES,
  });
  if (saved?.maximized) window.maximize();

  let timer: NodeJS.Timeout | undefined;
  const saveNow = () => {
    clearTimeout(timer);
    if (window.isDestroyed() || window.isMinimized()) return;
    // The normal bounds, so that leaving the maximised state later returns to the old size.
    save({ bounds: window.getNormalBounds(), maximized: window.isMaximized() });
  };
  const saveSoon = () => {
    clearTimeout(timer);
    timer = setTimeout(saveNow, SAVE_DELAY);
  };
  window.on("resize", saveSoon);
  window.on("move", saveSoon);
  window.on("maximize", saveSoon);
  window.on("unmaximize", saveSoon);
  window.on("close", saveNow);
  return window;
}

export function revealWindow(window: BrowserWindow): void {
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

export function hideWindow(window: BrowserWindow): void {
  if (!window.isFullScreen()) return window.hide();
  // Hiding a full-screen window on macOS leaves an empty black space behind.
  window.once("leave-full-screen", () => window.hide());
  window.setFullScreen(false);
}
