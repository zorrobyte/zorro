import { join } from "node:path";
import { app, dialog, nativeTheme } from "electron";
import { resolveOrigin } from "./policy.ts";
import { SettingsStore } from "./settings.ts";
import { Shell } from "./shell.ts";

app.setName("Zorro");
app.setPath("userData", join(app.getPath("appData"), "zorro-desktop"));
app.enableSandbox();
nativeTheme.themeSource = "dark";
if (process.platform === "win32") app.setAppUserModelId("zorro.desktop"); // Windows needs it for notifications.

function start(): void {
  const settings = new SettingsStore(join(app.getPath("userData"), "settings.json"));
  const shell = new Shell(resolveOrigin(process.argv, process.env, settings.value.origin), settings);
  app.on("second-instance", () => shell.reveal());
  app.on("activate", () => shell.reveal());
  app.on("before-quit", () => shell.quitting());
  app.on("will-quit", () => shell.dispose());
}

// One copy at a time: a second start shows the window of the first.
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("window-all-closed", () => app.quit());
  // Not a top-level await: Electron is not ready until this module has finished.
  app
    .whenReady()
    .then(start)
    .catch((error: unknown) => {
      dialog.showErrorBox("Zorro can’t start", error instanceof Error ? error.message : String(error));
      app.exit(1);
    });
}
