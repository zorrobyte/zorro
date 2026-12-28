# Zorro desktop

A window for Zorro's web client, built on Electron. It shows the client that your Zorro already serves and adds a native menu, a tray icon and a remembered window position. It does not contain or start Zorro, and shares no code or packages with the parent folder.

## Start

You need Node 24 or later and a running Zorro.

```sh
cd desktop
npm install
npm start
```

`npm start` compiles `src` to `dist` and opens the window. The first start also downloads Electron itself, so it needs the internet. There is no installer, but you can [make a Mac app](#make-a-mac-app). The app starts with your computer only if you turn on [Open at Login](#open-at-login), which `npm start` does not offer.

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
| `Ctrl+1` to `Ctrl+5` | Chat, Goals, Feed, Ideas, Gallery |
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
| Open at Login | Off | Opens the app when you sign in to your computer. Only in a packaged app on macOS or Windows. See [Open at Login](#open-at-login) |
| Keep Running in Tray When Closed | On | Closing hides the window. Not shown on macOS, where the app always stays in the Dock. Without a tray, closing quits |
| Keep Computer Awake | Off | Prevents sleep while the app runs. The display may still turn off |
| Show or Hide With Ctrl+Alt+Z Anywhere | Off | A key that also works in other apps. It is `Ctrl` on macOS too |
| Quick Chat From Anywhere | Off | Keys that open the chat from any app, ready to write. See [Quick chat](#quick-chat) |
| Quick Chat Keys | Ctrl+Alt+J | Which keys quick chat uses |
| Allow Notifications | Off | Your answer for this address only |
| Allow Microphone | Off | Your answer for this address only. See [Microphone](#microphone) |

To get notifications, turn on **Allow Notifications** first and then the client's own notification setting. Until you allow them, the client sees them as blocked.

## Quick chat

Turn on **Quick Chat From Anywhere** in the Options menu. Its keys then show Zorro's window from any app, with the cursor in the message box. They use the same window and never send or change what you wrote.

- If a chat is open, it stays open. From any other page, the app opens the main chat.
- If you are writing on another page, or a dialog or call is open there, the window only comes to the front and the page stays. This looks at the field you are in and at every changed text area. Text in a short field that you have left is not noticed.
- The keys work while the app runs, also when its window is hidden. Quitting frees them.

Choose the keys under **Quick Chat Keys**. For others, quit the app and set `"quickChatKeys"` in `settings.json`, for example `"Ctrl+Alt+Q"`. Use at least two of `Ctrl`, `Alt` and `Shift` with a letter, a digit or `Space`. A letter or digit needs `Alt`. With keys that can't be used, the app goes back to `Ctrl+Alt+J`.

If another app already has the keys, the app says so and keeps your earlier choice. If that happens when the app starts, the Options menu says it instead. Some systems don't report it, so if nothing happens, try other keys. Two cases to know:

- On macOS, VoiceOver uses `Ctrl+Alt` (Control-Option) for its own commands. Choose `Ctrl+Shift+Space` or `Alt+Shift+J` with it.
- On Windows, `Ctrl+Alt` is the same as `AltGr`, which types characters on some keyboards.

On Linux with Wayland, the desktop may not let apps have such keys at all.

## Open at Login

This option is in the menu only when the app is packaged and runs on macOS or Windows. With `npm start` it is missing, because the system would register the plain Electron program instead of Zorro. On Linux, Electron has no such function.

It is off until you turn it on, and only your click changes it. The app then asks the system, through Electron, to add or remove its own login item. It adds no scripts or background service.

The system keeps this choice, not `settings.json`. The app reads it again when its window gets the focus, so a change you make in the system's settings shows in the menu:

- macOS: System Settings, General, Login Items
- Windows: Settings, Apps, Startup, or Task Manager

If you turn Zorro off there, or macOS still waits for your approval, the option can stay checked with a line below it that says the system keeps it off. Allow Zorro in the system's settings, or uncheck the option to remove the entry. After each change the app asks the system whether it worked, and tells you if it did not. If the system gives no answer, the menu says that instead of showing a checkbox.

Good to know:

- To undo it, uncheck the option. Do this before you delete or move the app, because nothing else removes the entry.
- After you replace the app with a new version, look at the option again. The ad-hoc signature makes each version a different app to macOS, which may ask for your approval again.
- At login the app opens its window as usual. It does not start Zorro itself. Until your Zorro runs, the window says that it is not reachable and tries again.
- The login item does not pass on `--origin` or variables from your shell. Set another address in `settings.json`.
- There is no script here that makes a Windows app. The option is for one you package yourself.

## Microphone

Only you can turn on **Allow Microphone**. The page can't turn it on or ask you to. While it is on, the page gets the microphone only if all of this is true:

- Zorro's own page asks, not a frame inside it, and it asks for sound alone.
- Zorro's window is in front, and you clicked or pressed a key in the page in the last 5 seconds.
- Your system's privacy settings allow it.

Turning the option on does not open the microphone or a system question. macOS asks you the first time the page uses the microphone. If you say no there, the Options menu says so. To change that answer, open System Settings, Privacy & Security, Microphone, and then start Zorro again. The app never changes the system's privacy settings.

Turning the option off refuses every new request. If the page got the microphone since it was loaded, the app also closes and reopens the page at once, because that is the only sure way to end a recording. Text you have not sent may be lost.

A recording that is already running goes on while the window is hidden or behind others, until the page ends it, you turn the option off, or you quit. macOS shows its microphone indicator during that time.

### Dictation and calls

Electron has no speech recognition service of its own, so features that rely on the browser's recognition do not work in this window. Dictation and calls need two things:

- Your Zorro has its self-hosted speech service set up and ready. See [plugins/speech](../plugins/speech/README.md). `GET /speech/status` on your Zorro's address then says `"ready":true`.
- The client that your Zorro serves uses that service, the `/speech` routes. A client that uses only the browser's recognition says here that there is none.

The app itself needs no other setting than **Allow Microphone**. The recording goes to your own Zorro's address, which passes it to your speech service. Without the two, use your system's dictation. The microphone test in the client's settings needs only the microphone.

## Make a Mac app

This is optional. `npm start` works without it. You need a Mac.

```sh
npm ci
node node_modules/electron/install.js
npm run package:mac
```

The first two commands need the internet, unless npm and Electron are in their caches. The last one works offline. It uses only the Electron version in `package.json`, the TypeScript compiler from `npm ci`, and macOS's own `ditto`, `plutil` and `codesign`. electron-builder is not needed.

The result is `dist/mac/Zorro.app`, built for the same processor as the installed Electron. It contains the freshly compiled `src` and a short `package.json`. The packager copies Zorro’s MIT license from the repository root into `Contents/Resources/licenses` alongside the Friday attribution and the Electron and Chromium licenses. It leaves out settings, sign-ins, keys and npm packages. The icon is drawn from `src/icon.ts`. The script stops if `dist/mac/Zorro.app` already exists and leaves installation and startup to you.

Before the app gets its final name, the script checks its signature, icon, `Info.plist` and contents. To repeat the checks, which change nothing:

```sh
npm run verify:mac
npm run verify:mac -- /Applications/Zorro.app
```

### Install or update

Quit Zorro first. This keeps the version you have now under a name with the time, and copies the new one:

```sh
if [ -e /Applications/Zorro.app ]; then
  mv /Applications/Zorro.app "$HOME/Zorro-$(date +%Y%m%d-%H%M%S).app"
fi
[ -e /Applications/Zorro.app ] || ditto dist/mac/Zorro.app /Applications/Zorro.app
npm run verify:mac -- /Applications/Zorro.app
```

Move `dist/mac/Zorro.app` away before you make the next version.

### Go back

Quit Zorro and put the kept version back, with its real name in place of the example:

```sh
mv /Applications/Zorro.app "$HOME/Zorro-unwanted.app" &&
  mv "$HOME/Zorro-20260131-090000.app" /Applications/Zorro.app
```

If `~/Zorro-unwanted.app` is there already, move it away first. Settings and sign-in cookies are not in the app but in the [settings folder](#address), so they stay. `npm start` uses the same folder, and only one of the two can run at a time.

### Good to know

- The signature is ad-hoc: it shows that the app is unchanged, not who made it. The app is not notarized. It is for the Mac that made it; macOS blocks a copy that was downloaded elsewhere.
- To macOS each new version is a different app, so it may ask about the microphone again. If it doesn't and the microphone stays blocked, turn Zorro off and on in System Settings, Privacy & Security, Microphone.
- An app opened from the Finder does not see variables from your shell. Set the address in `settings.json`.
- `Info.plist` has the reason that macOS shows in its microphone question: "Zorro uses the microphone when you start dictation or a voice call." It has no reason for the camera or other devices, because the app refuses them.
- If you sign the app yourself with the hardened runtime, it also needs Electron's usual entitlements and `com.apple.security.device.audio-input`.

## What the page can do

- The page runs in Chromium's sandbox without Node. There is no preload script, so it has no connection to the app's own process.
- It stays on the one origin. Links, redirects and frames to other sites are stopped, and no second window opens. Zorro's own files that would open in a new tab open in the same window. Use Back to return.
- For a link to another site, such as a source or a sign-in at `/connections`, the app shows the address and asks whether to open it in your browser.
- Notifications and the microphone need your permission. Copying text to the clipboard works. Everything else is refused: camera, screen, location, reading the clipboard and connected devices.
- Downloads are accepted only from Zorro, and you choose where to save each file.
- The app does not control the computer. Apart from its own settings and Electron's profile, it writes only files you save, and the login item if you turn on [Open at Login](#open-at-login). The page can't see or change that option.

## Limitations

- Dictation and calls work only through Zorro's self-hosted speech service, with a client that uses it. See [Dictation and calls](#dictation-and-calls).
- When the app refuses the microphone, the client speaks of "this site's browser settings". Look in the Options menu instead.
- While Zorro can't be reached, the window says so and tries again every 10 seconds.
- Some Linux desktops have no tray. Some Linux systems also block Chromium's sandbox, and Electron then does not start. Fix the system setting rather than using `--no-sandbox`.

## Development

```sh
npm run typecheck
npm test
```

The tests run in plain Node. They cover the rules for addresses, navigation, permissions, downloads, window position, settings, menus, shortcuts, the login item and packaging, with stand-ins for Electron and Apple's tools. They don't open a window, change a login item or make a real app, so check the tray, dialogs, keys, microphone, Open at Login and `npm run package:mac` by hand after an Electron update.

| File | Role |
| --- | --- |
| `src/policy.ts` | Every rule about what is allowed, as pure functions |
| `src/guard.ts` | Applies the rules to the page and its session |
| `src/microphone.ts` | Decides on each request for the microphone, and ends its use |
| `src/login-item.ts` | Reads and changes the system's login item |
| `src/shell.ts` | Connects window, menus, tray and options |
| `src/window.ts`, `src/window-state.ts` | The window and its position |
| `src/menus.ts`, `src/commands.ts` | Menus, and the places they open |
| `src/shortcuts.ts` | The keys that work in every app, and which ones are allowed |
| `src/settings.ts` | The settings file |
| `src/icon.ts`, `src/notice.ts` | The drawn icon and the "not reachable" page |
| `scripts/package-mac.ts`, `scripts/icns.ts` | The Mac app, its checks and its icon file |

Parts are adapted from the Friday desktop shell under the MIT License. See [NOTICE.md](NOTICE.md).
