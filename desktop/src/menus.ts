/**
 * The menu bar and tray menu as plain data.
 * Adapted in part from Friday's desktop shell (MIT, see NOTICE.md).
 */
import type { MenuItemConstructorOptions } from "electron";
import { COMMANDS, type Command, type CommandId } from "./commands.ts";
import { isRegistered, type LoginState } from "./login-item.ts";

export const SHOW_HIDE_KEYS = "Ctrl+Alt+Z";

const TOGGLES = {
  openAtLogin: "Open at Login",
  closeToTray: "Keep Running in Tray When Closed",
  keepAwake: "Keep Computer Awake",
  globalShortcut: `Show or Hide With ${SHOW_HIDE_KEYS} Anywhere`,
  notifications: "Allow Notifications",
  microphone: "Allow Microphone",
} as const;
export type Toggle = keyof typeof TOGGLES;
/** The toggles whose answer is the app's own. The system keeps the one about login. */
type SavedToggle = Exclude<Toggle, "openAtLogin">;

export interface MenuState extends Record<SavedToggle, boolean> {
  mac: boolean;
  visible: boolean;
  login: LoginState;
  /** The owner said yes here, but the system's privacy settings say no. */
  microphoneBlocked: boolean;
}

export interface MenuActions {
  run(id: CommandId): void;
  toggle(id: Toggle): void;
  toggleWindow(): void;
  reload(): void;
  back(): void;
  forward(): void;
}

const separator: MenuItemConstructorOptions = { type: "separator" };

function command(id: CommandId, actions: MenuActions): MenuItemConstructorOptions {
  const { label, accelerator, pageOwnsKeys }: Command = COMMANDS[id];
  return { label, accelerator, registerAccelerator: !pageOwnsKeys, click: () => actions.run(id) };
}

function toggle(id: Toggle, checked: boolean, actions: MenuActions): MenuItemConstructorOptions {
  return { label: TOGGLES[id], type: "checkbox", checked, click: () => actions.toggle(id) };
}

const note = (label: string): MenuItemConstructorOptions => ({ label, enabled: false });

/** No checkbox without a known answer, because either position could be wrong. */
function loginItems(login: LoginState, actions: MenuActions): MenuItemConstructorOptions[] {
  if (login === "unsupported") return [];
  if (login === "unknown") return [note("The System Doesn’t Say Whether Zorro Opens at Login")];
  return [
    toggle("openAtLogin", isRegistered(login), actions),
    ...(login === "blocked" ? [note("Opening at Login Is Off for Zorro in the System’s Settings")] : []),
  ];
}

export function appMenu(state: MenuState, actions: MenuActions): MenuItemConstructorOptions[] {
  const { mac } = state;
  const quit: MenuItemConstructorOptions = { role: "quit", label: "Quit Zorro", accelerator: "CmdOrCtrl+Q" };
  const settings = command("settings", actions);
  const places: CommandId[] = ["chat", "goals", "feed", "ideas", "gallery"];
  // macOS always keeps the app in the Dock, so the tray choice means nothing there.
  const toggles: SavedToggle[] = [
    ...(mac ? [] : (["closeToTray"] as const)),
    "keepAwake",
    "globalShortcut",
    "notifications",
    "microphone",
  ];
  const blocked = note("Microphone Is Off for Zorro in the System’s Privacy Settings");
  return [
    ...(mac
      ? [
          {
            label: "Zorro",
            submenu: [
              { role: "about" },
              separator,
              settings,
              separator,
              { role: "hide" },
              { role: "hideOthers" },
              { role: "unhide" },
              separator,
              quit,
            ],
          } satisfies MenuItemConstructorOptions,
        ]
      : []),
    { label: "&File", submenu: [...(mac ? [] : [settings, separator]), { role: "close" }, ...(mac ? [] : [quit])] },
    { role: "editMenu" },
    {
      label: "&Go",
      submenu: [
        command("search", actions),
        command("activity", actions),
        separator,
        ...places.map((id) => command(id, actions)),
        separator,
        { label: "Back", accelerator: mac ? "Cmd+[" : "Alt+Left", click: () => actions.back() },
        { label: "Forward", accelerator: mac ? "Cmd+]" : "Alt+Right", click: () => actions.forward() },
      ],
    },
    {
      label: "&View",
      submenu: [
        { label: "Reload", accelerator: "CmdOrCtrl+R", click: () => actions.reload() },
        separator,
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        separator,
        { role: "togglefullscreen" },
        { role: "toggleDevTools" },
      ],
    },
    {
      label: "&Options",
      submenu: [
        ...loginItems(state.login, actions),
        ...toggles.map((id) => toggle(id, state[id], actions)),
        ...(state.microphoneBlocked ? [blocked] : []),
      ],
    },
    { role: "windowMenu" },
  ];
}

export function trayMenu(state: MenuState, actions: MenuActions): MenuItemConstructorOptions[] {
  return [
    { label: state.visible ? "Hide Zorro" : "Show Zorro", click: () => actions.toggleWindow() },
    // Without keys: the menu bar already has them.
    { label: COMMANDS.chat.label, click: () => actions.run("chat") },
    { label: COMMANDS.settings.label, click: () => actions.run("settings") },
    separator,
    toggle("keepAwake", state.keepAwake, actions),
    separator,
    { role: "quit", label: "Quit Zorro" },
  ];
}
