# Zorro desktop

A window for Zorro's web client, built on Electron. It shows the client that your Zorro already serves and adds a native menu, a tray icon and a remembered window position. It does not contain or start Zorro, and shares no code or packages with the parent folder.

## Start

You need Node 24 or later and a running Zorro.

```sh
cd desktop
npm install
npm start
```

`npm start` compiles `src` to `dist` and opens the window. The first start also downloads Electron itself, so it needs the internet. There is no installer, and the app never adds itself to the programs that start with your computer.

## Address

Without a setting, the app opens `http://127.0.0.1:7802`, where `npm run app` listens. The first of these that is set wins:

1. `npm start -- --origin=https://zorro.example`
2. The variable `ZORRO_DESKTOP_ORIGIN`
3. `"origin"` in `settings.json`

For the combined service (`npm start` in the parent folder), use `http://127.0.0.1:7800`.

The address must be only an origin, without a path. It must use HTTPS, except on `127.0.0.1` and `localhost`. For remote access, use exactly the value of `ZORRO_ORIGIN` and sign in with your access key as in a browser. A proxy that sends you to another site to sign in will not work here.

`settings.json` is in the `zorro-desktop` folder of your system's application data: `~/Library/Application Support` on macOS, `~/.config` on Linux, `%APPDATA%` on Windows. Quit the app before you edit it. It holds only the options below, the address and the window position. Sign-in cookies are in the same folder, in Electron's own files.

## Keys

`Ctrl` is `Cmd` on macOS.

| Keys | Action |
| --- | --- |
| `Ctrl+K` | Search |
| `Ctrl+1` to `Ctrl+6` | Chat, Goals, Feed, Ideas, Gallery, Network |
| `Ctrl+Shift+A` | Activity panel |
| `Ctrl+,` | Settings |
| `Alt+Left`, `Alt+Right` (macOS `Cmd+[`, `Cmd+]`) | Back, forward |
| `Ctrl+R` | Reload |
| `Ctrl+W` | Close the window |
| `Ctrl+Q` | Quit |

If a page does not offer search, the panel or settings, the menu opens `/desk` or `/preferences` instead.

## Options menu

| Option | Default | Effect |
| --- | --- | --- |
| Keep Running in Tray When Closed | On | Closing hides the window. Not shown on macOS, where the app always stays in the Dock. Without a tray, closing quits |
| Keep Computer Awake | Off | Prevents sleep while the app runs. The display may still turn off |
| Show or Hide With Ctrl+Alt+Z Anywhere | Off | A key that also works in other apps. It is `Ctrl` on macOS too |
| Allow Notifications | Off | Your answer for this address only |

To get notifications, turn on **Allow Notifications** first and then the client's own notification setting. Until you allow them, the client sees them as blocked.

## What the page can do

- The page runs in Chromium's sandbox without Node. There is no preload script, so it has no connection to the app's own process.
- It stays on the one origin. Links, redirects and frames to other sites are stopped, and no second window opens. Zorro's own files that would open in a new tab open in the same window. Use Back to return.
- For a link to another site, such as a source or a sign-in at `/connections`, the app shows the address and asks whether to open it in your browser.
- Notifications need your permission. Copying text to the clipboard works. Everything else is refused: microphone, camera, screen, location, reading the clipboard and connected devices.
- Downloads are accepted only from Zorro, and you choose where to save each file.
- The app does not control the computer. Apart from its own settings and Electron's profile, it writes only files you save.

## Limitations

- Voice input does not work, because Electron has no speech recognition service and the app refuses the microphone. Use your system's dictation.
- While Zorro can't be reached, the window says so and tries again every 10 seconds.
- Some Linux desktops have no tray. Some Linux systems also block Chromium's sandbox, and Electron then does not start. Fix the system setting rather than using `--no-sandbox`.

## Development

```sh
npm run typecheck
npm test
```

The tests run in plain Node. They cover the rules for addresses, navigation, permissions, downloads, window position, settings and menus, with stand-ins for Electron. They don't open a window, so check the tray, dialogs and keys by hand after an Electron update.

| File | Role |
| --- | --- |
| `src/policy.ts` | Every rule about what is allowed, as pure functions |
| `src/guard.ts` | Applies the rules to the page and its session |
| `src/shell.ts` | Connects window, menus, tray and options |
| `src/window.ts`, `src/window-state.ts` | The window and its position |
| `src/menus.ts`, `src/commands.ts` | Menus, and the places they open |
| `src/settings.ts` | The settings file |
| `src/icon.ts`, `src/notice.ts` | The drawn icon and the "not reachable" page |

Parts are adapted from the Friday desktop shell under the MIT License. See [NOTICE.md](NOTICE.md).
