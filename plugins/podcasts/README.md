# Podcasts

Records a script the owner gives, word for word, with the same speech engine as `speech_narrate`. The recording is an ordinary file in the library, and the gallery lists it under Podcasts. Nothing is published, and opening a page records nothing.

It needs the library plugin and the speech plugin, which provides `zorro.services.narration` (see `narration.ts`). `podcasts: false` under `plugins` removes the routes.

## Routes

Errors are JSON, `{error}`, with a sentence that can be shown.

| Route | Request | Answer |
| --- | --- | --- |
| `GET /podcasts/status` | | `{ready, reason?}`, always 200 |
| `POST /podcasts/record` | JSON `{requestId, title, text, voice?, speed?}` | `{recording: {id, title, durationMs?, mimeType}}` once it is saved |

- **Request id:** 1 to 100 letters, digits and `.` `_` `:` `-`, starting with a letter or digit. A UUID fits.
- **Title:** 1 to 150 characters. **Text, voice and speed:** as for `POST /speech/tts`.

| Status | Meaning |
| --- | --- |
| 400, 413, 415 | The request is wrong, too large or of another type |
| 409 | The request id was already used with another title, text, voice or speed |
| 499 | The caller went away, or Zorro is stopping |
| 500, 502, 504 | The recording could not be made |
| 503 | Speech or the library is off |

## Request ids

Use one id for one recording, and send the same request again when an answer was lost:

- While it is being recorded, the repeat waits for the same recording. When every caller has gone, the recording stops.
- Once it is done, the repeat gets the first answer, also after the recording was renamed or deleted.
- After a failure or a restart, the repeat tries again. If the recording had been saved, that one is the answer.

An id belongs to its contents from the first valid request on, even if that one fails. After changing anything, use a new id.

## Privacy

Zorro does not log the script, the title or the request id. For each id it keeps digests of the id and the contents, the status, and the answer with the title. These records are small and are never removed.
