# Clips

Makes MP4 videos from images in the library, with an optional narration, using ffmpeg on the computer that runs Zorro.
Nothing leaves that computer and nothing is generated: a clip shows the owner's own pictures. Off unless configured:

```yaml
plugins:
  clips:
    enabled: true
    ffmpeg: /usr/bin/ffmpeg # absolute path of a build with libx264 and aac
    # timeoutSeconds: 600   # for each run of ffmpeg, 1 to 3600
```

The page is at `/clips`. While something is missing, it says what, and nothing can be started. There is no tool for the
model: only the owner chooses what goes into a clip.

## What can be made

- 1 to 24 PNG, JPEG or WebP images, in the chosen order. The same image may appear more than once.
- Each image is shown for 0.2 to 30 seconds, up to 300 seconds in total. Short times play as a sequence.
- Still images (`cards`) or a slow zoom over each (`motion`).
- 1280 × 720, 720 × 1280 or 1080 × 1080, at 30 frames a second. An image is shown whole with black bars (`pad`), or cut
  to fill the frame (`crop`).
- A WAV, MP3 or M4A upload as narration. The clip is as long as its images: silence is added, or the rest is cut.

The result is H.264 (High, `yuv420p`) with AAC sound if there is a narration, and at most 50 MB. To change a clip,
**Change** puts its choices back into the form, and making it gives a new clip.

## Routes

| Route | Body | Response |
|---|---|---|
| `GET /clips` | | The page |
| `GET /clips/jobs` | | `{enabled, problem?, clips}` |
| `POST /clips` | `{images, seconds?, title?, style?, shape?, fit?, narration?, requestId?}` | `{clip}` |
| `POST /clips/cancel` | `{id}` | `{clip}` |
| `POST /clips/restart` | `{id}` | `{clip}` |

`images` and `narration` are library ids. `seconds` is one number, or one for each image. Any other field is refused. A
clip is `waiting`, `making`, `cancelling`, `done`, `failed` or `cancelled`.

The same `requestId` with the same choices returns the clip it already made; with other choices it is refused (409).
Restart is for a clip that failed or was cancelled. It is made from the versions that were chosen at first.

## How it is made

One clip is made at a time, and at most five may be open. Zorro decodes every image itself, turns photos upright, draws
them into frames of one size, and gives ffmpeg those. ffmpeg runs without a shell, network protocols or Zorro's
environment, in a private folder in `<home>/clips` that is removed afterwards. The finished file is read without following
links, its structure is checked, and ffmpeg decodes it once from start to end before the library gets it.

A run that a stop or crash interrupts starts over after the restart, at most five times. The library knows each clip by
its id, so a repeated run never keeps a second one. A cancel that arrives while the clip is being saved can come too late:
it is then kept and shown as made.

What ffmpeg prints is not kept or shown, since it can quote what is in the files. The log has its exit code.

## The library service

Images come from `zorro.services.artifacts`. The narration and the finished clip go through `zorro.services.clips`,
whose contract is in `service.ts`. The library plugin has to register it; until then `/clips` reports a problem. `mp4.ts`
has the check that both sides use. `tests/clips.test.ts` holds the contract tests, and runs them against the library too
as soon as it offers the service.

## Trying it with a real ffmpeg

```sh
ZORRO_CLIPS_FFMPEG=/usr/bin/ffmpeg node --test tests/clip-live.test.ts
```

It makes clips from drawn shapes and a tone, and is skipped without the variable.
