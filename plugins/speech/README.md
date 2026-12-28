# Speech

Turns speech into text and text into speech with the owner's own Friday voice service (`python -m friday_voice`, port 7740). Nothing goes to a cloud service. Zorro only makes requests to Friday; Friday never calls Zorro.

## Setup

Speech is off until both settings are there and the variable has a value.

```yaml
plugins:
  speech:
    url: http://127.0.0.1:7740
    tokenEnv: ZORRO_SPEECH_TOKEN
```

Put the token in `secrets.env` in Zorro's home, and start Friday with the same value in `FRIDAY_VOICE_TOKEN`. Restart Zorro after a change.

`url` names only the server. Plain HTTP works on this machine only (`localhost`, `127.0.0.1` or `[::1]`). When the 4090 is another machine, either forward its port, so that Friday stays on its own loopback address:

```sh
ssh -N -L 7740:127.0.0.1:7740 gpu-host
```

or put HTTPS in front of it and use the `https://` address. Zorro does not start with a `url` or `tokenEnv` that can never work, and says why. `speech: false` removes the routes.

## Routes

Errors are JSON, `{error}`, with a sentence that can be shown.

| Route | Request | Answer |
| --- | --- | --- |
| `GET /speech/status` | | `{enabled, ready, detail}`, always 200 |
| `GET /speech/voices` | | `{enabled, voices: [{id, name, lang?, gender?}], default?}`. While speech is off: `{enabled: false, voices: []}` |
| `POST /speech/stt?language=en` | Raw signed PCM16LE, mono, 16 kHz, as `application/octet-stream` or `audio/pcm` | `{text, language?, durationMs?}`. `text` is empty when no speech was found |
| `POST /speech/tts` | JSON `{text, voice?, speed?}` | `audio/wav`: PCM16 mono, 24 kHz |

- **Recording:** 2 to 3,840,000 bytes (2 minutes), an even number, without a file header. A WAV file is refused.
- **Language:** optional. A code such as `en` or `en-US`; only the first part is used.
- **Text:** 1 to 8,000 characters without control characters other than tabs and line breaks.
- **Voice:** an id from the list. **Speed:** 0.5 to 2.

| Status | Meaning |
| --- | --- |
| 400, 413, 415 | The request is wrong, too large or of another type. Friday was not asked |
| 499 | The caller went away, or Zorro is stopping |
| 502 | Friday was not reached, refused the token, redirected, failed, or sent something unexpected |
| 503 | Speech is off |
| 504 | Friday took too long: 5 seconds for status and voices, 3 minutes for `stt`, 4 minutes for `tts` |

When the caller disconnects, the request to Friday is dropped. Friday may still finish the sentence it is working on.

## What Zorro asks Friday

All requests carry `Authorization: Bearer <token>`. Redirects are not followed.

| Zorro | Friday |
| --- | --- |
| status | `GET /health`, then `GET /v1/voices` |
| voices | `GET /v1/voices` |
| `stt` | `POST /v1/stt?language=` with the samples in a WAV header, as `audio/wav` |
| `tts` | `POST /v1/tts` with `{text, voice?, speed?, format: "wav"}` |

The WAV header is there because Friday first tries to read the body as a sound file and only then as raw samples. Raw samples can look like the start of an MP3 file.

Answers are checked too: JSON up to 1 MiB, and a complete WAV of the format above up to 50 MB.

## Podcasts

With speech and the library on, Zorro has the tool `speech_narrate`. It speaks a given text and saves the recording in the library, and the gallery lists it under Podcasts. It works only in a run that the owner's own messages started, in any of their chats.

The recording goes through the library's upload route on Zorro's own port, so there is no second store. The upload carries an id of the tool call: a call that is repeated after a crash updates the same artifact. The library records uploads as made by the owner, so these recordings are too.

One recording holds one text of at most 8,000 characters. Longer texts are not split, and the text itself is not saved with the recording.

## Privacy

Zorro does not store or log recordings, transcripts, texts to speak or the token. The log gets a fixed sentence when Friday fails. A recording is kept only when `speech_narrate` makes one.

## Is it ready?

`enabled` means configured. `ready` means that Friday answers, accepts the token and runs with real engines. It does not load a model, so it does not show that speech works. To check a real setup:

1. `curl http://127.0.0.1:7800/speech/status` says `"ready":true`.
2. This makes a file that plays:

   ```sh
   curl -H 'content-type: application/json' -d '{"text":"Hello there."}' \
     -o hello.wav http://127.0.0.1:7800/speech/tts
   ```

3. This gives back the words:

   ```sh
   ffmpeg -i hello.wav -f s16le -ac 1 -ar 16000 hello.pcm
   curl -H 'content-type: application/octet-stream' --data-binary @hello.pcm \
     'http://127.0.0.1:7800/speech/stt?language=en'
   ```

The first request after a start or 30 idle minutes is slower, because Friday loads the model. The tests use a stand-in for Friday; none of this has been tried on the 4090.
