# Coverage

What Zorro does as a personal agent on the desktop, in the browser and on the phone, and what it does not. It describes the code in this repository.

**How to read the evidence.** "Tests" names the files in `tests/` that exercise a feature. They use temporary folders, scripted models and stand-ins for Hindsight, Composio, ntfy, speech and Zorro's own browser. A test file listed here does not say that it passed: run `npm test` for that. "Live check" is what only a real setup can show. **No live results are recorded here.**

## Clients and backend

| Part | State | Tests |
| --- | --- | --- |
| Web interface, hosted once by the app | Available in the browser. The manifest allows adding it to a home screen. There is no service worker, so no offline use | `app`, `gateway`, `shell`, `portal`, `experience` |
| Desktop app (Electron) | Optional window around the hosted interface, with menus, tray and downloads. Runs from source, no installer | Its own, run in `desktop/`. They open no window |
| Mobile app (Expo, iOS and Android) | Optional frame around the hosted interface. Needs remote mode with HTTPS. Built from source, no store version | Its own, run in `mobile/`. They cover the address and link rules, not the native parts |
| Backend | A separate process with the database, jobs and plugins. It runs without any client | `runtime`, `app`, `portal` |

`npm test` in the main folder does not run the wrappers' tests. The main README has the steps to [install](../README.md#install-the-desktop-and-mobile-apps) and [test](../README.md#desktop-and-mobile-apps) each one.

The wrappers show the same hosted interface, so the features and limits below apply to them too. These are the differences. The [desktop](../desktop/README.md) and [mobile](../mobile/README.md) READMEs have the details.

| | Desktop app | Mobile app |
| --- | --- | --- |
| Address | HTTPS, or HTTP on the same machine | HTTPS only |
| Microphone | Refused, so no dictation, live voice or calls | Asks the phone's permission. iOS stops it in the background |
| Notifications | Off until you allow them in the app's menu, then in the settings | None. ntfy alerts still work |
| Downloads | You choose where to save each file | Android saves them. iOS opens them in the browser, which may ask you to sign in |
| Chat export | Needs a live check | Does not work. Use a browser |
| Links to other sites | Open in your browser after a question | Open in their own app |

## Features

| Area | What works | Limits | Tests |
| --- | --- | --- | --- |
| Chats | Streaming, Stop, side chats that run in parallel, search, replies, reactions, attachments, drafts, delete, hide, fresh context | One owner. Speech and files depend on the browser and model | `chat`, `threads`, `media`, `readers`, `finder` |
| Approval cards | The desk shows the exact arguments, reason and source, with once, this task, always or deny. Rules are enforced in code | The chat shows only a count with a link. Connected apps, workspace commands and browser steps are approved on their own pages. The arguments cannot be edited before approval | `actions`, `permissions`, `connections`, `desk` |
| Goals | Subgoals one level deep, summaries, notes, links to tasks, documents and Spaces | A goal starts no work by itself. Background study writes briefings | `outcomes`, `tools`, `intelligence` |
| Activity | Runs, tool calls, browser steps, specialists and approvals, in the panel, the desk and `/tasks` | Old records are trimmed. Some usage is not counted | `panel`, `tasks`, `desk` |
| Proactive messages | Reviews, quiet hours, daily limits, ratings, mutes, commitments, watches | Sources are polled, so short-lived changes can be missed | `proactive`, `feedback`, `watches`, `stream` |
| Spaces | Interactive pages with saved state, 30 versions and a trash | See [Spaces and snapshots](#spaces-and-snapshots) | `spaces` |
| Gallery | Browse, search, preview, download and trash files from the library, workspace and Spaces | Creates nothing itself. Large workspaces are listed in part | `gallery` |
| Files | PDF, Word, Excel, PowerPoint and PNG from text or SVG, with previews, versions and trash | Office previews show content, not exact layout | `files`, `library`, `workspace`, `readers` |
| Network | Pair with another owner and share single text items | See [Network](#network) | `network` |
| Inbox | Up to 25 Gmail messages as plain text | Opt-in, read-only, needs Composio | `mail`, `panel` |
| Voice | Dictation, a live mode and calls with mute, speaker switch and microphone choice | See [Voice](#voice) | `call` for calls, `settingsui` for the settings. Dictation and live mode have no tests of their own |
| Settings | One searchable window for preferences, permissions, connectors, channels, voice and data | Many plugin options, keys and providers still need `config.yaml` and a restart | `settingsui`, `preferences` |
| Memory | Add, correct, search and forget facts | Needs Hindsight. Old chats and backups keep forgotten text | `knowledge`, `threads` |
| Import from another assistant | A message to send there, then a preview of the pasted answer where you edit and choose facts. Compared with what Zorro knows, and saved only after you confirm | Facts only, as pasted text. Needs Hindsight. Secrets are found by patterns, which can miss some | `settingsui` for the link in the settings. The importer has no tests of its own |
| Backup | Offline backup, verify and restore | Not available from the interface. Not encrypted | `recovery` |

### Spaces and snapshots

- Only the owner can publish, update or revoke a snapshot. Zorro has no tool for it.
- A snapshot freezes the files **and the data saved in the Space**. It is read-only, and later changes stay out until it is updated.
- The link still needs the sign-in to Zorro. There is no public link and no access for other people.
- A Space runs in a sandbox without network. This relies on the browser's enforcement. See the [Spaces README](../plugins/spaces/README.md#isolation).

### Network

- It is offline by design. You copy a signed package out and the other person pastes it in. Zorro sends nothing and cannot tell whether a package arrived.
- Both people compare three codes before anything can be shared. Each item needs its own approval for one contact and period.
- Revoking works on the other side only after they import the notice. Terms cannot be enforced on someone else's computer.
- There is no live agent-to-agent connection, directory or presence. The model has no access to this page.

### Voice

- Recognition and speech come from the browser. Recognition may send audio to the browser's maker. Zorro receives text.
- It takes turns. You cannot talk over Zorro while it speaks. You can skip the reply.
- Calls use the main chat and pause while the tab is hidden. There are no phone calls to other people, no meeting notes and no wake word.
- The microphone needs HTTPS or the machine itself.

## Not supported

| Not there | What happens instead |
| --- | --- |
| Generating or editing images, video or podcasts with a model | The gallery writes a request into the chat, unsent. No tool can carry out media generation. Drawing a PNG from SVG does work |
| Wallet, cards, payments, purchase history | You take over Zorro's browser and pay yourself |
| Saved passwords or filling them in | You sign in yourself in Zorro's browser. It keeps the session |
| Seeing or controlling your screen, mouse or keyboard | Only listed action kinds, and Zorro's own browser |
| Access to other folders on the computer | The shared workspace. Approved shell commands, off by default, are the exception and are **not sandboxed** |
| Native integration: share sheet, contacts, health, location, global shortcuts | None, except one optional key in the desktop app that shows or hides its window |
| Calendar, Reminders and Mail apps on Linux | A Mac relay, or connected apps through Composio |
| Uploading files to sites in Zorro's browser | None, also while you are in control |
| Accounts, roles, shared chats, public links | One owner with one access key |
| Importing chats or files from other assistants | Only facts, pasted as text at `/import-memory`. Zorro's own chats can be downloaded as JSON |
| Reliable push | ntfy alerts with a fixed text, sent once and not retried |
| Interface languages other than English | Zorro itself can answer in other languages, if the model can |

## Built-in limits

Defaults marked with * can be changed in `config.yaml`. The proactive ones can also be changed in the desk.

| What | Limit |
| --- | --- |
| Messages Zorro starts itself | 2 a day*, 90 minutes apart*, quiet from 21:00 to 08:00* |
| Proactive model reviews | 6 a day* |
| Specialists | 3 at once*, 20 an hour*, 10 minutes* and 12 web calls* each |
| Zorro's browser | 80 steps a task*, 30 minutes for a request* |
| Attachments | 10 a message, 200 MiB each*, 10 GiB in all* |
| Library and workspace files | 50 MiB and 100 MiB each |
| Spaces | 200, each up to 1 MiB of source and 256 KiB of state |
| Network | Invitations up to 7 days, items up to 10,000 characters and 90 days |
| Device action requests | 50 waiting, 24 hours each, or 1 to 168 hours under Permissions |
| Connected app requests | 60 minutes* |
| Inbox | 25 messages, 10,000 characters of each |
| Memory import | 200,000 characters a paste, 300 facts a round, 1,000 characters a fact |
| Remote sign-in | 7 days, ended by a restart of the app |

The token meter at `/tasks` only warns. Nothing stops ordinary chat when a token or cost limit is reached.

## What the tests do not show

On a Mac with Google Chrome, `experience`, `finder` and `gallery` also open Zorro's real pages in headless Chrome. Elsewhere those tests are skipped. The following always needs a live check:

- answers, tool use and speed with your own model server
- Hindsight starting, recalling and learning
- a memory import, from a real answer of another assistant to the facts in Hindsight
- the desktop app's window, tray, dialogs and keys on each system
- the mobile app on a real iPhone and Android phone
- Composio sign-in, and real Gmail, Calendar and Telegram traffic
- macOS actions and their permission prompts, and the Mac relay
- Zorro's browser with a real Chromium and real sites
- microphone, speech recognition and voices in each browser and wrapper
- ntfy delivery to a phone
- the HTTPS proxy, uploads and streaming from another device
- the service files, and a restore on another host

Follow [the deployment checks](../deploy/README.md#check-that-it-works) and the [Chrome smoke test](../README.md#smoke-test-with-a-real-chrome). Do not count a feature as verified live because a test exists.
