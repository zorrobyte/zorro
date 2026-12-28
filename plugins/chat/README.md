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

Text from PDF, Office and OpenDocument files comes from `src/documents.ts`, which the library uses too. It reads PDFs with `pdfjs-dist` and the other formats without a package. The chat runs it in a worker thread, so a damaged file that takes too long or too much memory can be stopped.
