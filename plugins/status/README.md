# Status

Shows whether the parts of Zorro work, at `/status`. There is nothing to configure and no extra npm package. `status: false` under `plugins` switches it off.

| Route | What it does |
| --- | --- |
| `GET /status` | The page |
| `GET /status/data` | The same as JSON. Reads only this machine and sends nothing |
| `POST /status/check` | Asks the model server and Hindsight, then answers with the same JSON |

`GET /health` is unchanged and still the one to poll for "is it running".

## States

"Set up" and "works" are separate: `configured` comes from the configuration, `state` from evidence.

| State | Meaning |
| --- | --- |
| `healthy` | It was tried and works |
| `degraded` | It works with a problem: the model is not in the server's list, or less than 1 GB is free |
| `unhealthy` | It was tried and does not work |
| `unchecked` | It is set up, but there is no answer from the last ten minutes |
| `unconfigured` | Something is missing in `config.yaml` or `secrets.env` |
| `disabled` | Its plugin is off |

The top-level `state` is the worst of these, without the connected apps. A plugin that is off does not count, a model that is not set up counts as `unhealthy`. The HTTP status is 200 in every case, so a monitor has to read `state`.

## What a check sends

- `GET {baseUrl}/models` to the server of the model in use, with its key as a bearer token. The model writes nothing.
- `GET /health` to Hindsight on this machine, without a key.

Both addresses come from the loaded configuration; the request cannot name another. Redirects are not followed, so the key stays with its server. Each has five seconds. Checks at the same time share one round of requests.

The requests start at the backend. With the model on another machine, a check shows whether the backend reaches it, not whether your phone does.

Keys, addresses, error texts, chats and connected accounts are never in the answer, and nothing is logged. The latest answers are kept in memory only.

## Limits

- A listed model may still fail to answer, for example when the GPU is out of memory. Only a real request would show that.
- Some servers list a model under another name than they accept. The state is then `degraded` although chats work.
- Only the server of the model in use is asked. Hindsight keeps the model it was started with.
- Composio is never contacted, so connected apps are at best `unchecked`.
- `capabilities` lists the plugins that the configuration has on. Zorro does not start when one of them fails to load.
