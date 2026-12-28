# A release for a Linux host

This moves the program to a Linux PC, for example the one with the graphics card that runs your model, without Git, containers or root. A release is one archive with the backend, the app and these guides. It holds no settings, keys, chats, installed packages or links.

Services, remote access and backups work as in [README.md](README.md). This page covers only what a release adds.

The host needs no screen. The backend and the app both run there, from the same release, as two services. You use Zorro from other devices through the app's HTTPS address, see [Where each part runs](README.md#where-each-part-runs).

You need on the Linux host:

- Node 24 or 26 with npm. Any later version also satisfies `package.json`, but may not have been tried.
- `flock`, which is part of util-linux and on nearly every distribution.
- An OpenAI-compatible model server, which is not in the release.
- Internet access for `npm ci`.

Memory needs nothing else. The optional [local embeddings](embeddings.md) need Python and a model of their own, and optional [clips](../plugins/clips/README.md) need ffmpeg.

## Build

In the project folder, on any Mac or Linux machine with Node 24 or later:

```sh
node scripts/release.ts --output ~/zorro-release-1
```

The new folder has two files, `zorro-VERSION-ID.tar` and the same name with `.sha256`. Write the SHA-256 down somewhere else.

The same source always gives the same archive, byte for byte. `ID` comes from the contents, so two releases with one name are the same, even when `VERSION` in `package.json` was not changed.

Only the kinds of files listed in `RUNTIME` in `scripts/release.ts` are packed. A link or any other file in `app`, `deploy`, `plugins`, `scripts` or `src` stops the build and is named. Two Python files are allowed, and the build works without them too. `plugins/memory/encode.py` is the helper for local embeddings. `plugins/speech/transcribe.py` is the helper for speech on a Mac and is not used on Linux. Tests, `docs`, and the desktop and mobile projects are left out, so links to those from the guides do not work in a release.

The build also stops at a packed file that seems to hold a key, such as a private key or a filled-in `…_KEY=` line. It goes by a few common forms, so it can miss one. Keys belong in the `.env` files in Zorro Home, which is never packed.

The build does not run the tests. Run `npm run check` and `npm test` first.

## Unpack and check

Copy both files to `~/zorro-releases` on the Linux host. Then, with the real name in place of `zorro-VERSION-ID`:

```sh
cd ~/zorro-releases
sha256sum -c zorro-VERSION-ID.tar.sha256     # and compare the hash with the one you wrote down
tar -xf zorro-VERSION-ID.tar
cd zorro-VERSION-ID
node scripts/release.ts --verify .           # must print this folder's name, and "is intact"
npm ci --omit=dev
```

`--verify` works before and after `npm ci`. It finds changed, missing and added files, but does not look into `node_modules`. npm checks those packages itself, against the hashes in `package-lock.json`, when it installs them.

The hash you wrote down shows that nobody changed the archive on purpose. The `.sha256` file and `--verify` alone find only accidental damage.

## Try it on its own

This runs both parts in the foreground on other ports, with a new, empty home. It does not touch `~/.zorro` or a Zorro that is already running. Do not use a restored home for it, because the schedules, approvals and channels in there would go on, next to the real ones.

```sh
mkdir -m 700 ~/zorro-try
```

Write `~/zorro-try/config.yaml`. Use your own model's address and name:

```yaml
owner: Your Name
timezone: Europe/Amsterdam
port: 17800
model: local/your-model-id
providers:
  local:
    baseUrl: http://127.0.0.1:8000/v1
    key: ZORRO_MODEL_KEY
    models:
      - { id: your-model-id, context: 131072 }
plugins:
  memory: false
  proactive: { settings: { enabled: false } }
```

If the model server needs a key, put `ZORRO_MODEL_KEY=…` in `~/zorro-try/secrets.env`, with mode 0600. Without that variable, the model counts as not set up, so give it any value if the server needs none.

Run the following in the release folder. `env -i` keeps variables of your shell out. First let the [doctor](doctor.md) look:

```sh
env -i PATH="$PATH" HOME="$HOME" ZORRO_APP_PORT=17802 ZORRO_BACKEND_PORT=17800 \
  node scripts/doctor.ts --home "$HOME/zorro-try" --check-model
```

Correct every `FAIL`. That `backend` is not running yet is only a warning. Then start each part in a terminal of its own:

```sh
env -i PATH="$PATH" HOME="$HOME" ZORRO_HOME="$HOME/zorro-try" ZORRO_API_ONLY=1 node src/main.ts
```

```sh
env -i PATH="$PATH" HOME="$HOME" ZORRO_APP_PORT=17802 ZORRO_BACKEND_PORT=17800 node app/main.ts
```

In a third terminal:

```sh
curl -fsS http://127.0.0.1:17802/health                    # {"ok":true}: the app reaches the backend
curl -fsS -X POST http://127.0.0.1:17800/status/check      # asks the model server too
```

In the second answer, the `state` of `model` should be `healthy`, and `memory` is `disabled`. Run the doctor again. `backend` and `app` should now be `OK`. End both parts with Ctrl+C, and delete `~/zorro-try` when you are done.

## Put it in use

The service files expect the project in `~/zorro`. Make that a link to the release, so that changing the version changes one link.

1. If `~/zorro` is a real folder from an earlier installation, stop the services and rename it. Otherwise `ln` puts the link inside it.
2. Set the link:

   ```sh
   ln -sfn ~/zorro-releases/zorro-VERSION-ID ~/zorro
   ls -ld ~/zorro
   ```

3. Fill `~/.zorro`, in one of these ways. Do not start Zorro before that is done.
   - **Start empty.** Write `config.yaml` and `secrets.env` as in [First start](../README.md#first-start). Without a `config.yaml`, the backend writes one with a placeholder model.
   - **Bring your data from a Mac.** Follow [the next section](#bring-your-data-from-a-mac). Write nothing in `~/.zorro` first, because a restore needs a new or empty home.
   - **Bring your data from the same kind of system.** Follow [Move to another host](recovery.md#move-to-another-host), with a complete backup.
4. In `~/zorro`, run `node scripts/doctor.ts --check-model` and correct every `FAIL`.
5. Go on with [Linux (systemd)](README.md#linux-systemd). Then run the doctor again, which now also checks `linger`, and follow [Check that it works](README.md#check-that-it-works).

### Bring your data from a Mac

This is the order of the steps. [recovery.md](recovery.md#from-a-mac-to-linux) says what a portable backup leaves out. Memory, chats, files and pending work are all in it. Use the project folder that the release was built from on the Mac, so that both sides have the same version.

On the Mac:

1. Settle what waits at `/approvals`, `/renders` and `/clips`. Open work goes on when Zorro starts on the new host. Then stop Zorro and the action relay, and leave Zorro stopped.
2. Make the portable backup, and write down its digest:

   ```sh
   npm run backup -- --portable --output ~/zorro-portable-1
   ```

3. Copy the folder over an encrypted connection. It is not encrypted itself:

   ```sh
   rsync -a ~/zorro-portable-1 linuxhost:
   ```

On the Linux host, in `~/zorro`:

4. Restore the backup:

   ```sh
   npm run restore -- --portable --from ~/zorro-portable-1 --digest DIGEST
   ```

5. Correct the settings in `config.yaml` that it names, such as the model's address. Write `secrets.env` again, with mode 0600, and `app.env` and `backend.env` if you use them. The backup leaves those files out. Also look at these optional parts:
   - `engine: mac` under `speech` does not work on Linux. Use a Friday voice service, or remove the section.
   - `ffmpeg` under `clips` needs the path on this host.
   - [Public pages](pages.md) need their two lines in `app.env` and their proxy site again. Their links are in the database and come along.
6. Go on with step 4 of [Put it in use](#put-it-in-use). `backend` and `memory` are not running yet, which is fine.
7. Look for a few facts at `/knowledge`, and only then delete the portable backup on both hosts. Keep the old home until you are satisfied.

## What stays off until you turn it on

A release contains every plugin, but no key and no choice of yours. On an empty home, Zorro cannot reach your accounts, your apps or your phone:

| What | Turned on by |
| --- | --- |
| Connected apps (Composio) | `COMPOSIO_API_KEY`, `plugins.connections.userId`, and connecting each app at `/connections` |
| Telegram, Gmail and Google Calendar channels | A switch for each at `/channels`, after its app is connected |
| Actions in local apps | Listing each kind under `plugins.actions.local`, or setting up the Mac relay |
| Inbox, Zorro's own browser, image rendering, clips | `enabled: true` under `mail`, `computer`, `render` or `clips`, and what each of them needs |
| Speech | `url` and `tokenEnv` of your own Friday voice service, see the [speech README](../plugins/speech/README.md#friday) |
| Shell commands in the workspace, phone alerts | Their own settings, see the README of each plugin |
| Access from other devices | `ZORRO_ORIGIN` and `ZORRO_ACCESS_KEY` in `app.env`, and a proxy, see [README.md](README.md#access-from-other-devices) |
| Public pages from Spaces | `publicOrigin` in `config.yaml`, two lines in `app.env`, a proxy site of its own and your approval of each page, see [pages.md](pages.md) |
| Signed Composio triggers | `plugins.triggers.enabled: true`, a secret and a proxy site of its own, see [triggers.md](triggers.md) |

On from the start are chat, memory, web search and reading (through DuckDuckGo unless you set `searxng`), and tasks, files, goals and proactive reviews inside Zorro. `name: false` under `plugins` switches one off, for example `memory: false`.

- **A restored home keeps your choices.** A channel that was on goes on as soon as the Composio key is back and Zorro starts. So never run the old and the new Zorro at the same time.
- Channels are polled, so a new host needs no public address for them. The app never passes on the signature of a trigger, so nothing changes when it is reachable from outside.
- `capabilities` in `/status/data` lists which plugins are loaded, not which of these are set up.

## Change to a newer release

1. Unpack, check and install the new release next to the old one, and try it as above.
2. Stop both services and [make a complete backup](recovery.md#back-up). Note which release it belongs to. A portable backup has no keys or browser logins, so it is not enough to go back.
3. Set the link to the new release.
4. Copy the unit files again and run `systemctl --user daemon-reload`.
5. Start both services and run `node scripts/doctor.ts --check-model` in `~/zorro`.

Keep the old release folder, with its `node_modules`, and that backup until you are satisfied.

## Go back

1. Stop both services.
2. Set the link to the old release, copy its unit files and run `systemctl --user daemon-reload`.
3. Restore the backup from before the change. Run this in `~/zorro`, so that the old release does it:

   ```sh
   npm run restore -- --from ~/zorro-backup-1 --digest DIGEST --replace
   ```

4. Start both services.

Older code may not understand a database that newer code has written, so do not skip step 3 unless you know that nothing stored has changed. The restore loses what happened since the backup, but keeps that home next to the restored one.

## Find a problem

Start with the doctor. It works whether Zorro runs or not, and before `npm ci` too:

```sh
cd ~/zorro && node scripts/doctor.ts --check-model
```

It checks the installation from outside, which means Node, packages, permissions, settings, ports and services. It does not look at speech, clips or public pages. `/status` shows what the running backend itself sees, such as its database, its memory and the last answer of the model server. Neither contacts Composio. Neither report holds keys or addresses, but `/status/data` names your model.

| Question | Command |
| --- | --- |
| Which release is in use? | `readlink -f ~/zorro` |
| Is it unchanged? | `node ~/zorro/scripts/release.ts --verify ~/zorro` |
| Which Node runs the backend? | `curl -fsS http://127.0.0.1:7800/status/data`, under `process` |
| Does the model really answer? | `cd ~/zorro && node scripts/doctor.ts --smoke-model`, which can cost money |
| Does the native package load? | `cd ~/zorro && node -e 'import("@napi-rs/canvas").then(() => console.log("ok"))'` |
| Why did it stop? | `journalctl --user -u zorro-backend -u zorro-app -n 100` |
| Who has the ports? | `ss -ltnp \| grep -E ':(7800\|7802)\b'` |
| Which part is unwell? | `curl -fsS -X POST http://127.0.0.1:7800/status/check`, or open `/status` |
| What is wrong with memory? | `journalctl --user -u zorro-backend -n 100`. It is part of the backend |

Logs and `config.yaml` can hold private text. Read them before you share them.

## Pitfalls on Linux

- **Packages from another computer do not work.** `@napi-rs/canvas` has a separate binary for each system and processor type. Run `npm ci` on the Linux host and never copy `node_modules`. Do not use `--omit=optional`, because npm would then leave that binary out.
- **systemd does not read your shell's settings.** A Node from nvm or a similar tool works in a terminal and is missing in the service, or an older one in `/usr/bin` is used. Set `PATH` as in [Linux (systemd)](README.md#linux-systemd).
- **Services end when you log out** until you run `loginctl enable-linger "$USER"`. Some systems ask an administrator for that.
- **`Failed to connect to bus`** from `systemctl --user` usually means that you changed user with `su` or `sudo`. Log in as that user, for example over SSH.
- **Capital letters count in file names.** A wrong one in an import works on a usual Mac and fails here. Trying the release on the Linux host shows that.
- **`Zorro is already running on …`** means that another process has this home. Two releases can lie next to each other, but only one may run on a home. Keep the home on a local disk, not on NFS or SMB, where locks can be unreliable.
- **Zorro's own browser** needs a Chromium that is not from Snap, and unprivileged user namespaces. See the [computer README](../plugins/computer/README.md#setup-on-linux).
- **Mail, Calendar and Reminders without Composio need a Mac.** A Linux host can use the [Mac relay](../plugins/actions/README.md#https-relay).
- **Speech with `engine: mac` needs a Mac.** On Linux, speech comes from a Friday voice service that you run. It is a program of its own and not in the release.
- **The graphics card belongs to the model server** and to the Friday speech and image services, if you run them. Zorro does not use it itself. The optional local embeddings run on the CPU.
- **Start the model server first, or wait.** Zorro starts without it, but cannot answer until it is up.

## What the tests cover

`tests/release.test.ts` builds a release of this project twice, unpacks it in an empty folder with the system's `tar`, checks it, and finds deliberate damage. It then starts the backend and the app as the unit files say, on a temporary home and free ports, and lets a second copy take over that home as in a change of release. The doctor runs from the unpacked copy, before the packages are there and next to the running services. On the new home, every channel, action, connected app and trigger must be off.

It also checks the links and commands in these guides, that `Caddyfile.example` leads to the app only and has the backend's own limit for ordinary requests, and that the app does not pass on a signed trigger. Caddy itself is not run. Sign-ins and public pages have tests of their own in the project.

It uses the packages of the project instead of running `npm ci`, and does not use systemd, a model or a graphics card. Memory is off in it. Going back from newer to older stored data is not tested either. Check those on the host.
