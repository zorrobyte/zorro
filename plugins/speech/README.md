# Speech

Turns speech into text and text into speech. Nothing goes to a cloud service. There are two engines, and `engine` in the settings chooses one:

| `engine` | What it is |
| --- | --- |
| `friday`, or left out | The owner's own Friday voice service (`python -m friday_voice`, port 7740), usually on the GPU host. Zorro only makes requests to Friday; Friday never calls Zorro |
| `mac` | The Mac that Zorro itself runs on: its `say` command and a local copy of Whisper. See [Speech on this Mac](#speech-on-this-mac) |

The settings of both can stay in the file, so a switch changes one line and needs a restart. `enabled: false` switches either off. Zorro never changes from one engine to the other by itself.

The two have different voices. A voice chosen in the browser for one is refused by the other until you choose again under **Voice** in the settings.

## Friday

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

## Speech on this Mac

```yaml
plugins:
  speech:
    engine: mac
    enabled: true
    python: /Users/me/.zorro-speech/bin/python
    model: /Users/me/models/whisper-large-v3-turbo
```

It is off without `enabled: true`. There is no token and no other server.

- `python` is the absolute path of a Python that has the package `mlx-whisper`, which brings `numpy`. It needs a Mac with Apple silicon. This is the only extra dependency, and only for this engine. Zorro does not install it.
- `model` is the absolute path of a folder with `whisper-large-v3-turbo` for MLX: `config.json` and `weights.safetensors` or `weights.npz`. In the Hugging Face cache that is the folder below `snapshots`. Zorro checks that it is this model and never downloads one. The name of a repository is refused.

Speaking uses `/usr/bin/say`:

- The text goes in on the standard input. There is no shell, and nothing is played aloud.
- `say` writes PCM16 mono at 24 kHz itself, so nothing is converted. The file is in a new folder that only this user can open, and is removed afterwards.
- Commands in a text, such as `[[rate 300]]`, are read as text.
- A voice must be one that `say -v ?` lists. The ids come from its name and language, such as `samantha_en_us`. A speed of 1 is the voice's own; others are multiples of 175 words a minute.

Listening uses `transcribe.py`, started once for each recording. It loads the model each time, so every recording takes some seconds more, and about 1.6 GB of memory is free again afterwards. It gets the samples on its standard input. The libraries are told to stay offline, and Python code that opens a connection anyway is stopped.

Neither program gets Zorro's environment, so they see no keys. Neither opens the microphone: recordings come from the browser as before. At most two things run at once, and more are refused with 429. Leaving, stopping Zorro or a time limit kills the program.

## Routes

Errors are JSON, `{error}`, with a sentence that can be shown.

| Route | Request | Answer |
| --- | --- | --- |
| `GET /speech/status` | | `{enabled, ready, detail, local?}`, always 200. `local: true` means that only this Mac is involved |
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
| 429 | This Mac already does two things |
| 499 | The caller went away, or Zorro is stopping |
| 502 | Friday was not reached, refused the token, redirected, failed, or sent something unexpected. On this Mac: a program failed |
| 503 | Speech is off, or `python` or `model` cannot be used |
| 504 | It took too long: 5 seconds for status and voices, 3 minutes for `stt`, 4 minutes for `tts` |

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

Zorro does not store or log recordings, transcripts, texts to speak or the token. The log gets a fixed sentence when the engine fails. A recording is kept only when `speech_narrate` makes one.

## Is it ready?

`enabled` means configured. `ready` means that Friday answers, accepts the token and runs with real engines, or that this Mac has voices, the Python packages and the right model folder. It does not load a model, so it does not show that speech works. To check a real setup:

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

With Friday, the first request after a start or 30 idle minutes is slower, because it loads the model. The tests use a stand-in for Friday; none of this has been tried on the 4090.

The tests of the Mac use stand-ins for `say` and Python too. One test speaks a sentence and hears it again with the real ones. It plays nothing and runs only when asked:

```sh
ZORRO_TEST_MAC_SPEECH=1 ZORRO_TEST_MAC_PYTHON=/path/to/python ZORRO_TEST_MAC_MODEL=/path/to/model \
  node --test tests/local-speech.test.ts
```
