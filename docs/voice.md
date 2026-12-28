# Voice in the web client

Dictation, live mode and calls can listen and speak in two ways:

| | Your own speech service | The browser |
| --- | --- | --- |
| Speech to text | `POST /speech/stt` | `SpeechRecognition`, which may send the audio to the browser's maker |
| Text to speech | `POST /speech/tts` | `speechSynthesis` |
| Microphone | The one you choose | Mostly the browser's default |
| Words | All at once, after you stop speaking | While you speak |

The server side is described in [plugins/speech](../plugins/speech/README.md). The app, the Mac app and the phone app show the same pages. The Mac app refuses the microphone, so nothing listens there.

## Which one is used

The choice is called **Speech**. It is in the voice panel next to the message box and in the call window, and is kept in this browser. It is shown once the server has a speech service.

| Choice | What happens |
| --- | --- |
| Automatic | Your own service when the server has one, otherwise the browser |
| Your own speech service | Only that. Without it nothing starts |
| This browser's speech | Only that. The server is not asked |

A failure never changes the way speech goes:

- If the service is set up but not ready, or the check gets no answer, nothing starts and the reason is shown.
- If it fails later, the dictation or call ends with the reason. What you said is dropped.
- Only choosing "This browser's speech" sends anything to the browser's service.
- Changing the choice stops whatever is listening or speaking.

## What is recorded and sent

- The microphone opens only after you press the microphone, **Live** or **Start call**. Dictation and live mode first ask once, separately for each kind of speech.
- Before that, the page only reads `GET /speech/status`. The list of voices is read when the voice panel opens.
- The page turns the sound into 16-bit mono at 16 kHz itself. Until speech is heard it keeps only the last half second.
- The microphone is let go before the upload begins. Without speech there is no upload.
- Ending, muting, cancelling or leaving the page drops the recording and aborts an upload or playback that is under way.
- The page logs nothing and stores no sound.

| | Ends the recording | Gives up without speech |
| --- | --- | --- |
| Dictation | 3 seconds of silence, or the button | 15 seconds |
| Live mode | 1.5 seconds of silence | Listens again; ends after 5 quiet minutes |
| Call | 1.2 seconds of silence | Ends after 5 quiet minutes |

One recording is at most 110 seconds, below the server's two minutes. A request is given up after 90 seconds, because the first one may load a model.

## Code

`window.zorroSpeech` in `app/public/call.js` is the only client of the `/speech` routes. Calls use it directly, and `voice.js` uses it for dictation, live mode and the preview. It is in `call.js` because the desk loads that file but not `voice.js`, and the chat loads both.

## Contract for the settings page

`settings.js` does not know about the service yet. Its texts under "Dictation" and "Voice" describe the browser's speech only. To add the choice there, use `window.zorroSpeech`, which is on every page with settings, and not the storage keys:

| Member | Meaning |
| --- | --- |
| `engine()` | Promise of `{kind, offered, problem}`. `kind` is `local`, `browser`, or empty when unknown. Show the choice when `offered`; show `problem` when it is not empty |
| `choices` | `[value, label]` pairs for a list |
| `choice()`, `choose(value)` | The stored choice. `choose` also fires `zorro-speech` on `window`, on which calls and dictation stop and show the new choice |
| `voices()` | Promise of `{voices: [{id, name, lang?}], problem?}` |
| `voice()`, `setVoice(id)` | The service's voice. Empty is its usual one |
| `microphones()` | Promise of `[id, label]` pairs |
| `microphone()`, `setMicrophone(id)` | Used by calls, and by dictation with your own service. Empty is the browser's default |
| `unlock()` | Call it in the handler of a tap, before `speak` |
| `speak(text, end)` | Says one text and calls `end(problem)`. Returns `{stop}` |

Keys in `localStorage`:

| Key | Value |
| --- | --- |
| `zorro.voice.engine` | empty, `local` or `browser` |
| `zorro.voice.localVoice` | A voice id of the service |
| `zorro.voice.localConsent` | `yes` once you agreed to dictation with the service. Clear it to be asked again |
| `zorro.call.microphone` | A device id |
| `zorro.voice.voice`, `zorro.voice.consent` | As before, for the browser's speech only |
| `zorro.voice.rate` | Speed, for both |

The settings page can keep changing `#voice-pick` for the browser's voice. While your own service is in use, `voice.js` ignores such a change made by a script.

## Limits

- Words appear only after a pause, not while you speak.
- Speech is told from noise by its loudness. A loud room can start a recording, and a very quiet voice can be missed.
- To interrupt a reply, press **Skip** or **Talk now**. The microphone is closed while Zorro speaks, so talking over it does nothing.
- Replies are spoken a few sentences at a time, with a short gap while the next part is made.
- It needs HTTPS or the machine itself, and a browser with `AudioWorklet`.

## Tests

`tests/voice.test.ts` runs both page scripts against the real speech plugin, with a made-up browser and a stand-in for Friday. `tests/call.test.ts` covers calls with the browser's speech. Neither uses a real microphone, loudspeaker or model, so sound quality and the loudness limits are untested.
