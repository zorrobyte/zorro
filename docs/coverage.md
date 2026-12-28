# Coverage

What Zorro does as a personal agent on the desktop, in the browser and on the phone, and what it does not. It describes the code in this repository.

**How to read the evidence.** "Tests" names the files in `tests/` that exercise a feature. They use temporary folders, scripted models and stand-ins for the embeddings, Composio, ntfy, ffmpeg, the speech and image services, and Zorro's own browser. A test file listed here does not say that it passed: run `npm test` for that. "Live check" is what only a real setup can show. **No live results are recorded here.**

## Clients and backend

| Part | State | Tests |
| --- | --- | --- |
| Web interface, hosted once by the app | Available in the browser. The manifest allows adding it to a home screen. There is no service worker, so no offline use | `app`, `gateway`, `shell`, `portal`, `experience`, `shared-ui` |
| Desktop app (Electron) | Optional window around the hosted interface, with menus, tray and downloads. Runs from source. On a Mac, a script makes an app from it, signed ad hoc and not notarized | Its own, run in `desktop/`. They open no window and make no real app |
| Mobile app (Expo, iOS and Android) | Optional frame around the hosted interface. Needs remote mode with HTTPS. Built from source, no store version | Its own, run in `mobile/`. They cover the address and link rules, not the native parts |
| Backend | A separate process with the database, memory, jobs and plugins. It runs without any client, and without `app/` | `runtime`, `boundary`, `lifecycle`, `server-limits`, `crash-recovery` |
| Remote sign-in | One access key. `/devices` lists the open sign-ins and ends them | `gateway`, `sessions` |
| Public pages | Optional second port of the app that answers one address with approved static pages. Off by default, and not part of `npm start`. You run the HTTPS proxy | `public-pages` |

`npm test` in the main folder does not run the wrappers' tests. The main README has the steps to [install](../README.md#install-the-desktop-and-mobile-apps) and [test](../README.md#desktop-and-mobile-apps) each one.

The wrappers show the same hosted interface, so the features and limits below apply to them too. These are the differences. The [desktop](../desktop/README.md) and [mobile](../mobile/README.md) READMEs have the details.

| | Desktop app | Mobile app |
| --- | --- | --- |
| Address | HTTPS, or HTTP on the same machine | HTTPS only |
| Microphone | Off until you allow it in the app's menu | Asks the phone's permission. iOS stops it in the background |
| Dictation, live mode and calls | Need the `speech` plugin set up, because Electron has no speech recognition | The `speech` plugin, or the phone's recognition where the web view has it. Needs a live check |
| Notifications | Off until you allow them in the app's menu, then in the settings | None. ntfy alerts still work |
| Downloads | You choose where to save each file | Android saves them. iOS opens them in the browser, which may ask you to sign in |
| Chat and memory exports | Private downloads | Android uses its download manager. iOS opens the browser, which may ask for another sign-in. Physical device checks remain |
| Links to other sites | Open in your browser after a question | Open in their own app |

## Features

| Area | What works | Limits | Tests |
| --- | --- | --- | --- |
| Chats | Permanent Main chat and parallel side chats. Pin, name, archive, branch, delete, hide, stream, stop, react and reply. Per-chat text and reply drafts survive reloads | Each tab keeps its own drafts. A deleted or hidden target loses its quote | `chat`, `threads`, `threads-ui`, `send-recovery`, `main-side-journey`, `reconnect` |
| Search | Messages of all chats or one, newest first, with quotes for a phrase. One dialog for chats, goals, files and Spaces | By words, not by meaning. Attachments are not searched with messages | `search-terms`, `chat-matching`, `finder` |
| Looking up other chats | Zorro lists, searches and reads your other chats and links to messages. A memory search can add up to 5 messages from them | Only in work that your own message in the app started: not in scheduled tasks, Telegram or specialists. Leaves out deleted and hidden messages. The model can forget to look | `transcripts`, `transcript-length`, `past-chats`, `chat-refs` |
| Approvals | One list at `/approvals`, with cards below the chat, for local actions, connected apps, workspace commands, machine commands and browser steps. Rules are enforced in code | Changing a pending Inbox draft creates a new request. Check activity for the outcome | `approvals`, `actions`, `permissions`, `connections`, `desk` |
| Task permissions | Separate rules for unattended work. For connected apps also rules for one scheduled task, and one exact request that a repeating task may make again | Rules for one task do not cover local actions. A task that Zorro sets during a run does not take over the rules of that run | `permissions`, `connection-scopes`, `connector-policy` |
| Scheduled tasks | Reminders and repeating tasks, made in the chat or at `/tasks`, with retries, pause, run now, history and outcomes | A run that may have changed something is not repeated but ends as uncertain | `schedule`, `schedule-ops`, `task-create`, `tasks`, `delivery` |
| Connected apps | Gmail, Google Workspace, Telegram and others through Composio. Reading runs at once unless you deny it, and changes always ask | Composio holds the sign-ins and sees the calls. Telegram replies to your own chat are the one exception to asking | `connections`, `channels`, `calendar-conflicts`, `triggers` |
| Telegram | Each linked bot and owner gets a separate side chat. Read or search in the app and reply from Telegram | Only the configured Telegram account receives replies. The channel cannot use cross-chat tools | `telegram-side`, `channel-thread`, `channel-thread-ui` |
| Goals | Subgoals, notes, mute, links and deletion with owned tasks. Enable a scheduled step, run it now, pause it or inspect its outcomes | Recurring execution needs explicit setup. Study can produce briefings independently. Completing a run leaves goal status unchanged unless explicitly updated | `goals`, `goal-jobs`, `goal-lifecycle`, `outcomes`, `intelligence` |
| Skills | Nightly reviews suggest reusable procedures at `/skills`; owner approval, revision history, lock/pin, archive/restore, rollback, source revocation, Markdown export and lazy lookup | No auto-promotion from verified tool outcomes yet; no code execution or grants; main chat retrieval only | `skills`, `skills-ui`, `intelligence`, `current-intelligence` |
| Feed and ideas | Nightly reviews write a feed and ideas, with a brief, hearts and dismissals. An idea can be started in the chat | An answer does not prove that an idea was carried out | `intelligence`, `stream`, `stream-lifecycle`, `ideas-run` |
| Activity | Runs, tool calls, browser steps, specialists and approvals, in the panel, the desk, `/tasks` and `/activity` | Old records are trimmed | `activity`, `panel`, `tasks`, `desk` |
| Usage | Tokens and cost by period, model and chat | Background reviews are not counted. Cost needs prices in `config.yaml` | `usage`, `usage-projection` |
| Status and doctor | `/status` for the running parts and `npm run doctor` for installed configuration, including speech, clips and public pages | Neither contacts Composio. The doctor asks the model server only on request. Check live services separately | `status`, `doctor` |
| Memory and chat checks | `scripts/check-memory.ts` and `scripts/check-chats.ts` try both on made-up words, in a temporary home | From the terminal only. A pass holds for one model and one run. The memory check always asks the model. The chat check asks it only with `--check-model`, and only on this machine or a private network | `check-memory`, `check-chats` |
| Help | A guide at `/help`, and a report of a problem that you preview, then copy or save | Nothing is sent, and there is no support desk. Diagnostics are filtered by patterns, your own text and attachment not at all | `help`, `help-ui` |
| Proactive messages | Reviews, quiet hours, daily limits, ratings, mutes, commitments, watches | Sources are polled, so short-lived changes can be missed | `proactive`, `proactive-recovery`, `feedback`, `watches`, `watch-reliability` |
| Phone alerts | Message and approval alerts through ntfy with a persistent queue. Pending machine commands, workspace commands and browser steps are included with `approvals` enabled | Fixed text. Acceptance by ntfy does not verify device delivery | `notify`, `side-notify` |
| Specialists | Research, analysis, writing and review, each with only its assignment | Only from the main chat, and only research can use the web | `specialists`, `specialist-recovery` |
| Spaces | Interactive pages with saved state, linked side chats, 30 versions and a trash. Snapshots, and optional public pages | See [Spaces, snapshots and public pages](#spaces-snapshots-and-public-pages) | `spaces`, `space-sharing`, `public-pages`, `space-chat`, `space-chat-page` |
| Gallery | Browse, search, preview, download and trash files from the library, workspace and Spaces. Plays video and audio. Make and edit images when `render` is set up | Large workspaces are listed in part. New video and New podcast write a request into the chat, unsent | `gallery`, `gallery-render`, `clip-gallery` |
| Images | Making and editing with your own image service on the same machine | Off by default. A job whose fate is unknown is never sent twice, so it can end as uncertain | `render`, `gallery-render` |
| Clips | MP4 videos at `/clips` from images in the library, still or with a slow zoom, with an optional sound file as narration. Made by ffmpeg on the same computer | Off by default. You choose the images; Zorro has no tool for it. No video is generated, and existing videos cannot be edited | `clips`, `clip-store`, `clip-gallery`, and `clip-live` with a real ffmpeg |
| Files | PDF, Word, Excel, PowerPoint and PNG from text or SVG, with previews, versions and trash | Office previews show content, not exact layout | `files`, `library`, `library-service`, `workspace`, `readers` |
| Workspace commands | Shell commands, each approved by itself. Linux bubblewrap or optional offline computer container | Off by default. `isolation: none` has no sandbox. The offline computer has a separate workspace, not browser or direct file transfer | `workspace`, `workspace-sandbox`, `computer-transport`, `docker-deploy` |
| Managed machines | Separate machine queues and history, named and one-off commands, owner decisions in the shared inbox, schedule links and status | Off by default. Requires explicit backend configuration and an account for each SSH target. Commands run with the selected account's access. A timeout may leave remote work running | `machines`, `machines-ui`, `activity-outcomes`, `approvals`, `panel` |
| Browser uploads | Take control and confirm one file, the address and the target field. The offer expires after five minutes | One visible file field on the main page, up to 2 MB. A site may receive it immediately | `computer-upload`, `computer-upload-page` |
| Inbox | Read up to 25 Gmail messages as plain text. Review and replace pending replies or forwards. Each replacement needs fresh approval | Requires Gmail through Composio and `mail.enabled`. Archiving and deletion are unavailable | `mail`, `mail-compose`, `mail-revise`, `mail-revise-connection`, `panel` |
| Voice | Dictation, a live mode and calls, with the browser's speech, your own service or the Mac that Zorro runs on | See [Voice](#voice) | `call`, `voice`, `speech`, `local-speech`, `speech-roundtrip`, `settingsui` |
| Recordings | With `speech` set up, Zorro reads a text you ask for into the library, listed under Podcasts. Programs on the same machine can do the same through a route | One voice and one text of up to 8,000 characters each. Longer texts are not split. Nothing is published | `narration-service`, `podcasts`, `speech` |
| Settings | One searchable window for preferences, permissions, connectors, channels, voice, data and server status | Many plugin options, keys and providers still need `config.yaml` and a restart | `settingsui`, `preferences`, `identity`, `profile-panel`, `appearance` |
| Avatar | Private square thumbnail in the rail, chat header, agent panel and call. Preview, save or reset across devices | Requires `preferences`. Call animation is a pulse that respects reduced motion | `avatar`, `preferences`, `call` |
| Language | English, Spanish and French on the shared navigation, chat and parts of Settings | Some pages remain in English. The selection is local to this browser | `language`, `localized-page`, `nav-language`, `rail-language`, `settings-language` |
| Memory | Learns from your chats into Markdown files, recalls before a reply, and lets you add, correct, forget, edit, pause and label facts by person or group | See [Memory](#memory) | `native-memory`, `capture`, `knowledge`, `knowledge-flow`, `knowledge-ui`, and the files that start with `memory-` |
| Import from another assistant | Facts from a pasted answer, or from an export of chats with ChatGPT, Claude, Gemini or Meta AI, as ZIP, JSON or text. You edit and choose, and they are saved word for word only after you confirm | Only facts are kept, not the chats. Needs memory. For an export, your messages go to your chat model when you press the button. Secrets are found by patterns, which can miss some | `importer`, `import-files`, `import-summary`, and `settingsui` for the link in the settings |
| Backup | Offline backup, verify and restore, and a portable backup from a Mac to Linux | Not available from the interface. Not encrypted. A portable backup is not complete | `recovery`, `portable` |
| Release | One checked archive for a Linux host, the same bytes from the same source | Leaves out tests, `docs` and the wrappers. Does not run the tests | `release` |

### Memory

- The Markdown files are the only store of facts. The database holds how far learning has got, as ids, times and hashes, and no copy of the facts.
- The model picks out the facts, so it can miss or misread some. What you add, correct or import yourself is kept word for word, without the model.
- Search goes by words. With optional embeddings on the same machine it also goes by meaning. They need Python and a model that you install, and are made for English.
- Forgetting at `/knowledge` first shows what would go. Entries in Feed, Ideas and Reflections that came from the same messages stay unless you choose to remove them too. The original chat messages, backups and anything already sent to other services stay as they are.
- Facts of an earlier version, which used a separate memory server, are not converted.

### Spaces, snapshots and public pages

- Only the owner can publish, update or end a snapshot or public page. Zorro has no tool for it.
- A snapshot freezes the files **and the data saved in the Space**. It is read-only, and later changes stay out until it is updated. Its link still needs the sign-in to Zorro.
- A public page is a static copy that anyone with the link can open. It holds text, styles and pictures, never scripts, forms or saved data. You approve exactly what is shown, again for every update.
- Public pages need `publicOrigin`, an HTTPS address and a port of their own. See [pages.md](../deploy/pages.md). A link works until you end or replace it, and copies that people made remain. There is no limit on requests for each visitor.
- A Space runs in a sandbox without network. This relies on the browser's enforcement. See the [Spaces README](../plugins/spaces/README.md#isolation).

### Voice

- By default, recognition and speech come from the browser. Recognition may send audio to the browser's maker. Zorro receives text.
- With the `speech` plugin they can come from a Friday service that you run yourself, or from the Mac that Zorro runs on, with its `say` command and a local copy of Whisper. The Mac needs Apple silicon, and a Python package and model that you install. If the engine fails, Zorro does not switch to the browser's speech by itself. See [voice.md](voice.md).
- It takes turns. You cannot talk over Zorro while it speaks. You can skip the reply.
- Calls use the main chat and pause while the tab is hidden. There are no phone calls to other people, no meeting notes and no wake word.
- The microphone needs HTTPS or the machine itself.

## Not supported

| Not there | What happens instead |
| --- | --- |
| Generating videos, or editing existing ones | Clips from your own images. The gallery also writes a request into the chat, unsent, but no tool can carry it out |
| Making images without your own image service | A request in the chat, and drawing a PNG from SVG |
| Wallet, cards, payments, purchase history | You take over Zorro's browser and pay yourself |
| Saved passwords or filling them in | You sign in yourself in Zorro's browser. It keeps the session |
| Seeing or controlling your screen, mouse or keyboard | Only listed action kinds, and Zorro's own browser |
| Access to other folders on the computer | The shared workspace. Approved shell commands, off by default, are the exception unless they run in the sandbox |
| Native share sheet, contacts, health and location | The wrappers use the same web interface. The desktop app adds optional global shortcuts for the window and Quick Chat |
| Calendar, Reminders and Mail apps on Linux | A Mac relay, or connected apps through Composio |
| Autonomous browser uploads | Manual confirmation in the browser control panel |
| Accounts, roles, shared chats, working together on a Space | One owner with one access key. Others can only read public pages |
| Bringing chats over from other assistants | Only facts from them, at `/import-memory`. Zorro's own chats can be downloaded as JSON |
| Proof that a phone alert arrived | Retries until the ntfy server takes it. An alert whose request broke off is marked as unknown and not repeated |
| Complete interface translations | The shared interface supports English, Spanish and French with English fallback |

## Built-in limits

Defaults marked with * can be changed in `config.yaml`. The proactive ones can also be changed in the desk.

| What | Limit |
| --- | --- |
| Messages Zorro starts itself | 6 a day*, 45 minutes apart*, quiet from 21:00 to 08:00*. Each source gets up to 3 a day* |
| Proactive model reviews | Up to 18 a day*, including 6 scheduled opportunities* |
| Scheduled tasks | 200, at most one run a minute each, 8 attempts a run*, and a stop after 3 failed runs in a row* |
| Watches | 30 active |
| Specialists | 3 at once*, 20 an hour*, 10 minutes* and 12 web calls* each |
| Zorro's browser | 80 steps a task*, 30 minutes for a request* |
| Attachments | 10 a message, 200 MiB each*, 10 GiB in all* |
| Library and workspace files | 50 MiB and 100 MiB each |
| Spaces | 200, each up to 1 MiB of source and 256 KiB of state |
| Public pages | 1 MiB a page, 16 requests at a time |
| Clips | 1 to 24 images, 0.2 to 30 seconds each, 300 seconds and 50 MB in all. 5 open, made one at a time |
| Device action requests | 50 waiting, 24 hours each, or 1 to 168 hours under Permissions |
| Connected app requests | 60 minutes* |
| Inbox | 25 messages, 10,000 characters of each |
| Phone alerts | 8 attempts, within a day |
| Memory | 1,000 characters for a fact you write. About 3,000 characters of each summary go along with a request |
| Memory import, pasted | 200,000 characters a paste, 300 facts a round, 1,000 characters a fact |
| Memory import, from a file | 100 MB, and 150 MB unpacked from at most 20,000 files in a ZIP. The newest chats, in 10 parts of 200 messages or 24,000 characters. Messages over 8,000 characters are left out. The example proxy allows only 8 MiB here |
| Looking up other chats | 50 messages a page, 8,000 characters of a message at a time |
| The `speech` plugin | 2 minutes a recording, 8,000 characters a text. On a Mac, 2 at once |
| Remote sign-in | 7 days, 20 at once, ended by a restart of the app. 10 wrong keys in a minute close it to everyone until that minute is over |

The token meter at `/tasks` only warns. Nothing stops ordinary chat when a token or cost limit is reached.

## What the tests do not show

Browser tests exercise real pages on macOS and Linux. They look for installed Google Chrome or the absolute executable path in `ZORRO_TEST_CHROME`. Without a browser they skip unless the path is explicitly set. The sandbox test needs a working Linux `bubblewrap`. Real [ffmpeg](../plugins/clips/README.md#trying-it-with-a-real-ffmpeg) and [Mac speech](../plugins/speech/README.md#is-it-ready) tests are opt-in. The following still need live checks.

- answers, tool use and speed with your own model server
- how well your model picks out facts for memory, keeps the two summaries and looks things up in other chats. The two check scripts try a small part of this
- local embeddings with a real Python and the real model
- a memory import, from a real answer or export of another assistant to the facts at `/knowledge`. Those services can change their formats
- the desktop app's window, tray, dialogs, keys and microphone on each system, and making and opening the Mac app
- the mobile app on a real iPhone and Android phone
- Composio sign-in, real Gmail, Calendar and Telegram traffic, sending an email, and a real trigger delivery
- macOS actions and their permission prompts, and the Mac relay
- Zorro's browser with a real Chromium and real sites
- microphone, speech recognition and voices in each browser and wrapper
- the speech and image services with real engines
- ntfy delivery to a phone
- the HTTPS proxy, uploads and streaming from another device
- public pages through a real proxy, as in [Check it](../deploy/pages.md#check-it)
- the service files, a release on a real Linux host, and a restore on another host

Follow [the deployment checks](../deploy/README.md#check-that-it-works) and the [Chrome smoke test](../README.md#smoke-test-with-a-real-chrome). Do not count a feature as verified live because a test exists.
