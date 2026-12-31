# Zorro user guide

[First start](../README.md#first-start) · [Deployment](README.md) · [Backup and restore](../README.md#backup-and-restore)

| Topic | Jump to |
| --- | --- |
| Setup | [Processes](#processes) · [Diagnostics](#check-an-installation) · [Configuration](#configuration) · [Plugins](#plugins) |
| Everyday use | [Interface](#the-interface) · [Chats](#main-chat-and-side-chats) · [Preferences](#preferences) · [Memory](#memory) |
| Integrations | [Connected apps and Telegram](#connected-apps-and-telegram) · [Notifications](#notifications) · [Voice and media](#voice-images-and-video) |
| Background work | [Approvals](#actions-and-approvals) · [Tasks](#scheduled-tasks) · [Goals](#goal-execution) · [Machines](#machines) |
| Boundaries | [Access and safety](#access-and-safety) · [Limitations](#limitations) |

## Processes

| Process | Command | Port | Role |
| --- | --- | --- | --- |
| Backend | `npm run backend` | 7800 | Owns the database, memory, chat, jobs and plugins. API only |
| App | `npm run app` | 7802 | Serves the web client, handles remote sign-in, passes requests to the backend. Never opens the database |
| Combined | `npm start` | 7800 | Backend and web client in one process, for use on one machine |

Native services listen on 127.0.0.1 only. The app and backend must share the same local network namespace. The [Docker setup](docker.md) keeps the backend on loopback and publishes only the authenticated gateway on host loopback.

### Clients

There is one web interface, hosted by the app or by the combined service. A browser is enough to use it, and most browsers can add it to the home screen. The desktop and mobile apps are optional wrappers that show the same hosted pages. They contain no server, and the backend keeps working when no client is open.

| Client | Built with | Connects to | Guide |
| --- | --- | --- | --- |
| Browser | Nothing to install | http://localhost:7800 or http://localhost:7802 on the same machine, your HTTPS address from elsewhere | [First start](../README.md#first-start) |
| Desktop | Electron | The same addresses. Default `http://127.0.0.1:7802` | `desktop/README.md` |
| iOS and Android | Expo | An HTTPS address only, so Zorro must run in [remote mode](README.md#access-from-other-devices) | `mobile/README.md` |

Each wrapper is an npm project of its own, with its own packages. `npm ci` in the main folder does not install them. See [Install the desktop and mobile apps](../README.md#install-the-desktop-and-mobile-apps).

### Check an installation

Run `npm run doctor` to check Node, packages, permissions, settings, ports and services. It works before `npm ci`, makes no changes and keeps keys out of the report.

| Command | Effect |
| --- | --- |
| `npm run doctor` | Checks this machine only |
| `npm run doctor -- --check-model` | Also asks the model server for its list of models |
| `npm run doctor -- --smoke-model` | Has the model answer one fixed sentence, which can cost money |

While Zorro runs, `/status` shows how its parts are. See [deploy/doctor.md](doctor.md) for every check.

Two more scripts try out memory and chats on made-up words, in a temporary home that they delete at the end. Your own chats and facts are not read, so Zorro can keep running.

| Command | Effect |
| --- | --- |
| `node scripts/check-memory.ts --check-model` | Has your model learn a made-up fact, then recalls, corrects and forgets it. Can cost money |
| `node scripts/check-chats.ts` | Checks that chats stay apart and that deleted messages stay gone. Asks no model |
| `node scripts/check-chats.ts --check-model` | Also has the model answer from other chats. Only with a model on this machine or a private network |

With `--check-model` they read the configuration, key and chosen model from your home. A pass holds for that model and that run. `--help` lists the options, and the [chat README](../plugins/chat/README.md#checking-that-chats-stay-apart-and-find-each-other) says what the second one does not show.

## Configuration

- Restart the backend after changing `config.yaml` or `secrets.env`. An invalid main setting stops the start with an error.
- Your `providers` and `plugins` sections replace the built-in ones as a whole. They are not merged.
- A variable that is already set in the environment wins over `secrets.env`.
- `IDENTITY.md` (name and self-description) and `SOUL.md` (character and values) are created on the first start. Edit them freely, without a restart. See [Preferences](#preferences).
- The model and thinking level you save at `/preferences` win over `model` and `thinking`.
- Every plugin is loaded unless you set it to `false`, for example `memory: false`. Some do nothing until you configure them.

| Variable | Read by | Meaning |
| --- | --- | --- |
| `ZORRO_HOME` | Backend | Data folder. Default `~/.zorro` |
| `ZORRO_APP_PORT` | App | Default 7802 |
| `ZORRO_BACKEND_PORT` | App | Default 7800. Must match `port` in `config.yaml` |
| `ZORRO_ORIGIN` | App | Turns on remote mode. Also read by the backend, to keep Zorro's own browser away from the app |
| `ZORRO_ACCESS_KEY` | App | Sign-in key for remote mode |
| `ZORRO_PAGES_ORIGIN`, `ZORRO_PAGES_PORT` | App | Address and port for [public pages](pages.md). Off unless both are set |

The app does not read `config.yaml` or `secrets.env`. Its variables come from its environment.

### Plugins

| Plugin | Default | Details |
| --- | --- | --- |
| `chat` | On. Transcription and video frames need setup | [README](../plugins/chat/README.md) |
| `memory` | On. Search by meaning needs setup | [Memory](#memory), [README](../plugins/memory/README.md) |
| `importer` | On. Needs `memory` to check and save facts | [Import from another assistant](#import-from-another-assistant), [README](../plugins/importer/README.md) |
| `intelligence` | On. Nightly review at 03:00, goal study every 6 hours | [README](../plugins/intelligence/README.md) |
| `skills` | On. Automatically suggested procedures; owner review before adoption | [README](../plugins/skills/README.md) |
| `proactive` | On. At most 6 messages a day, quiet from 21:00 to 08:00 | [README](../plugins/proactive/README.md), options below |
| `preferences` | On | Below |
| `goals` | On. Optional recurring execution uses `schedule` | [README](../plugins/goals/README.md) |
| `watches` | On. Needs `proactive` | [README](../plugins/watches/README.md) |
| `spaces` | On. Public pages are off | [README](../plugins/spaces/README.md) |
| `gallery` | On. Shows files from `library`, `workspace` and `spaces` | [The interface](#the-interface) |
| `mail` | Off. The Inbox needs `enabled: true` and Gmail connected through `connections` | [Inbox](#inbox) |
| `specialists` | On. 3 at once, 20 an hour, 10 minutes each | Below |
| `web` | On. Uses DuckDuckGo unless you set `searxng` | Below |
| `schedule` | On | [Scheduled tasks](#scheduled-tasks), [README](../plugins/schedule/README.md) |
| `library` | On | [README](../plugins/library/README.md) |
| `workspace` | On. Shell commands are off | [README](../plugins/workspace/README.md) |
| `machines` | Off. Named and one-off commands, approved individually | [Machines](#machines), [README](../plugins/machines/README.md) |
| `actions` | Every kind of action is off until you list it | [README](../plugins/actions/README.md) |
| `approvals`, `activity` | On. They show what other plugins recorded | [approvals](../plugins/approvals/README.md), [activity](../plugins/activity/README.md) |
| `status`, `usage` | On | [status](../plugins/status/README.md), [usage](../plugins/usage/README.md) |
| `help` | On | [README](../plugins/help/README.md) |
| `connections` | Needs a Composio key and user id | [README](../plugins/connections/README.md) |
| `channels` | Every channel is off | [README](../plugins/channels/README.md) |
| `triggers` | Off. Lets Composio wake the Gmail and Calendar channels sooner | [deploy/triggers.md](triggers.md) |
| `notify` | Needs an ntfy topic | [Notifications](#notifications), [README](../plugins/notify/README.md) |
| `speech` | Off. Needs a speech service of yours, or a Mac set up for it | [Voice, images and video](#voice-images-and-video), [README](../plugins/speech/README.md) |
| `podcasts` | On, for programs that record a script. Needs `speech` and `library` | [README](../plugins/podcasts/README.md) |
| `render` | Off. Needs an image service on the same machine | [Voice, images and video](#voice-images-and-video), [README](../plugins/render/README.md) |
| `clips` | Off. Needs ffmpeg and `library` | [Voice, images and video](#voice-images-and-video), [README](../plugins/clips/README.md) |
| `computer` | Off | [README](../plugins/computer/README.md) |

Options that have no README of their own:

```yaml
plugins:
  proactive:
    settings:
      reviewTimes: ["08:30", "10:45", "13:00", "15:15", "17:30", "19:45"]
      quietStart: "21:00"
      quietEnd: "08:00"
      dailyLimit: 6          # messages Zorro starts by itself
      modelDailyLimit: 18    # private reviews
      spacingMinutes: 45
      sourceDailyLimit: 3
      sourceCooldownMinutes: 120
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

Use **Quiet hours and limits** under Notifications or open `/desk#settings` to see today's use. Preview the Active or Light pace, adjust any field and save. Light restores the earlier limits of two messages and six private reviews a day. Saved settings take precedence over YAML. Watches you asked for are delivered even during quiet hours, a pause or after the daily limit. Urgent items can also arrive during quiet hours.

A program on the same machine can hand Zorro something to consider. This only queues an observation, and the limits above apply to it.

```sh
curl -fsS http://127.0.0.1:7800/api/initiative/events \
  -H 'content-type: application/json' \
  -d '{"id":"backup-1","title":"Backup failed","detail":"The disk is full.","source":"backup script"}'
```

## The interface

| Where | What |
| --- | --- |
| `/` | Main chat, side chats, search, attachments, dictation, live voice and calls |
| Zorro's panel, from the avatar in the chat | Activity, schedule, approvals, identity and memory, inbox. Decisions are made on other pages, but you can edit `IDENTITY.md` and `SOUL.md` here |
| `/desk` | Feed, ideas, goals, actions, permissions, watches, reflections, activity, settings |
| `/approvals` | Everything that waits for your decision, in one list |
| `/tasks` | Reminders, scheduled work and its app permissions, running work, activity and usage |
| `/activity` | What Zorro did and what came of it |
| `/watches` | Pages that Zorro checks for you, and what each check found |
| `/status` | Whether the parts of Zorro work |
| `/devices` | Signed-in devices, in remote mode. Served by the app only |
| `/machines` | Choose a managed machine, request a command, decide and check its output |
| `/skills` | Review suggested procedures, manage revisions and export portable Markdown |
| `/gallery` | Documents, images, videos, audio, Spaces and workspace files |
| `/files`, `/workspace` | Finished documents, and the shared working folder |
| `/clips` | Videos made from your images, when `clips` is set up |
| `/spaces` | Small interactive pages with saved data, their snapshots and public pages |
| `/import-memory` | Bringing facts over from another assistant. Also under Data controls in the settings window |
| `/help` | A short guide, and a problem report that only you copy or save. Nothing is sent |
| `/knowledge`, `/computer`, `/connections`, `/channels`, `/preferences`, `/feedback` | See the sections and plugin pages for each |

Open Settings from the rail or with Ctrl+, (⌘, on a Mac). Theme, language, voice and shortcut choices stay in this browser. In **Voice and avatar**, choose a picture, preview the crop and save it for all your devices. The browser sends only a 160 × 160 square of pixels to your backend. Zorro stores it privately in `avatar.rgba64` in Zorro Home. **Use default** removes the saved picture.

A page whose plugin is off is left out of the menus.

### Main chat and side chats

Main chat is permanent and receives scheduled work. Use the plus beside **Side chats** for another subject, or continue from a specific message in its own chat. Side chats can run in parallel, and you can name, pin, archive or delete them.

This tab keeps unsent text and reply targets separately for each chat, including across reloads. Zorro checks the original message before restoring the quote. A deleted or hidden original leaves your unsent text in place. Loading a draft never sends it.

- **Search.** The search above the chat list finds messages that hold every word, newest first. Put words in quotes to find them side by side. Ctrl+K (⌘K on a Mac) searches chats, goals, files and Spaces together. Both go by words, not by meaning.
- **Looking up other chats.** Main chat can search and read your side chats, and side chats can read Main chat and one another. Ask in the app for something from an earlier conversation. Zorro can link back to the exact message. Each chat keeps its own context. Scheduled work, Telegram and specialists cannot use these transcript tools.
- **What stays out.** Zorro does not see messages you deleted or hid, and sees archived chats only when you mean them. See the [chat README](../plugins/chat/README.md#looking-up-other-chats).

### Snapshots and public pages

At `/spaces` you can publish a Space in two ways. Only you can do either; Zorro has no tool for it.

| | Snapshot | Public page |
| --- | --- | --- |
| Who can open it | You, signed in | Anyone with the link |
| What it holds | The working page and its saved data, frozen | Text, styles and pictures only, without scripts or saved data |
| Setup | None | Off by default. Needs `publicOrigin`, a public HTTPS name and a port of its own |

You approve each public page as it will be shown, and every update again. The app then answers one address on a separate port, so the app itself can stay on a private network. You run the proxy and the address yourself. Follow [deploy/pages.md](pages.md). It works with `npm run app`, not with `npm start`.

### Preferences

At `/preferences`, or under General in the settings window, you set the assistant's name, persona, model and thinking level. Changes apply at once and also cover specialists, browser tasks and background reviews. Work that is already running keeps the model it started with. Memory uses the new one from its next request.

The name and persona are kept in two Markdown files in `~/.zorro`:

- `IDENTITY.md` has the name on a line `Name: Zorro`. Everything else in it is how the assistant describes itself.
- `SOUL.md` is the persona: how it talks, behaves and decides.

You can also edit them in any text editor. The main chat and side chats use an edit within a few seconds. Keep them regular files: links are not followed. Only you change these files, never a conversation or anything from outside. If one cannot be used, the settings say why and the earlier version stays in use. Fix it before the next restart, because Zorro does not start with a file it cannot read.

An older `persona.md`, and a name or persona in `preferences.json`, are taken over once when the new files do not exist yet. After that `persona.md` is only read for "Use defaults".

The model and thinking level are saved in `~/.zorro/preferences.json`. Zorro never writes to `config.yaml` or `secrets.env` for this, so only models listed under `providers` can be chosen. "Use defaults" returns to the name Zorro, the original persona and `config.yaml`. It keeps your self-description.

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

Zorro remembers facts about you: people, plans, preferences and the like. They are ordinary Markdown files in Zorro Home, and memory is part of the backend:

| File | What is in it |
| --- | --- |
| `memory/YYYY-MM-DD.md` | The facts, by day, each with your own words and where they came from. These files are the only source |
| `USER.md`, `MEMORY.md` | Two short summaries that Zorro always has at hand. The model keeps them up to date |

- **Learning.** Zorro learns from what you write in the main chat and your side chats, usually about two minutes after a chat goes quiet. The model you chose for the main chat picks out the facts, so your words go to that server. What Zorro and other people wrote does not count as a fact about you.
- **Secrets.** Messages that look like they hold passwords, codes or card numbers, or that ask not to be remembered, are left out. This goes by patterns and can miss some.
- **Recall.** Matching facts come along with your message before each reply. Search goes by words. With [local embeddings](embeddings.md) it also finds other words for the same thing.
- **Control.** At `/knowledge` you see, add, correct and forget facts, edit the two summaries, and pause learning for one chat or all of them. What you write while it is paused is never learned.
- **People and groups.** Label a fact in `/knowledge` to group it by a person or group. Labels live with the fact in Markdown. The model neither assigns nor receives them. See [People and groups](../plugins/memory/README.md#people-and-groups).
- **Trouble.** Chat goes on without memory if the files cannot be opened or the model fails, and learning is tried again later.

`memory: {}` is memory with the defaults. With `memory: false` nothing learns or recalls, `/knowledge` does not exist, and the files stay as they are. There are two optional settings, `captureFromNow` for [an upgrade](#upgrade-from-an-earlier-memory) and `embeddings`:

```yaml
plugins:
  memory:
    embeddings:              # set up Python and the model first, see deploy/embeddings.md
      enabled: true
      python: /Users/you/.zorro-embeddings/bin/python
```

### Upgrade from an earlier memory

Earlier versions kept facts in a separate server with a database. Zorro no longer uses either.

1. Stop the old version completely, and make a backup.
2. In `config.yaml`, remove `port` and `external` under `plugins.memory`. They are ignored, and the doctor names them.
3. If Zorro should not learn from chats that are already there, set this before the first start of the new version:

   ```yaml
   plugins:
     memory:
       captureFromNow: true
   ```

   That start skips everything written until then, for good. It happens once in the life of a home, so it is safe to leave the setting in or to remove it later. Without it, learning goes on from where it had got to. In a home where memory was never on, that is the beginning of the main chat.

The old facts are not converted. Their database folder stays where it is, see [An old memory database](recovery.md#an-old-memory-database). You can add what matters at `/knowledge` or paste a list at `/import-memory`.

### Import from another assistant

Open `/import-memory`, or Data controls in the settings window.

1. Start in one of two ways:
   - **An answer.** Copy the message on the page, send it to your other assistant and paste what it answers. No model is asked.
   - **An export of your chats.** Choose the file you got from ChatGPT, Claude, Gemini or Meta AI: ZIP, JSON or text, up to 100 MB. Zorro picks out the messages you wrote and shows them. Only when you press the button do they go to the model of your main chat, which looks for facts.
2. Zorro lists the facts it finds, up to 300 at a time.
3. Edit or untick facts, and confirm. Only the ones you chose are saved, one by one, in the words you see.

A large export is read in part: the newest chats first, in at most 10 parts of 200 messages or 24,000 characters. The page says how many messages are left. In remote mode, the example proxy stops anything over 8 MiB at this address. For a larger file, raise its limit for `/import-memory/upload`.

Before you confirm, each fact is compared with what Zorro already knows, so memory must be on and ready. Facts that look like passwords, codes or account numbers, or that ask not to be remembered, cannot be imported as they are. This goes by patterns and can miss some.

Only facts are kept. The chats themselves are not brought over, and the file is not stored. Zorro does not connect to the other assistant. The [importer README](../plugins/importer/README.md#files) has the formats it reads.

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

Telegram has its own side chat for each connected bot account and owner ID. Read and search that chat in the app, and write from your private chat with the bot in Telegram. You can also continue from a message in a new side chat in the app. Polling needs no public address and requires the bot to have no webhook. The Gmail and Calendar channels read changes and pass them to the proactive plugin.

By default, calls that only read run at once, and every change waits for your approval. At `/connections` you can make this stricter for each app or tool, also for work in the background. There is no setting that lets changes run without asking. The one exception is the Telegram channel, which may send replies to your own chat while it is on.

### Inbox

The Inbox tab in Zorro's panel shows up to 25 messages from your Gmail inbox. It is off until you connect Gmail as above and add this:

```yaml
plugins:
  mail:
    enabled: true
```

It reads Gmail each time you open or refresh it. It keeps no copy of the inbox and does not pass the mail to the model. It cannot archive or delete.

- **Reply** and **Forward** open a form. Submit the draft for approval at `/connections`. While it is pending you can edit and replace it in the Inbox. Replacing it withdraws the earlier request and requires fresh approval. If the earlier request was already approved, the edit stops. Check the outcome before sending anything else. These requests stay out of the model’s context.
- **Reply in chat** and **Forward in chat** put an unsent message in the chat box. It names the sender, subject and message id, so sending it does give those to the model.

The Gmail channel at `/channels` is separate: it stores short previews and can show changes to the model.

## Actions and approvals

Actions work in local apps: calendar events, reminders, email drafts and sends, opening web pages and opening apps. Zorro does not know about a kind of action until you list it:

```yaml
plugins:
  actions:
    local: [browser_open, app_open]
```

A listed action asks you first, unless you allow it under Permissions in the desk. Sending email always asks. See the [actions README](../plugins/actions/README.md) for all kinds, permissions and the Mac relay.

`/approvals` collects pending local actions, connected app requests, workspace and machine commands, and browser steps. You can decide there, on the page for the request or on the cards below the chat. Check `/activity` for the actual outcome.

To upload to a site in [Zorro’s browser](../plugins/computer/README.md), take control yourself and choose **Upload a file**. Confirm the exact address, field and one file of up to 2 MB. The site may receive the file immediately. The offer is single-use, expires after five minutes and requires one visible file field on the main page.

With `approvals` on, phone alerts can also cover machine commands, workspace commands and browser steps.

### Machines

Open **Settings → Devices → Machines** or `/machines`. Add the machines you manage under `plugins.machines` in the backend configuration. The [configuration example](../plugins/machines/README.md) covers macOS, Windows, Linux and a NAS. Use existing SSH accounts and verified host keys, or explicitly choose local execution on the backend host. The backend needs system OpenSSH for remote work.

Select a machine and review a named command or, when enabled, enter a one-off command. Zorro can propose a command in chat. Schedules can request named commands only on machines where you enable that option. Every command waits for a separate approval. Review the account, target, command and consequences. Commands have the account's privileges. Keep credentials out of command text and output.

Each machine handles one command at a time. Other machines can run in parallel. The machine page keeps exit status, bounded output and recent history. A lost SSH connection or an interrupted run can leave the outcome uncertain. Check the target before repeating it.

### Scheduled tasks

Ask in the chat for a reminder or a recurring task, or choose **New task** at `/tasks`. A due task is sent to the main chat, where Zorro does it and answers. At `/tasks` you can edit, pause, resume, run, stop and delete tasks, and see how each run ended.

- A run that fails is tried up to 8 times by default. An attempt that may already have changed something is not repeated. It ends as `uncertain`, and you check what happened.
- If Zorro was off, one late run stands for all the times it missed.
- A repeating task that goes wrong 3 times in a row waits for you.

### Goal execution

Open a goal and choose **Schedule goal execution**. Review the proposed next step, choose a cadence, then select **Enable goal execution**. The default is Monday at 9 am in your configured time zone. Each goal can have one execution task, with **Run now**, pause, editing and recent run history in the goal. The usual approval rules apply to each run. Completing, archiving or muting the goal suspends future runs. Use **Resume execution** when you want them back. Saving a goal alone leaves it in tracking mode.

### Permissions for scheduled work

Nobody is there to answer when a task runs at night, so it has rules of its own:

- **Local actions.** Permissions in the desk has a separate rule for unattended work, which is never looser than the one for your own requests. A standing permission covers such work only if you said so.
- **Connected apps.** App permissions at `/tasks` puts rules for one task on top of those at `/connections`: ask, deny, or read for a limited time. What you denied at `/connections` stays denied.
- **Changes in connected apps** are never allowed as a kind. You can let a repeating task make one exact request again, for a number of runs and days.

See the [actions](../plugins/actions/README.md#rules-and-unattended-work) and [connections](../plugins/connections/README.md#permissions-of-one-scheduled-task) guides.

## Notifications

Both kinds are off until you switch them on under Notifications in the settings window.

| Where | What it needs |
| --- | --- |
| In the browser or desktop app | A chat that is open in the background. In the desktop app, allow notifications in its menu first |
| On the phone, through [ntfy](https://ntfy.sh) | A topic in `config.yaml`. Alerts for messages and for approvals have a switch each |

```yaml
plugins:
  notify:
    url: https://ntfy.example.com/your-private-topic
```

Phone alerts use fixed wording without chat or action contents. Approval alerts cover local actions and connected apps. With `approvals` enabled they also cover workspace commands and browser steps. The queue survives a restart. Zorro retries when it cannot reach the server. A sent status means ntfy accepted the alert. The phone may still miss it. See [Notifications](../plugins/notify/README.md).

## Voice, images and video

All of this is optional and off at first. Zorro installs none of the programs, services or models it needs. Add only the parts you want, under `plugins`.

**Speech.** Dictation, live mode and calls work with the browser's own speech, which may send audio to its maker. With `speech` they can use an engine of your own, and Zorro can record a text you give it as audio in the library. There are two engines:

```yaml
  speech:                            # a Friday voice service that you run
    url: http://127.0.0.1:7740
    tokenEnv: ZORRO_SPEECH_TOKEN     # a variable in secrets.env
```

```yaml
  speech:                            # or the Mac that Zorro runs on, with Apple silicon
    engine: mac
    enabled: true
    python: /absolute/path/to/python # one that has mlx-whisper
    model: /absolute/path/to/whisper-large-v3-turbo
```

The Mac engine speaks with the system's `say` command and listens with a local copy of Whisper. See the [speech README](../plugins/speech/README.md#speech-on-this-mac). A recording holds one text of at most 8,000 characters.

**Attachments.** To have Zorro read audio and video files that you attach, set up `chat.media` with a transcription endpoint and ffmpeg. That is separate from `speech`. See the [chat README](../plugins/chat/README.md#settings).

**Images.** `render` makes and edits images with a Friday image service on the same machine. It needs an instance of its own and access to Zorro Home, so read the [render README](../plugins/render/README.md) first. Without it, Zorro can still draw simple pictures from SVG.

```yaml
  render:
    enabled: true
    tokenEnv: FRIDAY_INTERNAL_TOKEN  # a variable in secrets.env
```

**Clips.** At `/clips` you put 1 to 24 images from the library into an MP4 of up to 5 minutes, with a slow zoom if you like and a sound file as narration. ffmpeg does this on the computer that runs Zorro. It shows your own pictures and does not generate video. See the [clips README](../plugins/clips/README.md).

```yaml
  clips:
    enabled: true
    ffmpeg: /usr/bin/ffmpeg          # absolute path, a build with libx264 and aac
```

## Access and safety

- **On one machine** there is no sign-in. Any program on that machine can use the API. Never put port 7800 or a local-mode 7802 behind a tunnel or public proxy. The one exception is the single address for [Composio triggers](triggers.md#the-proxy).
- **From other devices**, use the app in remote mode behind an HTTPS proxy. It asks for an access key. See [deploy/README.md](README.md#access-from-other-devices). `npm start` has no remote mode.
- `/devices` lists the open sign-ins and can end them. After 10 wrong keys in a minute, sign-in is closed to everyone until that minute is over. See [app/README.md](../app/README.md).
- **Public pages** are off until you set them up. They use a port and an address of their own, which answers nothing but approved pages. Whoever has a link can pass it on, until you replace or end it. See [deploy/pages.md](pages.md#limits).
- Approvals are enforced in code, not by the model. If an outcome is "uncertain", check the app concerned before you ask again.
- Workspace commands are off by default. **With `isolation: none`, an approved command is not sandboxed** and can read everything your user can, including `secrets.env`. Use Linux bubblewrap or the separate offline [Docker computer](docker.md#optional-dedicated-computer) when isolation is required. See the [workspace README](../plugins/workspace/README.md#commands-off-by-default).

## Limitations

See [feature coverage](https://github.com/zorrobyte/zorro/blob/main/docs/coverage.md) for the full test matrix.

- One owner. There are no accounts, roles or shared chats. A public page is a fixed copy that others can only read.
- The shared interface offers English, Spanish and French. Some pages and controls still use English. The model controls the language of its replies.
- Images and recordings need the setup in [Voice, images and video](#voice-images-and-video). Clips are made only from images in the library. Zorro cannot generate video or edit an existing one: **New video** in the gallery only writes a request for the chat.
- No wallet, payments or saved passwords. You enter those yourself in Zorro's browser.
- Zorro has no general desktop screen control. It can use its own browser, configured app actions and individually approved commands on a workspace or managed machine.
- `/health` says only that the API answers. `/status` and the doctor also look at memory and, when asked, the model server. Neither contacts Composio.
- Telegram handles text and captions only. It delivers answers to your Telegram messages, not reminders or messages that Zorro starts. Approvals are given in the web app.
- An ntfy alert whose request broke off is not sent again by itself, because it may have arrived.
- Calendar, Reminders and Mail actions without Composio need macOS. Desktop Linux can only open web pages. A headless Linux host can use the [Mac relay](../plugins/actions/README.md#https-relay).
- The setup guide for Zorro's own browser covers Linux only.
- Web tools reach public sites over IPv4 only.
- Voice and calls take turns, so you cannot talk over Zorro. They need HTTPS or the machine itself, and do not work in every browser.
- Electron needs the `speech` plugin for dictation and calls. The mobile wrapper has no built-in notifications. Chat and memory exports use private download links. Android uses its download manager and iOS opens a browser that may ask you to sign in again.
- Watches and channels poll, so something that changes and changes back between checks can be missed.
- Memory depends on the model to pick out facts, so it can miss or misread some. The optional embeddings are made for English.
- Forgetting a fact or deleting a file does not remove it from old chat records or backups.
