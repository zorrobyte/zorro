# Chat attachments

Attach files to a message with the paperclip, by pasting, or by dropping them on the page. On a phone the paperclip offers the camera, the photo library and files. A message takes up to 10 files.

| File | What Zorro gets |
| --- | --- |
| PNG, JPEG, GIF, WebP, BMP | The picture, scaled to at most 1600 pixels. The page converts HEIC photos to JPEG in browsers that can open them. |
| Text, code, CSV, HTML | The first 60,000 characters |
| PDF, Word, Excel, PowerPoint, OpenDocument | The text, up to 60,000 characters. Scans have none. Dates in Excel files can appear as serial numbers. |
| Audio | A transcript, if transcription is set up |
| Video | Key frames and a transcript, if they are set up |
| Anything else | The name, type and size |

One message carries at most 120,000 characters and 20 pictures from its attachments. The attachment shows a note when something could not be read.

## Settings

All settings are optional. Audio and video need the last two. Restart the backend after a change.

```yaml
plugins:
  chat:
    media:
      maxFileMiB: 200
      maxStorageGiB: 10
      ffmpeg: /usr/bin/ffmpeg   # key frames, and the sound track for transcription
      frames: 4                 # key frames per video, 0 to 8
      transcribe:               # any OpenAI-compatible transcription endpoint
        url: http://127.0.0.1:8000/v1/audio/transcriptions
        model: whisper-1
        # tokenEnv: ZORRO_TRANSCRIBE_KEY   # name of a variable in secrets.env; needs HTTPS or this machine
```

Recordings are sent to the transcription endpoint as soon as they are uploaded. It has five minutes to answer. Without ffmpeg it receives the original file and must support that format.

Behind a reverse proxy, raise its limit for `/media/upload` along with `maxFileMiB`. See `deploy/Caddyfile.example`.

## Storage

Files are kept unchanged in `media/` in Zorro's home, each in a folder with a random name. Back that folder up with the database. Files that were uploaded but never sent are removed after a week. Sent files stay. When the storage is full, uploads are refused; raise `maxStorageGiB`, or stop Zorro and delete folders in `media/`.

The type of a file is read from its content. HTML and SVG open as plain text, so an attachment cannot run scripts in the app.

## For developers

- `mediaRoutes(zorro)` returns the routes, including `/media.js`. Load `/media.js` with a plain script tag right before the script that opens `/events`, so it sees the first history.
- `mediaInput(zorro, ids)` returns the content parts for the model and marks the files as sent. It waits for files that are still being read. It throws, with a message for the owner, if a file is missing.
- `window.zorroAttachments` holds the ids for the next message. Dispatch `zorro-sent` on `window` once the message is accepted. `detail.attachments` can list its ids.
- Messages in `zorro-event` list their files in `attachments`, as ids or as objects with an `id`.

### Sending, stopping and reconnecting

| Route | Answer |
| --- | --- |
| `POST /send` with `{text, id?, thread?, replyTo?, attachments?}` | `{ok, status: "accepted", thread, submission}` |
| `GET /send/status?id=…&thread=…` | `{ok, state, finished, message?, answer?}` |
| `POST /stop` with `{thread?}` | `{ok}` once the work in that thread has stopped |
| `GET /events?thread=…` | `history` first, then `live`, `message`, `marks` and `threads` events |

- **Accepted is not finished.** `/send` answers once the message is stored. The work goes on when the client leaves. `live.busy` says whether a thread is working. `/send/status` says how far one message is: `queued`, `working`, `done`, `stopped` or `failed`. `message` and `answer` are message ids.
- **Repeating a request.** `id` is chosen by the client, for example a UUID, and counts within one thread. The same `id` with the same message gets the same answer, also after a restart, and changes nothing. That holds even if the quoted message or an attachment is gone by then. The same `id` with another text, `replyTo` or list of attachments gets 409. Without an `id`, every request is a new message.
- **After a stop** a repeated request is still the old one and starts nothing. To ask again, send a new `id`. A message stopped while it was `queued` may never appear in the chat.
- **404 from `/send/status`** means that no message was accepted with that `id`. Sending again with it is safe.
- **What is stored.** Pi Durable records which submission an `id` stands for. The chat adds a digest of the text, `replyTo` and attachments, without the words, for the newest 500 ids of a thread. An older `id` is compared with the message in the chat. If that message is not in the chat yet, or was stopped before it got there, the answer is 409, since a repeat cannot be told from another message.
- **After a disconnect** open `/events` again. It has no event ids to resume from: `history` brings the newest 100 messages and all marks. Skip messages whose id you already have.
- A `/stop` body that is not JSON gets 400. An empty one stops the main chat.

### Continuing from a message in a side chat

`POST /threads` with `{}` or `{title}` makes a blank side chat. With a `source` it makes one that continues from a message. The request ids and shapes are in `branch.ts`.

```json
{"source": {"thread": "main", "message": "41"}, "requestId": "a UUID for this click", "title": "optional"}
```

- **The answer** is `{ok, id}`, as for a blank chat. `thread` is `main` or the id of a side chat, `message` an id from `/history`. Nothing is sent, and the model is not asked.
- **What is stored** is the two ids, next to the name of the chat. The new chat has its own empty context: no messages, permissions or approvals come along.
- **In the list.** `/threads` and the `threads` event give such a chat a `source` with `thread`, `message` and `title`, the name its chat has now, which is empty if it has none. The link is `/#thread/<thread>/message/<message>`. Once the message or its chat is deleted, or the message is hidden from Zorro, there is `sourceUnavailable: true` instead. Showing the message again brings the `source` back. An archived chat stays a source.
- **Its name** is "Side chat" until the first message gives it one, or the `title` that was sent. "New chat" uses only chats without a name again, so never this one.
- **Repeating a request.** The same `requestId` with the same source and title gets the same chat, also after a restart, or once the message is deleted. Once that chat is deleted it gets 410, and no other chat is made. With another source or title it gets 409. The newest 500 ids are kept; an older one makes a new chat. Without a `source`, `requestId` is ignored.
- **Refused:** 400 for a malformed source or a missing `requestId`; 404 for a chat or message that does not exist or was deleted, for notes and other records, for a message of another chat, and for conversations that are not the owner's chats; 409 for a message hidden from Zorro. For repeats see above.
- **For other plugins.** `zorro.services.branchPoint(conversationId)` gives the source of a side chat, checked on every call, or undefined. Its `title` is empty if the name was made from a message Zorro may no longer see. Do not call it inside a commit.

### Names of side chats

A side chat without a name takes one from its first message with text. The code is in `titles.ts`. It runs on this computer, asks no model, and gives the same name for the same words.

- **Short messages**, up to 48 characters, are the name as they are, and it does not change.
- **Longer ones** first give their beginning. After the first finished reply a name of at most seven words follows, once: the first thing asked for, without greeting, filler, addresses, long numbers, pasted text and code. If nothing fits, the beginning stays. Pages get the new name with the usual `threads` event.
- **Names you give** stay, also when given while Zorro answers, or when they repeat a message you delete. The main chat has none.
- **Secrets.** Sentences that look like they hold one are not used; without another sentence the chat stays unnamed until the next message. The check is that of the memory. A short message like "The password is plum", with a plain word as the secret, is not recognised and does show.
- **Attachments** never give a name. A chat that starts with only a file is named after the next message with text.
- **Deleted messages** take the name made from them along, everywhere. The next message with text gives a new one. Names left from before this existed are taken away at the next start.
- **Hidden messages** give no new name. You still see a name made from one, and Zorro does not.
- **Older chats** may not say who gave their name. It counts as made by Zorro if it is exactly what a deleted message of yours would have given; any other name stays.

### Looking up other chats

The main chat and the side chats belong to the same owner, so Zorro can read any of them from any other. It does so only when it calls one of these tools; nothing from another chat is added by itself. The code is in `transcripts.ts`.

| Tool | Gives |
| --- | --- |
| `chat_list` with `{archived?, after?, limit?}` | Chats, the latest first, with id, title, link and time |
| `chat_search` with `{query, chat?, before?, limit?}` | Shortened excerpts of messages holding every word, the newest first |
| `chat_read` with `{chat, around? \| before? \| after?, limit?}` | Messages in chat order, with speaker, time and link |

- **Same records.** The tools read the conversations and marks the app shows. There is no index or copy, so a deletion counts at once. Ids are those of `/threads` and `/history`, and links are `/#thread/<thread>/message/<message>`.
- **Paging.** An answer names the next page in `next`, `older` or `newer`. A page of `chat_read` ends early at about 30 kB. A single message is cut at 8,000 characters and then has `cut: true`.
- **What is left out:** messages that were deleted or hidden from Zorro, quotes of them, and a chat title taken from one; also notes, tool calls and results, thinking, and all other stored fields. Attachments are only counted. Archived chats are left out unless `archived` is set or their id is given.
- **Who may use them.** Every message the current run answers must have been sent through `POST /send`, which stores `via: "app"` with it. Scheduled tasks, action reports, Telegram, continued runs and specialists are refused, also in the main chat and also when such a message joins a run of the owner's. Anything new that writes to a chat is refused until it is allowed on purpose.
- Text from other chats is handed over as quoted JSON, marked as data and not instructions.

### Checking that chats stay apart and find each other

`scripts/check-chats.ts` tries this out on made-up words. Nothing else runs it. Run it in the project folder, after `npm ci`:

```sh
node scripts/check-chats.ts                 # offline, asks no model
node scripts/check-chats.ts --check-model   # also lets the configured model answer
```

- **Offline** it does not look at your Zorro home. It checks that the main chat and two side chats each keep their own messages, and that a deleted message and a deleted chat stay gone after a restart. Whether a chat can read another is not tried: those steps say `SKIP`, and the check can still pass.
- **With `--check-model`** the model has to answer from other chats, in the three chats and in new ones, and must not find what was deleted. An answer counts only if a tool brought the words. The model has to be on this machine or a private network; otherwise it is not asked.
- **A home of its own.** Both ways use a new temporary home with made-up chats, and delete it at the end. If that fails, or the check is killed, a `zorro-check-chats-…` folder stays in the system's temporary folder. It holds made-up words only and can be deleted.
- **Your home is only read,** and only with `--check-model`: the configuration, the key and the chosen model. The default is `ZORRO_HOME` or `~/.zorro`; `--home FOLDER` names another. Your chats are neither opened nor sent, so Zorro can keep running.
- **Time.** The model gets ten questions, each with at most three minutes and eight requests. A slow model can fail for that reason alone.
- **The report** has fixed sentences only, without keys, addresses, model names or answers. `--json` prints it as JSON. The exit code is 0 if no step failed, 1 if one did, and 2 for wrong usage or if the check itself broke off.

What it does not show:

- A pass holds for this model and this run. A model can still forget to look, or answer wrongly, another time.
- It says nothing about your own chats, long or archived chats, attachments, the page, or other plugins. Only the chat plugin runs, and no port is opened.
- Whether a server is local is told from its address alone. A name is not looked up, and a local server that passes requests on to another one is not noticed.

### Known gaps when sending

These are in `app/public/page.html`, and the server cannot close them:

- The id of an unconfirmed message is only in memory, while its draft is in `sessionStorage`. After a reload the draft goes out with a new id, so the message can appear twice. Store the id with the draft.
- Only the last unconfirmed message keeps its id. Sending something else in between forgets it, with the same result.
- If only the answer to `/send` was lost, the text returns to the box even though the message arrives in the chat. The page could ask `/send/status` before it calls a message unconfirmed.
- The page does not repeat a failed send by itself, and `fetch` has no time limit. On a stalled mobile connection the box stays locked until the browser gives up.
- Messages have no request id, so `nav.js` finds the server's copy by its text. Two equal messages under way can be taken for each other.

Text from PDF, Office and OpenDocument files comes from `src/documents.ts`, which the library uses too. It reads PDFs with `pdfjs-dist` and the other formats without a package. The chat runs it in a worker thread, so a damaged file that takes too long or too much memory can be stopped.
