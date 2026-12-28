# Zorro for iOS and Android

An optional app that shows your own Zorro server in a native frame. The phone's browser works just as well; the app adds a home for it, the Android back button, a reload button and clear messages when the server cannot be reached.

It holds no features of its own. Every page comes from the server, so a server update needs no app update.

## What you need

- A Zorro server in remote mode, with an HTTPS address and a certificate that the phone trusts. See `deploy/README.md`.
- Node 24. For a local build also Xcode (iOS) or Android Studio (Android).

## Run it

The app is a separate npm project. Its packages do not go into the root `package.json`.

```sh
cd mobile
npm install
npx expo install --check   # compares the versions with Expo SDK 58
npm run typecheck
npm test                   # the policy tests, which need no phone and no packages
npm run ios                # or: npm run android
```

Before you publish a build, change `dev.zorro.app` in `app.json` to an identifier of your own. The app has no icon file yet, so builds use Expo's default icon.

## Use

1. Enter the server address. The address of any Zorro page works; only its origin is kept.
2. Sign in with the access key on the server's page.
3. To use another server, tap the address at the top.

Changing the server does not end the session on the old one. Sign out in Zorro's settings first if you want that.

## Security

| Topic | What the app does |
| --- | --- |
| Address | HTTPS only. Plain HTTP and addresses with a name or password in them are refused |
| Access key | Typed into the server's page only. The app has no field for it and does not save it |
| Session | An HttpOnly cookie in the web view. Android backups are off, so it does not leave the phone that way |
| Saved data | Only the server's origin, in the system's secure storage. iOS can keep it after the app is removed |
| Pages | The view stays on that origin. Other web, mail and phone links open in their own app. All other schemes are blocked |
| Frames | On iOS, HTTPS content only, and a frame cannot open another app. Android does not tell the app what is a frame, so a link inside one follows the rules for pages and can open the browser |
| Bridge | None. The app takes no messages from pages |
| Microphone | For the server's own pages, after the phone asks. Location is off |
| Camera | On iOS only when you take a photo in the file picker. On Android the camera app takes it |

The decisions are in `src/policy`, which has no React Native code, and `tests` covers them.

## Limits

- **Connected apps**: sign-in to a service opens in the phone's browser, because services such as Google refuse web views. Return to the app afterwards.
- **Downloads on iOS**: the app cannot save files. It asks, then opens the file's address in the phone's browser. The browser has a sign-in of its own, because the app does not share its session and puts no key in the address. If you are not signed in there, enter the access key. Zorro's start page follows, not the file, so start the download again from there.
- **Downloads on Android**: the phone's download manager saves files, with the session of the app. The app is not told whether that worked, so check the phone's downloads.
- **Chat and memory downloads** (Settings, Data controls): the same private addresses as on a computer, `/threads/export` and `/knowledge/export`. They work as above, after you confirm. The files are not encrypted, and other apps on the phone may be able to read its downloads. Each has a limit of 64 MiB, above which the server refuses the whole file.
- **Files made inside a page**: a page that builds a file itself, without an address on the server, cannot save it in the app. Use the browser.
- **Calls**: iOS stops the microphone when the app is in the background.
- **Extra sign-in in front of Zorro**: a proxy that sends you to a sign-in page on another address does not work in the app. A VPN does.
- **Notifications**: the app has none. Phone alerts keep using ntfy.

## Check on a phone

The tests do not cover the native parts. After a change to them or to a package version, check on iOS and Android:

1. First start, a wrong address, and a restart with the saved server.
2. Sign in, close the app fully, and open it again: still signed in.
3. Keyboard: the message field stays visible, also in landscape.
4. Back: the Android button and the iOS edge swipe, and that back closes the server setup first.
5. Airplane mode, then "Try again". Stop the server, then reload.
6. An outside link, a file that opens in a new tab, an upload and a download.
   Also "Download chats" and "Download memory" in the settings: Cancel does nothing. On iOS try it signed in and signed out in the browser. The settings stay open, and the loading sign goes away.
7. Dictation and a call: allow the microphone once and refuse it once.
