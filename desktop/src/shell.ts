/** Connects the window, menus, tray and settings. Adapted in part from Friday's desktop shell (MIT, see NOTICE.md). */
import {
  app,
  type BrowserWindow,
  dialog,
  globalShortcut,
  Menu,
  type MessageBoxOptions,
  nativeImage,
  powerSaveBlocker,
  shell,
  systemPreferences,
  Tray,
} from "electron";
import { COMMANDS, type Command, type CommandId, callScript, QUICK_CHAT_SCRIPT } from "./commands.ts";
import { type Consent, guardPage, guardSession } from "./guard.ts";
import { drawMark } from "./icon.ts";
import { isRegistered, LoginItem, type LoginState } from "./login-item.ts";
import { appMenu, type MenuActions, type MenuState, type Toggle, trayMenu } from "./menus.ts";
import { Microphone } from "./microphone.ts";
import { noticePage } from "./notice.ts";
import { classify, hidesOnClose, type SystemAccess, systemAccess } from "./policy.ts";
import type { SettingsStore } from "./settings.ts";
import { SHOW_HIDE_KEYS } from "./shortcuts.ts";
import { createWindow, hideWindow, revealWindow } from "./window.ts";

const MAC = process.platform === "darwin";
/** The options that hold keys in every app. */
const SHORTCUTS = ["globalShortcut", "quickChat"] as const;
type Shortcut = (typeof SHORTCUTS)[number];
const isShortcut = (id: Toggle): id is Shortcut => SHORTCUTS.some((shortcut) => shortcut === id);

function microphoneAccess(): SystemAccess {
  // Electron has no such status on Linux.
  const known = MAC || process.platform === "win32";
  return systemAccess(process.platform, known ? systemPreferences.getMediaAccessStatus("microphone") : undefined);
}

function mark(pixels: number, style: "tile" | "template" = "tile", scaleFactor = 1) {
  const { data, width, height } = drawMark(pixels, style);
  return nativeImage.createFromBitmap(data, { width, height, scaleFactor });
}

export class Shell {
  readonly #origin: string;
  readonly #settings: SettingsStore;
  readonly #window: BrowserWindow;
  readonly #tray: Tray | undefined;
  readonly #actions: MenuActions;
  readonly #microphone: Microphone;
  readonly #loginItem = new LoginItem(app, process.platform);
  /** What the menu says now. A click answers this, even if the system has changed since. */
  #shownLogin: LoginState = "unsupported";
  #quitting = false;
  #offering = false;
  /** The page is being ended to close the microphone, so it can't ask to stay. */
  #dropping = false;
  /** The window shows a page of its own, such as the notice, instead of Zorro. */
  #ownPage = false;
  #awake: number | undefined;
  /** The keys that the system gave to Zorro. */
  readonly #held = new Map<Shortcut, string>();
  /** Counts the uses of quick chat, so only the last one can open the chat. */
  #quickChats = 0;

  constructor(origin: string, settings: SettingsStore) {
    this.#origin = origin;
    this.#settings = settings;
    this.#actions = {
      run: (id) => void this.#run(id),
      toggle: (id) => this.#toggle(id),
      chooseQuickChatKeys: (keys) => this.#chooseQuickChatKeys(keys),
      toggleWindow: () => this.#toggleWindow(this.#window.isVisible() && !this.#window.isMinimized()),
      reload: () => this.#reload(),
      back: () => this.#window.webContents.navigationHistory.goBack(),
      forward: () => this.#window.webContents.navigationHistory.goForward(),
    };
    const icon = mark(256);
    if (MAC) app.dock?.setIcon(icon);
    this.#window = createWindow(settings.value.window, icon, (window) => settings.update({ window }));
    this.#tray = this.#createTray();
    this.#microphone = new Microphone(this.#window.webContents, origin, {
      chosen: () => settings.value.microphone[origin] === true,
      focused: () => this.#window.isVisible() && this.#window.isFocused(),
      system: microphoneAccess,
      askSystem: () => systemPreferences.askForMediaAccess("microphone"),
      systemChanged: () => this.#refreshMenus(),
      dropPage: () => void this.#dropPage(),
      now: () => performance.now(),
    });
    this.#guard();

    this.#window.on("close", (event) => {
      const { closeToTray } = settings.value;
      const state = { platform: process.platform, quitting: this.#quitting, closeToTray, hasTray: !!this.#tray };
      if (!hidesOnClose(state)) return;
      event.preventDefault();
      hideWindow(this.#window);
    });
    for (const change of ["show", "hide", "minimize", "restore"] as const)
      this.#window.on(change as "show", () => this.#refreshMenus());
    // The owner may come back from the system's settings. Only a change replaces the menu, which may be opening.
    this.#window.on("focus", () => {
      if (this.#loginItem.state() !== this.#shownLogin) this.#refreshMenus();
    });

    this.#applyKeepAwake();
    // Without a dialog at every start: the menu says it. The option stays on for the next start.
    for (const id of SHORTCUTS)
      if (!this.#applyShortcut(id)) console.warn(`${this.#keysOf(id)} is in use by another app`);
    this.#refreshMenus();
    this.#load(`${origin}/`);
  }

  reveal(): void {
    if (!this.#window.isDestroyed()) revealWindow(this.#window);
  }

  quitting(): void {
    this.#quitting = true;
  }

  dispose(): void {
    globalShortcut.unregisterAll();
    if (this.#awake !== undefined) powerSaveBlocker.stop(this.#awake);
    this.#tray?.destroy();
  }

  // ---- The page ----

  #guard(): void {
    const contents = this.#window.webContents;
    guardPage(contents, this.#origin, {
      // After the handler has returned, because it is still deciding about the new window.
      openHere: (url) => void setImmediate(() => this.#load(url)),
      offerExternal: (url) => void this.#offerExternal(url),
      loadFailed: (url, reason) => {
        this.#ownPage = true;
        this.#load(noticePage(url, reason));
      },
      loaded: () => {
        // "Back" should not lead to the notice.
        if (this.#ownPage) contents.navigationHistory.clear();
        this.#ownPage = false;
      },
      confirmLeave: () => this.#dropping || this.#confirmLeave(),
    });
    const notifications: Consent = {
      saved: () => this.#settings.value.notifications[this.#origin],
      ask: async () => {
        const allowed = await this.#confirm({
          message: "Allow Zorro to show notifications?",
          detail: `${this.#origin}\n\nYou can change this later in the Options menu.`,
          buttons: ["Allow", "Don’t Allow"],
        });
        this.#saveAnswer("notifications", allowed);
        return allowed;
      },
    };
    guardSession(contents.session, this.#origin, notifications, this.#microphone);
  }

  /** Replaces the page at once, even if Zorro does not respond, and then opens it again. */
  async #dropPage(): Promise<void> {
    if (this.#dropping) return;
    const contents = this.#window.webContents;
    const url = contents.getURL();
    this.#dropping = this.#ownPage = true;
    await contents.loadURL("about:blank").catch(() => {});
    this.#dropping = false;
    this.#load(classify(url, this.#origin) === "app" ? url : `${this.#origin}/`);
  }

  #load(url: string): void {
    if (this.#window.isDestroyed()) return;
    // The guard handles failures. This promise also rejects when another load replaces this one.
    this.#window.webContents.loadURL(url).catch(() => {});
  }

  #reload(): void {
    const contents = this.#window.webContents;
    if (classify(contents.getURL(), this.#origin) === "app") contents.reload();
    else this.#load(`${this.#origin}/`);
  }

  async #run(id: CommandId): Promise<void> {
    const { call, path }: Command = COMMANDS[id];
    const contents = this.#window.webContents;
    this.reveal();
    if (call && classify(contents.getURL(), this.#origin) === "app") {
      const done: unknown = await contents.executeJavaScript(callScript(call), true).catch(() => false);
      if (done === true) return;
    }
    const url = new URL(path, this.#origin).href;
    if (contents.getURL() !== url) this.#load(url);
  }

  /** Shows the window, ready to write in the chat. A page that could lose something stays as it is. */
  async #quickChat(): Promise<void> {
    if (this.#window.isDestroyed()) return;
    const contents = this.#window.webContents;
    const use = ++this.#quickChats;
    this.reveal();
    contents.focus();
    if (this.#dropping) return; // The page is about to open again.
    if (classify(contents.getURL(), this.#origin) !== "app") {
      // The notice, or nothing yet. At the start the chat is on its way already.
      if (!contents.isLoadingMainFrame()) this.#load(`${this.#origin}/`);
      return;
    }
    // Not as a gesture of the owner's in the page, which could then do more than take the focus.
    const answer: unknown = await contents.executeJavaScript(QUICK_CHAT_SCRIPT).catch(() => undefined);
    // The chat puts the cursor in its message box when it opens.
    if (answer === "leave" && use === this.#quickChats) this.#load(`${this.#origin}/`);
  }

  /** The first button means yes. Escape and Return mean no. */
  async #confirm(options: MessageBoxOptions): Promise<boolean> {
    const box: MessageBoxOptions = { type: "question", defaultId: 1, cancelId: 1, noLink: true, ...options };
    const shown = this.#window.isVisible();
    const { response } = await (shown ? dialog.showMessageBox(this.#window, box) : dialog.showMessageBox(box));
    return response === 0;
  }

  /** The page can't open the browser by itself, and can't stack up questions about it. */
  async #offerExternal(url: string): Promise<void> {
    if (this.#offering) return;
    this.#offering = true;
    try {
      const { host, href } = new URL(url);
      const agreed = await this.#confirm({
        message: `Open ${host} in your browser?`,
        detail: href.length > 600 ? `${href.slice(0, 600)}…` : href,
        buttons: ["Open in Browser", "Cancel"],
      });
      if (agreed) await shell.openExternal(href);
    } catch (error) {
      console.error("The link was not opened:", (error as Error).message);
    } finally {
      this.#offering = false;
    }
  }

  #confirmLeave(): boolean {
    const leave =
      dialog.showMessageBoxSync(this.#window, {
        type: "question",
        message: "Leave this page?",
        detail: "Changes you made may not be saved.",
        buttons: ["Leave", "Stay"],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
      }) === 0;
    if (!leave) this.#quitting = false; // Staying also calls off a quit.
    return leave;
  }

  // ---- Window, tray and options ----

  #toggleWindow(hide: boolean): void {
    if (hide) hideWindow(this.#window);
    else this.reveal();
  }

  #createTray(): Tray | undefined {
    try {
      const icon = MAC ? mark(36, "template", 2) : mark(32, "tile", 2);
      if (MAC) icon.setTemplateImage(true);
      const tray = new Tray(icon);
      tray.setToolTip("Zorro");
      // On macOS a click opens the menu.
      if (!MAC) tray.on("click", () => this.#actions.toggleWindow());
      return tray;
    } catch (error) {
      console.warn("No tray on this desktop:", (error as Error).message);
      return undefined;
    }
  }

  #menuState(): MenuState {
    const { value } = this.#settings;
    const { closeToTray, keepAwake, quickChat, quickChatKeys, notifications, microphone } = value;
    const listens = microphone[this.#origin] === true;
    return {
      mac: MAC,
      visible: this.#window.isVisible() && !this.#window.isMinimized(),
      login: this.#loginItem.state(),
      closeToTray,
      keepAwake,
      globalShortcut: value.globalShortcut,
      quickChat,
      quickChatKeys,
      keysTaken: SHORTCUTS.filter((id) => value[id] && !this.#held.has(id)).map((id) => this.#keysOf(id)),
      notifications: notifications[this.#origin] === true,
      microphone: listens,
      microphoneBlocked: listens && microphoneAccess() === "blocked",
    };
  }

  #refreshMenus(): void {
    if (this.#window.isDestroyed()) return;
    const state = this.#menuState();
    this.#shownLogin = state.login;
    Menu.setApplicationMenu(Menu.buildFromTemplate(appMenu(state, this.#actions)));
    this.#tray?.setContextMenu(Menu.buildFromTemplate(trayMenu(state, this.#actions)));
  }

  #toggle(id: Toggle): void {
    if (id === "openAtLogin") return this.#toggleLogin();
    const on = !this.#menuState()[id];
    if (id === "notifications" || id === "microphone") {
      this.#saveAnswer(id, on);
      if (id === "microphone" && !on) this.#microphone.revoke();
      return;
    }
    this.#settings.update({ ...this.#settings.value, [id]: on });
    if (id === "keepAwake") this.#applyKeepAwake();
    const refused = isShortcut(id) && !this.#applyShortcut(id);
    if (refused) this.#settings.update({ ...this.#settings.value, [id]: false });
    this.#refreshMenus();
    if (refused) this.#tellTaken(this.#keysOf(id));
  }

  #chooseQuickChatKeys(keys: string): void {
    const { quickChatKeys: before } = this.#settings.value;
    this.#settings.update({ quickChatKeys: keys });
    const refused = !this.#applyShortcut("quickChat");
    if (refused) this.#settings.update({ quickChatKeys: before });
    this.#refreshMenus();
    if (refused) this.#tellTaken(keys);
  }

  #tellTaken(keys: string): void {
    dialog.showErrorBox("Shortcut not available", `${keys} is in use by another app.`);
  }

  /** Not in the settings file: a second copy of the system's answer could only go stale. */
  #toggleLogin(): void {
    const problem = this.#loginItem.set(!isRegistered(this.#shownLogin));
    this.#refreshMenus();
    if (problem) dialog.showErrorBox("Open at Login", problem);
  }

  /** For this address only. */
  #saveAnswer(id: "notifications" | "microphone", allowed: boolean): void {
    const { value } = this.#settings;
    this.#settings.update({ ...value, [id]: { ...value[id], [this.#origin]: allowed } });
    this.#refreshMenus();
  }

  /** Keeps the computer from sleeping. The display may still turn off. */
  #applyKeepAwake(): void {
    const { keepAwake } = this.#settings.value;
    if (keepAwake) this.#awake ??= powerSaveBlocker.start("prevent-app-suspension");
    else if (this.#awake !== undefined) {
      powerSaveBlocker.stop(this.#awake);
      this.#awake = undefined;
    }
  }

  #keysOf(id: Shortcut): string {
    return id === "quickChat" ? this.#settings.value.quickChatKeys : SHOW_HIDE_KEYS;
  }

  #press(id: Shortcut): void {
    if (id === "quickChat") void this.#quickChat();
    else this.#toggleWindow(this.#window.isFocused());
  }

  /** Gives false when another app has the keys. What Zorro held before then still works. */
  #applyShortcut(id: Shortcut): boolean {
    const wanted = this.#settings.value[id] ? this.#keysOf(id) : undefined;
    const held = this.#held.get(id);
    if (wanted === held) return true;
    if (wanted && !globalShortcut.register(wanted, () => this.#press(id))) return false;
    if (held) globalShortcut.unregister(held);
    if (wanted) this.#held.set(id, wanted);
    else this.#held.delete(id);
    return true;
  }
}
