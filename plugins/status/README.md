# Status

Shows whether the parts of Zorro work, at `/status`. There is nothing to configure and no extra npm package. `status: false` under `plugins` switches it off.

| Route | What it does |
| --- | --- |
| `GET /status` | The page |
| `GET /status/data` | The same as JSON. Reads only this machine and sends nothing |
| `POST /status/check` | Asks the model server, then answers with the same JSON |

`GET /health` is unchanged and still the one to poll for "is it running".

## States

"Set up" and "works" are separate: `configured` comes from the configuration, `state` from evidence.

| State | Meaning |
| --- | --- |
| `healthy` | It was tried and works |
| `degraded` | It works with a problem: the model is not in the server's list, memory reports an error, or less than 1 GB is free |
| `unhealthy` | It was tried and does not work |
| `unchecked` | It is set up, but there is no answer from the last ten minutes |
| `unconfigured` | Something is missing in `config.yaml` or `secrets.env` |
| `disabled` | Its plugin is off, or memory is switched off |

The top-level `state` is the worst of these, without the connected apps. What is off does not count, a model that is not set up counts as `unhealthy`. The HTTP status is 200 in every case, so a monitor has to read `state`.

## Memory

Memory is part of the backend, not a server. Each look asks the memory plugin's own `GET /memory/status` within the process, so there is no address, no port and nothing to check by hand. It counts as ready only when the plugin says so.

Of that answer only `ready`, `enabled` and whether there is a `lastError` are used. The text of the error can quote what you wrote, so it is not passed on. See the log of the backend for it.

## What a check sends

`GET {baseUrl}/models` to the server of the model in use, with its key as a bearer token. The model writes nothing.

The address comes from the loaded configuration; the request cannot name another. Redirects are not followed, so the key stays with its server. It has five seconds. Checks at the same time share one request.

The request starts at the backend. With the model on another machine, a check shows whether the backend reaches it, not whether your phone does.

Keys, addresses, error texts, chats, memories and connected accounts are never in the answer, and nothing is logged. The latest answer is not stored on disk.

## Limits

- A listed model may still fail to answer, for example when the GPU is out of memory. Only a real request would show that.
- Some servers list a model under another name than they accept. The state is then `degraded` although chats work.
- Only the server of the model in use is asked.
- Composio is never contacted, so connected apps are at best `unchecked`.
- `capabilities` lists the plugins that the configuration has on. Zorro does not start when one of them fails to load.
