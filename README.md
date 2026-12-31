<p align="center">
  <img src="app/public/mark.svg" width="64" alt="">
</p>
<h1 align="center">Zorro</h1>
<p align="center">
  <strong>A self-hosted personal assistant that remembers where you left off.</strong><br>
  Bring your own model. Keep your history on your machine. Review what happens next.
</p>
<p align="center">
  <a href="#first-start">Quick start</a> ·
  <a href="deploy/docker.md">Docker Compose</a> ·
  <a href="deploy/guide.md">User guide</a> ·
  <a href="deploy/README.md">Deployment</a> ·
  <a href="LICENSE">MIT license</a>
</p>

![Zorro’s main chat showing a sample conversation about Saturday’s show, with a plan for the print shop and a follow-up draft](https://raw.githubusercontent.com/zorrobyte/zorro/main/docs/zorro.png)

Zorro runs on Linux or macOS for one person. Close the browser and the backend keeps working. Come back tomorrow and your reminders, conversations and pending decisions are still there, even after a restart.

## What you can ask

| Try asking | What happens |
| --- | --- |
| “Which poster size did we settle on?” | Zorro can search earlier [chats](plugins/chat/README.md) and link you to the original message. |
| “Remember that Maya handles the guest list.” | Review the fact and its source in [Knowledge](deploy/guide.md#memory). You can correct it, forget it or pause learning. |
| “Every Friday at 9, remind me to check the print queue.” | A [recurring task](deploy/guide.md#scheduled-tasks) brings the reminder back to Main chat. You can pause it or check its run history. |
| “Email the printer and ask about pickup.” | With [local Mail actions](plugins/actions/README.md) configured, you review the send request first. Activity shows whether it went through. |

If you often do something the same way, Zorro can suggest a [skill](plugins/skills/README.md) based on past conversations. You can read the source quotes, edit the steps and decide whether to keep it. Approved skills have a revision history and export to Markdown.

## First start

For a local install, you’ll need **Node.js 24 or 26** and an **OpenAI-compatible model server**. Linux also needs `flock` from util-linux. Prefer containers? Follow the [Docker Compose guide](deploy/docker.md).

### 1. Install Zorro

If you already unpacked a release, open its directory and start at `npm ci`.

```sh
git clone https://github.com/zorrobyte/zorro.git
cd zorro
npm ci
mkdir -p -m 700 ~/.zorro
touch ~/.zorro/secrets.env
chmod 600 ~/.zorro/secrets.env
```

### 2. Connect your model

Create `~/.zorro/config.yaml`. Replace **both** occurrences of `your-model-id` with the ID your server advertises. Adjust the server URL, context window, name and time zone to match your setup.

```yaml
owner: Your Name
timezone: Europe/Amsterdam
port: 7800

model: local/your-model-id
thinking: low

providers:
  local:
    baseUrl: http://127.0.0.1:8000/v1
    key: ZORRO_MODEL_KEY
    models:
      - { id: your-model-id, context: 131072, images: false }

plugins:
  memory: {}
```

Put the actual key in `~/.zorro/secrets.env`. The YAML above refers to it by name.

```ini
ZORRO_MODEL_KEY=replace-me
```

### 3. Check the connection and start

```sh
npm run doctor -- --check-model
```

Fix any `FAIL` results using the [diagnostics guide](deploy/doctor.md). A warning that the backend is offline is expected before the first start.

Run `npm start` and open **[localhost:7800](http://localhost:7800)**. Try asking “Remind me in two minutes to stretch.” Check **Tasks** to see the reminder, then look for it in **Main chat**.

> [!WARNING]
> Local mode has no sign-in. Other programs on the same machine can use the API. Keep ports 7800 and 7802 private. For access from another device, use the [authenticated app behind HTTPS](deploy/README.md#access-from-other-devices).

## Where your data goes

Zorro keeps chats, tasks, goals and approvals in a SQLite database managed by Pi Durable. Personal facts live in daily Markdown files under `~/.zorro/memory/`. Zorro keeps short summaries in `~/.zorro/USER.md` and `~/.zorro/MEMORY.md`.

**Your model server receives the text it processes**, including messages used to learn facts. Choose a server you trust. You can disable learning and recall with `memory: false` in the [plugin settings](deploy/guide.md#plugins).

Zorro enforces [approvals](deploy/guide.md#actions-and-approvals) in code. If an action ends with `uncertain`, check the destination before trying again. It may already have succeeded.

## Find your way around

| I want to… | Open |
| --- | --- |
| Review or import memories | Knowledge `/knowledge` · Import `/import-memory` |
| Check upcoming work and past results | Tasks `/tasks` · Approvals `/approvals` · Activity `/activity` |
| Change the model or connect an account | Preferences `/preferences` · Connections `/connections` · Channels `/channels` |
| Troubleshoot or revoke a sign-in | Status `/status` · Devices `/devices` in remote mode |

The [full interface guide](deploy/guide.md#the-interface) covers the rest, including [Spaces](deploy/guide.md#snapshots-and-public-pages), [managed machines](deploy/guide.md#machines) and [voice calls](deploy/guide.md#voice-images-and-video).

## Run Zorro your way

- **One machine** — `npm start` serves the app and backend together. A browser is all you need.
- **Always on** — Run `npm run backend` and `npm run app` on the same host, then open [localhost:7802](http://localhost:7802). See [systemd and launchd](deploy/README.md) or [deploy a release on Linux](deploy/linux.md).
- **Desktop and mobile** — The optional [Electron](https://github.com/zorrobyte/zorro/tree/main/desktop) and [Expo](https://github.com/zorrobyte/zorro/tree/main/mobile) apps use the same web interface. Phones require HTTPS.

Use only one backend per data directory. Stop the combined service before switching to separate processes.

<details>
<summary><strong>Install the desktop and mobile apps</strong></summary>

## Install the desktop and mobile apps

Both are optional and built from the project's source, not from a release. There is no store version. Start Zorro first, and run each block from the main project folder.

**Desktop**, with Node 24 or later:

```sh
cd desktop
npm install
npm start
```

This opens `http://127.0.0.1:7802`, where `npm run app` listens. For another address, start it with one of these:

```sh
npm start -- --origin=http://127.0.0.1:7800        # the combined service
npm start -- --origin=https://zorro.example.com    # remote mode, exactly your ZORRO_ORIGIN
```

On a Mac you can also make an app of it that opens without a terminal:

```sh
cd desktop
npm ci
node node_modules/electron/install.js
npm run package:mac        # makes dist/mac/Zorro.app and checks it
```

The script does not install the app. `desktop/README.md` has the steps to copy it to Applications, update it and go back. The app is signed ad hoc and not notarized, so it is meant for the Mac that made it. Opened from the Finder, it takes its address from its own `settings.json`.

Notifications and the microphone are off in the desktop app until you allow them in its Options menu.

**Mobile**, with Node 24, and Xcode for iOS or Android Studio for Android:

```sh
cd mobile
npm install
npx expo install --check    # compares package versions with the Expo SDK
npm run ios                 # or: npm run android
```

In the app, enter your server's HTTPS address and sign in with the access key. The phone must trust the certificate.

[Tests](#desktop-and-mobile-apps) has the test commands for both.

</details>

## Backup and restore

Stop all services first. **Backups contain unencrypted secrets and personal data.** Keep them somewhere private. See [recovery and migration](deploy/recovery.md) or [reset an installation](deploy/reset.md).

<details>
<summary><strong>Back up, verify, restore or start over</strong></summary>

Both commands work offline. Stop the backend, the app and the action relay first. A backup is refused while something still uses the home.

```sh
npm run backup -- --output ~/zorro-backup-1                     # a new folder outside ~/.zorro
npm run backup -- --verify ~/zorro-backup-1 --digest DIGEST     # checks it, changes nothing
npm run restore -- --from ~/zorro-backup-1 --digest DIGEST      # into a new or empty home
```

- The backup prints a digest. Keep it somewhere else, to prove later that the backup was not changed.
- **A backup is not encrypted.** It holds your chats, files, facts, browser logins and `secrets.env`.
- To restore over an existing home, add `--replace`. The present home is renamed, not deleted.
- To move from a Mac to Linux, add `--portable` to the backup and the restore. This leaves out keys, browser logins and what only works on the old host, so it is not a complete backup.

Read [deploy/recovery.md](deploy/recovery.md) before you move to another host.

### Start over

A reset gives you an empty Zorro with your present settings and keys. It works offline, from the project folder, and needs the full path of the home:

```sh
node scripts/reset.ts --home /home/me/.zorro    # a dry run: lists what would happen, changes nothing
```

The dry run prints the text to confirm with. Stop the backend, the app and the action relay, then run the command again with that text after `--confirm`.

- **Nothing is deleted.** The whole old home is renamed to `/home/me/.zorro.before-reset-TIME`, next to the new one. To undo the reset, stop Zorro and rename it back.
- **The old folder is not a backup.** It is on the same disk, is not encrypted and holds all your data and keys. Make a backup first if you need one, and delete the folder yourself when you are sure.
- A reset does not uninstall Zorro. The program, its services and connected accounts stay.

Read [deploy/reset.md](deploy/reset.md) before you confirm.

</details>

## Development

Zorro runs TypeScript directly with Node.js. From a source checkout, run `npm ci`, `npm run check` and `npm test`. See [feature coverage](https://github.com/zorrobyte/zorro/blob/main/docs/coverage.md) for what the tests verify and [known limitations](deploy/guide.md#limitations) for platform constraints.

<details>
<summary><strong>Test the backend, browser and native clients</strong></summary>

## Tests

```sh
npm ci
npm run check
npm test
```

`npm run check` covers types and lint. It needs the development tools, so do not install with `--omit=dev` here.

The tests are in the project's source, not in a release. They use temporary folders and stand-ins for the model, the embeddings, Composio, ntfy, ffmpeg, the speech and image services, and Zorro's browser. They need no accounts or keys, and do not touch `~/.zorro`. You can also run [clips with a real ffmpeg](plugins/clips/README.md#trying-it-with-a-real-ffmpeg) and [speech with the real programs on a Mac](plugins/speech/README.md#is-it-ready). Those tests are skipped unless you ask for them. They do not prove that your own model server, services or connected apps work. For that, follow the [checks after a start](deploy/README.md#check-that-it-works).

### Desktop and mobile apps

The commands above do not cover the wrappers. Test each one in its own folder, starting from the main project folder:

```sh
cd desktop
npm install
npm run typecheck
npm test
```

```sh
cd mobile
npm install
npm run typecheck
npm test
```

The desktop tests use stand-ins for Electron and Apple's tools. They open no window and make no real app. The mobile tests cover the rules for addresses and links, not the native parts. After an update, check the desktop tray, dialogs, keys, microphone and `npm run package:mac` by hand, and follow "Check on a phone" in `mobile/README.md`.

### Smoke test with a real Chrome

On macOS and Linux, the browser tests use installed Google Chrome. To select a compatible Chrome or Chromium explicitly, run `ZORRO_TEST_CHROME=/absolute/path/to/chrome npm test`. Auto-detection skips these tests when Chrome is unavailable. An invalid explicit path fails the run. The tests use temporary data and local pages. To check Zorro’s separate `computer` plugin with your own model server and sites, use the following steps.

1. Set up the browser as in the [computer README](plugins/computer/README.md#setup-on-linux) and restart the backend.
2. Open `/computer`. It says so if a setting is wrong.
3. Ask in the chat: "Use your browser to open https://example.com and tell me the heading."
4. Approve the address at `/computer`. The page should appear there, and the answer in the chat should be "Example Domain".
5. Take control, click the link on the page, and hand the browser back.

If Chrome does not start, `/computer` shows the error. A common cause on Linux is that the system forbids Chromium's sandbox.

</details>

<details>
<summary><strong>Build and verify a release archive</strong></summary>

## Make a release

```sh
npm run release -- --output ~/zorro-release-1    # a new folder outside the project
npm run release -- --verify .                    # in an unpacked release: checks it, changes nothing
```

This packs the backend, the app and their guides into one archive for another host. It holds no settings, keys or chats, and leaves out `docs`, `desktop`, `mobile` and `tests`. The build does not run the tests. Follow [deploy/linux.md](deploy/linux.md) to install it.

</details>
