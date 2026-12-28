# Zorro

A self-hosted personal assistant for one owner, built on Pi Durable. It runs as ordinary Node processes on Linux or macOS, without containers. You supply the model through an OpenAI-compatible server.

| Process | Command | Port | Role |
| --- | --- | --- | --- |
| Backend | `npm run backend` | 7800 | Owns the database, chat, jobs and plugins. API only |
| App | `npm run app` | 7802 | Serves the web client, handles remote sign-in, passes requests to the backend. Never opens the database |
| Combined | `npm start` | 7800 | Backend and web client in one process, for use on one machine |
| Hindsight | started by the backend | 7801 | Long-term facts |

All of them listen on 127.0.0.1 only. The app and the backend must run on the same machine.

For services that start by themselves, remote access and upgrades, see [deploy/README.md](deploy/README.md). For backups and moving to another host, see [Backup and restore](#backup-and-restore). For what works, what does not and what has only been tested with stand-ins, see [docs/coverage.md](docs/coverage.md).

### Clients

There is one web interface, hosted by the app or by the combined service. A browser is enough to use it, and most browsers can add it to the home screen. The desktop and mobile apps are optional wrappers that show the same hosted pages. They contain no server, and the backend keeps working when no client is open.

| Client | Built with | Connects to | Guide |
| --- | --- | --- | --- |
| Browser | Nothing to install | http://localhost:7800 or http://localhost:7802 on the same machine, your HTTPS address from elsewhere | [First start](#first-start) |
| Desktop | Electron | The same addresses. Default `http://127.0.0.1:7802` | [desktop/README.md](desktop/README.md) |
| iOS and Android | Expo | An HTTPS address only, so Zorro must run in [remote mode](deploy/README.md#access-from-other-devices) | [mobile/README.md](mobile/README.md) |

Each wrapper is an npm project of its own, with its own packages. `npm ci` in the main folder does not install them. See [Install the desktop and mobile apps](#install-the-desktop-and-mobile-apps).

## Requirements

- Node 24 or later. It runs the TypeScript files directly, so there is no build step.
- An OpenAI-compatible model server. It is separate from Zorro.
- `uvx` (part of [uv](https://docs.astral.sh/uv/)) on the backend's `PATH`, unless you turn memory off. The first start downloads Hindsight.

## First start

Write the configuration before you start. Without a `config.yaml`, Zorro creates one with the original author's name and private model address, which will not work for you.

```sh
npm ci
mkdir -p -m 700 ~/.zorro
touch ~/.zorro/secrets.env
chmod 600 ~/.zorro/secrets.env
```

`~/.zorro/config.yaml`:

```yaml
owner: Your Name
timezone: Europe/Amsterdam
port: 7800

model: local/your-model-id   # provider/model, as listed below
thinking: low                # off, low, high or xhigh

providers:
  local:
    baseUrl: http://127.0.0.1:8000/v1
    key: ZORRO_MODEL_KEY     # the name of a variable, not the key itself
    models:
      - { id: your-model-id, context: 131072, images: false }

plugins:
  memory:
    port: 7801
```

`~/.zorro/secrets.env`:

```ini
ZORRO_MODEL_KEY=replace-me
```

Then run `npm start` and open http://localhost:7800. To run the two parts separately, use `npm run backend` and `npm run app` in two terminals and open http://localhost:7802.

Never run the combined service and a backend on the same home at the same time. Each database needs a single writer.

## Install the desktop and mobile apps

Both are optional and run from source. There is no installer or store version. Start Zorro first, and run each block from the main project folder.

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

**Mobile**, with Node 24, and Xcode for iOS or Android Studio for Android:

```sh
cd mobile
npm install
npx expo install --check    # compares package versions with the Expo SDK
npm run ios                 # or: npm run android
```

In the app, enter your server's HTTPS address and sign in with the access key. The phone must trust the certificate.

[Tests](#desktop-and-mobile-apps) has the test commands for both.

## Configuration

- Restart the backend after changing `config.yaml`, `secrets.env` or `persona.md`. An invalid main setting stops the start with an error.
- Your `providers` and `plugins` sections replace the built-in ones as a whole. They are not merged.
- A variable that is already set in the environment wins over `secrets.env`.
- `persona.md` is created on the first start and holds Zorro's character. Edit it freely.
- What you save at `/preferences` wins over `model`, `thinking` and `persona.md`. See [Preferences](#preferences).
- Every plugin is loaded unless you set it to `false`, for example `memory: false`. Some do nothing until you configure them.

| Variable | Read by | Meaning |
| --- | --- | --- |
| `ZORRO_HOME` | Backend | Data folder. Default `~/.zorro` |
| `ZORRO_APP_PORT` | App | Default 7802 |
| `ZORRO_BACKEND_PORT` | App | Default 7800. Must match `port` in `config.yaml` |
| `ZORRO_ORIGIN` | App | Turns on remote mode. Also read by the backend, to keep Zorro's own browser away from the app |
| `ZORRO_ACCESS_KEY` | App | Sign-in key for remote mode |

The app does not read `config.yaml` or `secrets.env`. Its variables come from its environment.

### Plugins

| Plugin | Default | Details |
| --- | --- | --- |
| `chat` | On. Transcription and video frames need setup | [README](plugins/chat/README.md) |
| `memory` | On, needs `uvx` | [README](plugins/memory/README.md) |
| `importer` | On. Needs `memory` to check and save facts | [Import from another assistant](#import-from-another-assistant) |
| `intelligence` | On. Nightly review at 03:00, goal study every 6 hours | [README](plugins/intelligence/README.md) |
| `proactive` | On. At most 2 messages a day, quiet from 21:00 to 08:00 | [README](plugins/proactive/README.md), options below |
| `preferences` | On | Below |
| `goals`, `watches` | On. Watches need `proactive` | Managed in chat and in the desk |
| `spaces` | On | [README](plugins/spaces/README.md) |
| `gallery` | On. Shows files from `library`, `workspace` and `spaces` | [The interface](#the-interface) |
| `network` | On. Makes no network requests | [README](plugins/network/README.md) |
| `mail` | Off. The Inbox needs `enabled: true` and Gmail connected through `connections` | [Inbox](#inbox) |
| `specialists` | On. 3 at once, 20 an hour, 10 minutes each | Below |
| `web` | On. Uses DuckDuckGo unless you set `searxng` | Below |
| `schedule` | On | [README](plugins/schedule/README.md) |
| `library` | On | [README](plugins/library/README.md) |
| `workspace` | On. Shell commands are off | [README](plugins/workspace/README.md) |
| `actions` | Every kind of action is off until you list it | [README](plugins/actions/README.md) |
| `connections` | Needs a Composio key and user id | [README](plugins/connections/README.md) |
| `channels` | Every channel is off | [README](plugins/channels/README.md) |
| `notify` | Needs an ntfy topic | [README](plugins/notify/README.md) |
| `computer` | Off | [README](plugins/computer/README.md) |

Options that have no README of their own:

```yaml
plugins:
  proactive:
    settings:
      reviewTimes: ["08:30", "13:00", "17:30"]
      quietStart: "21:00"
      quietEnd: "08:00"
      dailyLimit: 2          # messages Zorro starts by itself
      modelDailyLimit: 6     # private reviews
      spacingMinutes: 90
  intelligence:
    studyMinutes: 360
    nightHour: 3
    # goalReferences:        # exact goal titles, public HTTPS pages, 3 per goal and 12 in all
    #   Learn TypeScript: ["https://www.typescriptlang.org/docs/"]
  specialists:
    maxParallel: 3
    maxPerHour: 20
    maxMinutes: 10
    maxWebCalls: 12
  web:
    searxng: http://127.0.0.1:8888   # leave out to use DuckDuckGo
```

Proactive settings that you change in the desk are stored in the database and win over the ones in YAML. Watches you asked for are delivered even during quiet hours, a pause or after the daily limit. Urgent items can also arrive during quiet hours.

A program on the same machine can hand Zorro something to consider. This only queues an observation, and the limits above apply to it.

```sh
curl -fsS http://127.0.0.1:7800/api/initiative/events \
  -H 'content-type: application/json' \
  -d '{"id":"backup-1","title":"Backup failed","detail":"The disk is full.","source":"backup script"}'
```

### The interface

| Where | What |
| --- | --- |
| `/` | Main chat, side chats, search, attachments, dictation, live voice and calls |
| Zorro's panel, from the avatar in the chat | Activity, schedule, approvals, identity and memory, inbox. It only reads |
| `/desk` | Feed, ideas, goals, actions, permissions, watches, reflections, activity, settings |
| `/tasks` | Reminders, scheduled work, running work, activity and usage |
| `/gallery` | Documents, images, videos, audio, Spaces and workspace files |
| `/files`, `/workspace` | Finished documents, and the shared working folder |
| `/spaces` | Small interactive pages with saved data |
| `/network` | Sharing single items with someone else who runs Zorro, by copy and paste |
| `/import-memory` | Bringing facts over from another assistant. Also under Data controls in the settings window |
| `/knowledge`, `/computer`, `/connections`, `/channels`, `/preferences`, `/feedback` | See the sections and plugin pages for each |

The settings window opens from the rail or with Ctrl+, (⌘, on a Mac). It gathers settings from the pages above and marks what Zorro cannot do as unavailable. Appearance, voice and shortcut choices are kept in the browser, not on the server.

A page whose plugin is off is left out of the menus.

### Preferences

At `/preferences`, or under General in the settings window, you set the assistant's name, persona, model and thinking level. Changes apply at once and also cover specialists, browser tasks and background reviews. Work that is already running keeps the model it started with, and Hindsight changes model only after a restart of the backend.

They are saved in `~/.zorro/preferences.json`. Zorro never writes to `config.yaml` or `secrets.env` for this, so only models listed under `providers` can be chosen. "Use defaults" returns to `config.yaml` and `persona.md`.

### Feedback

`/feedback` shows each message Zorro sent by itself and why you got it. There you can:

- rate a message as useful or not useful, or dismiss it. Ratings, reactions in the chat and dismissals make that category more or less frequent, but never raise the daily limits
- mute a category for a week or until you unmute it. Reminders and notices you asked for still arrive
- see and edit commitments: things you promised or wait for, taken from your own words
- change the limits

### Specialists

Zorro can hand research, analysis, writing or review to a specialist, which sees only its assignment. Only research can use the web. Jobs are kept in `zorro.sqlite` with everything else.

Older versions kept them in a separate `specialists.sqlite`. The first start after an upgrade copies those jobs over, and unfinished ones start again if the request behind them is still open. The old file is not changed. Keep it until the log says `took over … job(s) from specialists.sqlite`. If the copy fails, the log says so and the next start tries again.

## Memory

Hindsight stores facts about the owner: people, plans, preferences and the like. That is its only job. Chat history, goals, tasks and files are in Zorro's own database and folders.

- The backend starts Hindsight 1.4.1 through `uvx` and restarts it if it stops. Do not start it yourself.
- It uses the model that is selected when the backend starts, with the same address and key, so chat text goes to that server for fact extraction.
- Messages that look like they hold passwords, codes or card numbers are not sent to it. This goes by patterns and can miss some. See the [memory README](plugins/memory/README.md#what-is-never-sent-to-hindsight).
- Its data is a PostgreSQL database in `~/.zorro/hindsight`, which works only on the same operating system and processor type. Its logs, `hindsight.log` and `hindsight.err.log`, start over each time it starts.
- See, add, correct and forget facts at `/knowledge`.
- Chat works while Hindsight is offline, and learning catches up later. With `memory: false`, nothing collects facts instead.

### Import from another assistant

Open `/import-memory`, or Data controls in the settings window.

1. Copy the message on the page and send it to your other assistant.
2. Paste its answer. Zorro lists the facts it finds, up to 300 at a time.
3. Edit or untick facts, and confirm. Only the ones you chose are saved, one by one, in Hindsight.

Before you confirm, each fact is compared with what Zorro already knows, so Hindsight must be running. Facts that look like passwords, codes or account numbers, or that ask not to be remembered, cannot be imported as they are. This goes by patterns and can miss some. Hindsight may reword a fact or record nothing from it.

Only facts are imported, not chats or files. Zorro does not connect to the other assistant.

## Connected apps and Telegram

[Composio](https://composio.dev) is a cloud service that holds the sign-ins to your other apps and passes calls to them. It does not run Zorro, its model or its memory. The content of those calls does go through Composio.

1. Put your Composio project key in `secrets.env` as `COMPOSIO_API_KEY`.
2. Add a user id and the apps you want. The default list has only Google Workspace apps, so **Telegram must be listed**. Your list replaces the default.

   ```yaml
   plugins:
     connections:
       userId: zorro-home     # keep it: changing it means signing in again
       toolkits: [gmail, googlecalendar, googledrive, telegram]
   ```

3. Restart the backend and connect each app at `/connections`.
4. Turn on the channels you want at `/channels`: Telegram, Gmail or Google Calendar. Telegram also asks for your numeric user ID.

Telegram joins the same conversation as the web chat, and answers only your account in its private chat with the bot. Zorro polls it, so no public address is needed, but the bot must not have a webhook. The Gmail and Calendar channels only read, and pass changes to the proactive plugin.

When Zorro uses a connected app from chat, calls that Composio marks as read-only run at once. Every other call waits for your approval at `/connections`.

### Inbox

The Inbox tab in Zorro's panel shows up to 25 messages from your Gmail inbox. It is off until you connect Gmail as above and add this:

```yaml
plugins:
  mail:
    enabled: true
```

It reads Gmail each time you open or refresh it. It stores nothing and does not pass the mail to the model. It cannot send, archive or delete. Reply and Forward put an unsent draft in the chat. The draft names the sender, subject and message id, so sending it does give those to the model. The Gmail channel at `/channels` is separate: it stores short previews and can show changes to the model.

## Actions and approvals

Actions work in local apps: calendar events, reminders, email drafts and sends, opening web pages and opening apps. Zorro does not know about a kind of action until you list it:

```yaml
plugins:
  actions:
    local: [browser_open, app_open]
```

A listed action asks you first, unless you allow it under Permissions in the desk. Sending email always asks. See the [actions README](plugins/actions/README.md) for all kinds, permissions and the Mac relay.

Actions in the desk is the shared list of waiting requests. It shows local actions, which you decide there, and calls to connected apps, with a link to `/connections` where you decide those. Both count in the number of waiting requests and in phone alerts. Workspace commands and steps of Zorro's own browser are not in this list. You approve them at `/workspace` and `/computer`.

## Backup and restore

Both commands work offline. Stop the backend, the app and the action relay first. A backup is refused while something still uses the home.

```sh
npm run backup -- --output ~/zorro-backup-1                     # a new folder outside ~/.zorro
npm run backup -- --verify ~/zorro-backup-1 --digest DIGEST     # checks it, changes nothing
npm run restore -- --from ~/zorro-backup-1 --digest DIGEST      # into a new or empty home
```

- The backup prints a digest. Keep it somewhere else, to prove later that the backup was not changed.
- **A backup is not encrypted.** It holds your chats, files, facts, browser logins and `secrets.env`.
- To restore over an existing home, add `--replace`. The present home is renamed, not deleted.

Read [deploy/recovery.md](deploy/recovery.md) before you move to another host, and if Hindsight keeps running after you stop Zorro.

## Access and safety

- **On one machine** there is no sign-in. Any program on that machine can use the API. Never put port 7800, 7801 or a local-mode 7802 behind a tunnel or public proxy.
- **From other devices**, use the app in remote mode behind an HTTPS proxy. It asks for an access key. See [deploy/README.md](deploy/README.md#access-from-other-devices). `npm start` has no remote mode.
- Approvals are enforced in code, not by the model. If an outcome is "uncertain", check the app concerned before you ask again.
- An approved workspace command is not sandboxed. It can read everything your user can, including `secrets.env`.

## Limitations

[docs/coverage.md](docs/coverage.md) has the full picture. The main limits:

- One owner. There are no accounts or roles.
- No image, video or podcast generation. The gallery's New and Edit buttons only write a request for the chat. Zorro can draw simple pictures from SVG and make documents.
- No wallet, payments or saved passwords. You enter those yourself in Zorro's browser.
- Zorro cannot see or control your desktop. It can only run the action kinds you list, and use a browser of its own.
- `/health` says that the API answers. It does not check the model, Hindsight or Composio.
- Telegram handles text and captions only. It delivers answers to your Telegram messages, not reminders or messages that Zorro starts. Approvals are given in the web app.
- Phone alerts through ntfy have a fixed text and are not retried.
- Calendar, Reminders and Mail actions without Composio need macOS. Desktop Linux can only open web pages. A headless Linux host can use the [Mac relay](plugins/actions/README.md#https-relay).
- The setup guide for Zorro's own browser covers Linux only.
- Web tools reach public sites over IPv4 only.
- Voice and calls use the browser's own speech features, which may send audio to its maker. They take turns, need HTTPS or the machine itself, and do not work in every browser.
- The desktop app refuses the microphone, so dictation and voice do not work in it. The mobile app has no notifications of its own and cannot save the chat export from the settings. Their READMEs list the other limits.
- Watches and channels poll, so something that changes and changes back between checks can be missed.
- Forgetting a fact or deleting a file does not remove it from old chat records or backups.

## Tests

```sh
npm ci
npm run check
npm test
```

`npm run check` covers types and lint. It needs the development tools, so do not install with `--omit=dev` here.

The tests use temporary folders and stand-ins for the model, Hindsight, Composio and the browser. They need no accounts or keys, and do not touch `~/.zorro`. They do not prove that your own model server, Hindsight or connected apps work. For that, follow the [checks after a start](deploy/README.md#check-that-it-works).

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

The desktop tests use stand-ins for Electron and open no window. The mobile tests cover the rules for addresses and links, not the native parts. After an update, check the desktop tray, dialogs and keys by hand, and follow [Check on a phone](mobile/README.md#check-on-a-phone).

### Smoke test with a real Chrome

On a Mac with Google Chrome installed, `npm test` opens some of Zorro's own pages in headless Chrome. Elsewhere those tests are skipped. Zorro's own browser, the `computer` plugin, is always replaced by a stand-in. After you set up that plugin, or update Chrome or `playwright-core`, check it by hand. This uses your model server and the internet.

1. Set up the browser as in the [computer README](plugins/computer/README.md#setup-on-linux) and restart the backend.
2. Open `/computer`. It says so if a setting is wrong.
3. Ask in the chat: "Use your browser to open https://example.com and tell me the heading."
4. Approve the address at `/computer`. The page should appear there, and the answer in the chat should be "Example Domain".
5. Take control, click the link on the page, and hand the browser back.

If Chrome does not start, `/computer` shows the error. A common cause on Linux is that the system forbids Chromium's sandbox.
