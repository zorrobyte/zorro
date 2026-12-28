# Checking an installation

The doctor checks a Mac or Linux machine before the first start, and helps to find out what is wrong later. Run it in the project folder, as the user that runs Zorro:

```sh
node scripts/doctor.ts
```

It works before `npm ci` too, but then skips what needs the packages. It needs a Node that runs TypeScript files directly. A much older one stops with a syntax error, which means the same: install Node 24 or 26.

| Option | Effect |
| --- | --- |
| `--home FOLDER` | Looks at this Zorro Home. Default: `ZORRO_HOME`, or `~/.zorro` |
| `--json` | Prints the report as JSON |
| `--check-model` | Asks the configured model server for its list of models (`GET /models`). The model writes nothing |
| `--smoke-model` | Has the configured model answer one fixed sentence. **This can cost money** |

| Exit code | Meaning |
| --- | --- |
| 0 | Nothing has failed. There can be warnings, for example that Zorro is not running |
| 1 | At least one check has failed |
| 2 | Wrong usage, or the doctor itself could not finish |

A script that needs to know whether Zorro is running should read the `state` of `backend`, `app` and `memory` in the JSON report, because "not running" is only a warning, and `skip` for memory.

## What it does and does not do

- It creates and changes nothing in Zorro Home. A missing home or `config.yaml` is reported, not written.
- It starts no program and downloads nothing. It looks for `flock`, `ffmpeg` and the Python for speech, but does not run them.
- Without the two model options, it only talks to Zorro's own two ports on 127.0.0.1, to see whether the backend and the app are running. With them, it also asks the configured model server.
- `--smoke-model` sends a single request, at most 256 tokens long in the answer, without tools, persona, memory or chat. It is not tried again, and nothing of it is stored. A model that has to be loaded first has two minutes.
- The report holds no keys, configured addresses, paths, answers or texts of yours. It does name variables, such as `ZORRO_MODEL_KEY`, providers whose settings are wrong, and ports.

## Before the first start

1. Follow [First start](../README.md#first-start) up to and including the two files.
2. Run `node scripts/doctor.ts --check-model`.
3. Correct every `FAIL` and read every `WARN`. `backend` is not running yet, which is fine, and `memory` is skipped until it does.
4. Run `node scripts/doctor.ts --smoke-model` once, if you want to see the model answer.
5. Start Zorro and run the doctor again. `backend` and `memory` should now be `OK`.

On a headless Linux machine, run it over SSH as the same user. Once the systemd units are installed, it also checks that the services survive your logout (`linger`). The model server is separate from Zorro, also when it runs on the GPU of the same machine. The doctor does not look at the GPU, its driver or its memory: `--smoke-model` shows whether the model works.

## The result of `--smoke-model`

| `model-answer` | Meaning |
| --- | --- |
| `OK` | The model wrote visible text, so it gives a usable answer |
| `WARN` | The model server was reached, but no visible text came back. The answer was empty, held only thinking, or the 256 tokens ran out first. Ask the model something in the chat to be sure |
| `FAIL` | There was no complete answer: the server is away, too slow, refused the key or reported an error |

A `WARN` leaves the exit code at 0. A script that needs a proven answer should look for `ok` in the JSON report.

## The checks

| Check | What it looks at |
| --- | --- |
| `runtime`, `system`, `user` | Node 24 or 26, macOS or Linux, not root |
| `packages` | Every package has the version in `package.json` |
| `home`, `secrets.env` and other files | Owner and permissions |
| `disk` | At least 1 GB is free |
| `config` | `config.yaml` is valid, by the same rules as at the start |
| `node`, `flock` | Installed, and in the `PATH` of the services. `flock` on Linux only |
| `launch-backend`, `launch-app` | macOS only, and only when the launch agent is installed. It finds its program, and starts the copy of Zorro that is checked. See [Launch agents](#launch-agents) |
| `gateway` | Local or remote mode, by the rules of the app itself |
| `pages` | The optional public pages have valid settings, and the same origin in `app.env` and `config.yaml`. See [Public pages](#public-pages) |
| `ports` | The app looks for the backend where it is, and the two have different ports |
| `memory-options` | Only shown when `config.yaml` has memory options that are ignored. See [Memory](#memory) |
| `shared-keys` | Each key goes to one model server only |
| `model-transport` | Whether a model server on another machine has an HTTP address. See [HTTP to the model server](#http-to-the-model-server) |
| `browser` | In remote mode, Zorro's own browser is kept away from the app |
| `other-home` | The backend service uses the home that was checked |
| `backend`, `app` | They answer on this machine |
| `memory` | The running backend says that memory is ready |
| `composio` | The key and the user id are both set. Composio is never contacted |
| `speech`, `clips` | Off, or on with what they need on this machine. See [Speech and clips](#speech-and-clips) |
| `preferences`, `model`, `model-answer` | The model in use, including a choice made at `/preferences` |

Settings of the app and the backend service come from `app.env` and `backend.env` in Zorro Home, and otherwise from the environment the doctor runs in. If your launch agents or units set variables in another way, set the same ones when you run the doctor.

The backend answers `/health` the same way with and without `ZORRO_API_ONLY=1`. The app passes that answer on, so with the backend away a running app fails with HTTP 503. Start the backend first.

## Memory

Memory is part of the backend. It needs no program, database or port of its own, so the doctor asks the backend at `GET /memory/status`:

| `memory` | Meaning |
| --- | --- |
| `OK` | Memory is ready |
| `WARN` | Memory is ready but reports an error. The doctor does not repeat it, because it can quote what you wrote. Read the log of the backend |
| `FAIL` | Memory is not ready, or the backend does not tell its state, for example because an older version is still running |
| `SKIP` | The backend is not running, or memory is off |

A new `config.yaml` has `memory: {}` under `plugins`. One from an earlier version can still have `port` or `external` there, from when memory was a server of its own. Zorro starts with them but ignores them: nothing is started on that port or asked there. The doctor warns with `memory-options` until you remove them.

## Speech and clips

Both are optional. The doctor reads their settings by the rules of the plugins, and looks whether the files are there:

| | `speech` | `clips` |
| --- | --- | --- |
| `OK` | On this Mac: the Python can be run, and the model folder has a `config.json`. With Friday: the settings are complete | The program in `plugins.clips.ffmpeg` can be run |
| `WARN` | Turned on, but a setting, the Python or the model is missing, or the engine `mac` is used on Linux. Also when the plugin does not tell its state, so that nothing was checked | Turned on, but the path is missing or wrong |
| `FAIL` | A setting that keeps the backend from starting | Never |
| `SKIP` | Off or not set up | Off |

`OK` does not prove that they work, because nothing is started, loaded or contacted. The doctor does not see an incomplete or wrong model, missing Python packages, or an ffmpeg without libx264 and aac. With Zorro running, `/speech/status` and `/clips` tell that. See the [speech README](../plugins/speech/README.md#speech-on-this-mac) and the [clips README](../plugins/clips/README.md).

## Launch agents

A service does not get the `PATH` of your terminal. On a Mac, the doctor reads `zorro.backend.plist` and `zorro.app.plist` in `~/Library/LaunchAgents`, if they are there. It warns when an agent does not find `node` with its own `PATH`, when its `WorkingDirectory` holds no Zorro, or when it starts another copy than the one you check. The `PATH` of the backend's agent then also counts for `node`, instead of the one in `backend.env`.

It does not ask `launchctl`, so it cannot tell whether an agent is loaded. An agent that was saved in the binary format is not read. `plutil -convert xml1` turns it back into XML.

## Public pages

The settings are in two places that Zorro itself never compares, see [pages.md](pages.md#set-it-up). The doctor does:

| `pages` | Meaning |
| --- | --- |
| `OK` | Both are valid and have the same origin |
| `WARN` | Only one of them is set, or they differ. The links do not work |
| `FAIL` | A setting is not valid, so the app or the backend does not start |
| `SKIP` | Public pages are off, or `config.yaml` cannot be used and only the app's half was checked |

The public address is not contacted. Follow [Check it](pages.md#check-it) for the proxy and the certificate.

## HTTP to the model server

With an HTTP address, your key and messages are only as private as the network they cross. That is fine through a VPN such as WireGuard or Tailscale, or an SSH tunnel, which encrypt the traffic themselves. The doctor sees the address but not the network, so the warning stays even then. A private address alone proves nothing: an ordinary home or office network has those too.

Verify that the address belongs to the VPN interface of the model machine, and that the model server does not listen on its other interfaces. Otherwise use HTTPS.

## Remote mode

The doctor checks that `ZORRO_ORIGIN` is an exact HTTPS address, that the key is long enough and that something listens on the app's port. It does not contact your public address, so it cannot see a certificate that has expired or a proxy that changes the `Host` header. Check that yourself from another device:

```sh
curl -sS -o /dev/null -w '%{http_code}\n' https://zorro.example.com/
```

`200` means that the certificate is trusted and the sign-in page is served. `403` means that the address or the `Host` header does not match `ZORRO_ORIGIN`. An error about the certificate comes from the proxy.

## Limits

- The checks of memory and Composio do not prove that something you said was remembered or that an app is connected. See [Check that it works](README.md#check-that-it-works).
- A program that merely listens on the app's port counts as the app in remote mode.
- The doctor does not tell whether a second Zorro uses the same home. Zorro itself refuses to start then.
- With `chat: false` nothing answers at `/health`, so only the port is checked.
