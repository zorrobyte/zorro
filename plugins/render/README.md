# Render

Makes and edits real images with friday-media, which runs on the same machine as Zorro (`image.generate` and
`image.edit` of its job API). Off unless the owner configures it:

```yaml
plugins:
  render:
    enabled: true
    tokenEnv: FRIDAY_INTERNAL_TOKEN # a variable in secrets.env, the same token Friday uses
    # url: http://127.0.0.1:7720    # loopback only
    # pollSeconds: 3
```

Friday must be able to read and write `<home>/render`, so run both as the same user on the same file system.

> **Leave `FRIDAY_CORE_URL` unset on the friday-media instance that Zorro uses, and give Zorro an instance of its own.**
> Zorro never sends a `callback`, but friday-media then posts every update of a job to
> `$FRIDAY_CORE_URL/internal/media/jobs/{id}` if that variable is set, with the prompt and the paths in it. Zorro cannot
> see or change that setting from here. Without it there are no callbacks: Zorro asks for the outcome itself.

Only a loopback address is accepted. `localhost` always means this machine, whatever the hosts file says, and proxies
from the environment are not used.

## Routes

| Route | Body | Response |
|---|---|---|
| `GET /renders` | | `{enabled, problem?, friday?: {reachable, comfy, paused, queued}, renders}` |
| `POST /renders` | `{prompt, title?, width?, height?, seed?, image?, requestId?}` | `{render}` |
| `POST /renders/cancel` | `{id}` | `{render}` |

`image` is a library id and makes it an edit. Paths, callbacks and any other field are refused. A render is `waiting`,
`queued`, `running`, `paused`, `uncertain`, `cancelling`, `done`, `failed` or `cancelled`; `trouble` says what it is
waiting for. The prompt is not in the answer. The chat has `image_generate`, `image_edit`, `image_status` and
`image_cancel`.

## Never twice

Friday has no idempotency key. The time of sending is committed before the job is sent, and the job is sent again only
if there was no connection to send it over. After a timeout, a broken connection or an HTTP error that leaves it open,
Friday may have the job or may still be busy taking it. The job is then looked up in Friday's list by its output path,
which only that render uses. Not finding it proves nothing, so it is not sent again.

A job that is not found for 32 poll intervals (about a minute and a half by default, 10 minutes at most) makes the
render `uncertain`, and the chat asks the owner what to do:

- **Wait.** It is still looked for until its deadline, 6 hours after it was asked for, and carries on if it turns up.
- **Cancel it**, and ask for a new image if one is still wanted. The new one has a path of its own, so the two cannot
  be mixed up.

That question and the later outcome are two messages, each told once and in that order, also across a restart. A busy
chat gets them at its next step, so the page can show an outcome a little before the chat does.

A render that has ended while Friday may still have its job goes on looking for it for an hour, to stop it and remove
what it wrote. A cancel that arrives while an image is being saved can come too late: the image is then kept and
reported.

## What Friday says

Friday's error texts can hold traces, paths, prompts and addresses. They are not kept, logged or shown to the chat: a
failed job only says that Friday could not make it, and Friday's own log says why. Unexpected faults on this side are
logged by their class and code.

## The library service

Pictures to edit and finished images go through `zorro.services.artifacts`. The contract is in `artifacts.ts`, and the
library plugin registers it (`plugins/library/service.ts`), so there is nothing to set up. Finished images are ordinary
artifacts of the library and show up in its list, its search and the gallery.

Each render saves under a request id of its own. When it has to save again, after a crash for example, it gets the image
it already made, even if the owner has since renamed it, given it a new version or moved it to the trash.

With the library plugin switched off, `GET /renders` reports a problem and nothing can be started. Renders already on
their way wait for it until their deadline.
