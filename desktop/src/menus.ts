/**
 * The menu bar and tray menu as plain data.
 * Adapted in part from Friday's desktop shell (MIT, see NOTICE.md).
 */
import type { MenuItemConstructorOptions } from "electron";
import { COMMANDS, type Command, type CommandId } from "./commands.ts";

export const SHOW_HIDE_KEYS = "Ctrl+Alt+Z";

const TOGGLES = {
  closeToTray: "Keep Running in Tray When Closed",
  keepAwake: "Keep Computer Awake",
  globalShortcut: `Show or Hide With ${SHOW_HIDE_KEYS} Anywhere`,
  notifications: "Allow Notifications",
  microphone: "Allow Microphone",
} as const;
export type Toggle = keyof typeof TOGGLES;

export interface MenuState extends Record<Toggle, boolean> {
  mac: boolean;
  visible: boolean;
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

function toggle(id: Toggle, state: MenuState, actions: MenuActions): MenuItemConstructorOptions {
  return { label: TOGGLES[id], type: "checkbox", checked: state[id], click: () => actions.toggle(id) };
}

export function appMenu(state: MenuState, actions: MenuActions): MenuItemConstructorOptions[] {
  const { mac } = state;
  const quit: MenuItemConstructorOptions = { role: "quit", label: "Quit Zorro", accelerator: "CmdOrCtrl+Q" };
  const settings = command("settings", actions);
  const places: CommandId[] = ["chat", "goals", "feed", "ideas", "gallery", "network"];
  // macOS always keeps the app in the Dock, so the tray choice means nothing there.
  const toggles: Toggle[] = [
    ...(mac ? [] : (["closeToTray"] as const)),
    "keepAwake",
    "globalShortcut",
    "notifications",
    "microphone",
  ];
  const blocked: MenuItemConstructorOptions = {
    label: "Microphone Is Off for Zorro in the System’s Privacy Settings",
    enabled: false,
  };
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
      submenu: [...toggles.map((id) => toggle(id, state, actions)), ...(state.microphoneBlocked ? [blocked] : [])],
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
    toggle("keepAwake", state, actions),
    separator,
    { role: "quit", label: "Quit Zorro" },
  ];
}
