# Running Zorro as a service

For Docker deployment, including an optional isolated terminal computer, see [Docker Compose](docker.md). This guide covers native services.

Run the backend and the app as two services on one always-on Linux or macOS machine, under your ordinary user account. First follow [First start](../README.md#first-start), so that `~/.zorro/config.yaml` and `~/.zorro/secrets.env` exist and Zorro has worked once in a terminal. Stop that copy before you go on. On a machine without a screen, `node scripts/doctor.ts --smoke-model` can stand in for that first try. It has the model answer one sentence, which can cost money.

To bring only the program to a Linux host, as one checked archive, follow [linux.md](linux.md) and come back here for the services.

These instructions assume the project is in `~/zorro`, which can also be a link to a release. Install what it needs to run:

```sh
cd ~/zorro
npm ci --omit=dev
```

## Where each part runs

The backend and the app are two processes from the same project folder, so they always have the same version. The backend holds the database, memory and plugins, and as a service it has no web pages. The app is the gateway in front of it. It serves the web client, asks for the sign-in and passes requests on.

| Part | Where |
| --- | --- |
| Backend, port 7800 | The always-on machine |
| App, port 7802 | The same machine. It looks for the backend on 127.0.0.1 only |
| HTTPS proxy | The same machine, because the app also listens on 127.0.0.1 only |
| Model server | The same machine or another one. `baseUrl` in `config.yaml` says where |
| Browser, desktop app, phone app | Any device. They show the pages of the app and hold no part of the server |

Two arrangements suit a machine with a graphics card, such as a 4090:

- **Everything on the GPU machine.** The backend, the app, the proxy and the model server run there without a screen, and `baseUrl` stays on 127.0.0.1. Your other devices only open the HTTPS address. For a Linux machine, [linux.md](linux.md) brings the program there.
- **Only the model on the GPU machine.** The backend, the app and the proxy run together on another machine, such as a Mac, and `baseUrl` leads to the GPU machine through a VPN, an SSH tunnel or HTTPS. See [HTTP to the model server](doctor.md#http-to-the-model-server).

The backend and the app cannot be on two machines. There is no setting for it, and a tunnel to port 7800 would open a backend that has no sign-in.

## Environment files

| File | Read by | Use for |
| --- | --- | --- |
| `~/.zorro/secrets.env` | Backend, by itself | Model key, `COMPOSIO_API_KEY`, ntfy and other tokens |
| `~/.zorro/backend.env` | Backend service, optional | `ZORRO_HOME`, `ZORRO_ORIGIN` |
| `~/.zorro/app.env` | App service, optional | `ZORRO_ORIGIN`, `ZORRO_ACCESS_KEY`, `ZORRO_APP_PORT`, `ZORRO_BACKEND_PORT`, and `ZORRO_PAGES_ORIGIN` with `ZORRO_PAGES_PORT` for [public pages](pages.md) |

Give each of them mode 0600. Write plain `NAME=value` lines with full paths, since `~` and `$HOME` are not expanded. The app never sees `secrets.env`, so the access key belongs in `app.env`.

If you change `port` in `config.yaml`, set `ZORRO_BACKEND_PORT` in `app.env` to the same number.

## Linux (systemd)

The units look for `node` in `~/.local/bin`, `/usr/local/bin`, `/usr/bin` and `/bin`. If yours is elsewhere, for example with nvm, set a full `PATH=` line in both `backend.env` and `app.env`.

```sh
mkdir -p ~/.config/systemd/user
cp ~/zorro/deploy/zorro-*.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now zorro-backend zorro-app
loginctl enable-linger "$USER"
```

The last command keeps the services running after you log out and starts them at boot.

| Task | Command |
| --- | --- |
| Status | `systemctl --user status zorro-backend zorro-app` |
| Logs | `journalctl --user -u zorro-backend -f` |
| Restart | `systemctl --user restart zorro-backend` |
| Stop both | `systemctl --user stop zorro-app zorro-backend` |

## macOS (launchd)

These commands write two launch agents. The shell fills in your home folder. The `PATH` covers Homebrew and `~/.local/bin`. Change it if `node` is elsewhere.

```sh
mkdir -p ~/Library/LaunchAgents

cat > ~/Library/LaunchAgents/zorro.backend.plist <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>zorro.backend</string>
  <key>WorkingDirectory</key><string>$HOME/zorro</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/env</string>
    <string>node</string>
    <string>--env-file-if-exists=$HOME/.zorro/backend.env</string>
    <string>src/main.ts</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
    <key>ZORRO_API_ONLY</key><string>1</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ExitTimeOut</key><integer>60</integer>
  <key>Umask</key><integer>63</integer>
  <key>StandardOutPath</key><string>$HOME/.zorro/backend.log</string>
  <key>StandardErrorPath</key><string>$HOME/.zorro/backend.log</string>
</dict>
</plist>
EOF

cat > ~/Library/LaunchAgents/zorro.app.plist <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>zorro.app</string>
  <key>WorkingDirectory</key><string>$HOME/zorro</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/env</string>
    <string>node</string>
    <string>--env-file-if-exists=$HOME/.zorro/app.env</string>
    <string>app/main.ts</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>Umask</key><integer>63</integer>
  <key>StandardOutPath</key><string>$HOME/.zorro/app.log</string>
  <key>StandardErrorPath</key><string>$HOME/.zorro/app.log</string>
</dict>
</plist>
EOF

plutil -lint ~/Library/LaunchAgents/zorro.*.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/zorro.backend.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/zorro.app.plist
```

| Task | Command |
| --- | --- |
| Status | `launchctl print gui/$(id -u)/zorro.backend` |
| Logs | `tail -f ~/.zorro/backend.log ~/.zorro/app.log` |
| Restart | `launchctl kickstart -k gui/$(id -u)/zorro.backend` |
| Stop | `launchctl bootout gui/$(id -u)/zorro.backend` |
| Start again | `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/zorro.backend.plist` |

Use `zorro.app` in place of `zorro.backend` for the app.

- Launch agents run only while you are logged in. After a reboot, Zorro starts when you log in.
- Nothing runs while the Mac sleeps. Turn off automatic sleep on a Mac that should always be reachable.
- The first Calendar, Reminders or Mail action can bring up a macOS permission prompt on the Mac's own screen.
- The two log files are not rotated.

## Check that it works

```sh
curl -fsS http://127.0.0.1:7800/health
```

The answer `{"ok":true}` shows only that the backend is up. Then let the [doctor](doctor.md) check the installation, in `~/zorro`:

```sh
node scripts/doctor.ts --check-model
```

`/status` in the app shows how the running parts are, and can ask the model server again. Then try the rest. Connected apps, channels and actions are off until you turn them on, see [What stays off](linux.md#what-stays-off-until-you-turn-it-on).

1. Open the app and send a message. An answer shows that the model server works.
2. Open `/knowledge`. Memory is part of the backend, so if it reports a problem, read the backend's log.
3. If you use Composio, open `/connections` and `/channels`. Both show the last problem.
4. If you turned on `mail`, open the Inbox tab of Zorro's panel. It reads Gmail each time and says what is missing.
5. From another device, sign in, send a message and try the microphone. Browsers allow the microphone only on HTTPS or on the machine itself.
6. Open `/devices`. In remote mode it lists the devices that are signed in.
7. If you set up `speech` or `clips`, open `/speech/status` or `/clips`. Each says what is missing. For public pages, follow [Check it](pages.md#check-it). The doctor looks at none of these three.

The automated tests use stand-ins for all outside services, so they do not replace these checks. [docs/coverage.md](../docs/coverage.md) lists what they cover and what still needs a live check.

| Symptom | Likely cause |
| --- | --- |
| "Zorro backend unavailable" | The backend is down, or `ZORRO_BACKEND_PORT` does not match `port` |
| "Expected a configured model in provider/model format" | `model` names something that is not under `providers` |
| 403 with an empty page | The address you opened is not `ZORRO_ORIGIN`, or the proxy changes the `Host` header. In remote mode localhost does not work either |
| "Invalid origin" | The proxy or a script leaves out the `Origin` header |
| "Too many wrong access keys" | Ten wrong keys came in within a minute, from anyone. Wait for the time it names |
| Everyone has to sign in again | The app was restarted, or seven days are over |
| The app stops at once | A setting for remote mode or public pages is missing or not valid. The app's log says which |

## Access from other devices

The app must be behind a proxy that provides HTTPS and keeps the `Host` header. Preferably make that proxy reachable only on a private network such as a VPN.

1. Create a key with `openssl rand -hex 32`.
2. Put it in `~/.zorro/app.env`, with mode 0600:

   ```ini
   ZORRO_ORIGIN=https://zorro.example.com
   ZORRO_ACCESS_KEY=replace-with-the-key
   ```

   The origin is the exact HTTPS address without a slash at the end. The key needs at least 32 characters.
3. Set up the proxy to pass requests to `127.0.0.1:7802`. [Caddyfile.example](Caddyfile.example) does this for Caddy, streams answers without delay and allows large uploads. With another proxy, turn off response buffering and raise the upload limits in the same way. Everything that is not an upload can be up to 8 MiB, which is the backend's own limit.
4. If Zorro's own browser is on, put the same `ZORRO_ORIGIN` line in `~/.zorro/backend.env`, so that the browser cannot reach the app.
5. Restart the app, and the backend if you changed its file.

This site of the proxy may lead only to the app. The backend on 7800 has no sign-in, and neither has the app without `ZORRO_ORIGIN`, so never put either of those behind a proxy or tunnel. The only exceptions are the two optional sites below, each with a host name of its own and a single address.

| Optional site | Leads to | Lets through |
| --- | --- | --- |
| [Public pages](pages.md) | The app's second port, for example 7803 | `GET /published/space`, for pages you approved |
| [Composio triggers](triggers.md#the-proxy) | The backend on 7800 | `POST /triggers/composio`, which must carry a valid signature |

Webhooks from outside do not get through the app, because it wants a sign-in and drops their signature. Zorro polls its channels and needs none. If you want the optional Composio triggers, give them a proxy site of their own, as in [triggers.md](triggers.md#the-proxy).

### Access key and signed-in devices

All devices sign in with the same access key. Each sign-in is a session of its own, which you can end at `/devices` or in the settings window.

- You can sign out one device, all others or all of them. This also cuts off their open streams, uploads and downloads.
- A sign-in lasts seven days, and at most 20 are open at a time. One more ends the one that has gone the longest without a request.
- Sessions are kept in memory only, so restarting the app signs everyone out.
- Signing a device out does not change the key. If someone else may know the key, set a new `ZORRO_ACCESS_KEY` and restart the app.
- After 10 wrong keys within a minute, sign-in is closed to everyone until that minute is over, also with the right key. Devices that are signed in are not affected. This slows down guessing but does not make a weak key safe, so use a random one.

[app/README.md](../app/README.md) has the details.

### Browser, desktop and phone

The web client is hosted once, by the app, and every device opens the same address. A browser is enough. The desktop app (Electron) and the phone app (Expo) are optional wrappers around the same pages. They do not replace the backend, the app or the proxy, and are built from the project's source, not from a release. For their setup, see [desktop/README.md](../desktop/README.md) and [mobile/README.md](../mobile/README.md).

- The desktop app opens `http://127.0.0.1:7802` unless you give it another address. For a Zorro on another machine, give it exactly `ZORRO_ORIGIN`.
- The phone app accepts only an HTTPS address, with a certificate that the phone trusts.
- A proxy that first sends you to a sign-in page on another site does not work in either wrapper. A VPN does.
- A device other than the one running Zorro always needs the HTTPS address above. In local mode the app listens on 127.0.0.1 and accepts only `localhost` and `127.0.0.1` as host names.
- In remote mode every client must open exactly `ZORRO_ORIGIN`, also on the machine that runs Zorro.

### Links to Spaces

A snapshot link is private. It opens only after the sign-in, so it gives nobody else access. A public page is something else. Anyone who has its link can open it without signing in, until you replace or end the link. Public pages are off until you set up [pages.md](pages.md), and you approve each page and each update yourself. The app itself can stay on a private network, since only the address of the public pages has to be reachable.

### Speech and clips

Both are optional and off at first. They run on or from the machine with the backend, not on the device you hold.

| | Zorro on a Mac | Zorro on Linux |
| --- | --- | --- |
| Speech on the machine itself, `engine: mac` | Needs Apple silicon, a Python with `mlx-whisper` and a Whisper model that you install | Not available. Speech stays off and `/speech/status` says why |
| Speech from your own Friday voice service | Yes | Yes, also on the same GPU machine |
| Clips | Needs an ffmpeg with libx264 and aac | The same |

A Friday service on another machine needs an SSH tunnel or HTTPS, because Zorro accepts plain HTTP for it on 127.0.0.1 only. Without `speech`, browsers can use their own speech recognition, which may send audio to the browser's maker. The desktop app has none of its own, so dictation and calls there need `speech`. See the [speech README](../plugins/speech/README.md) and the [clips README](../plugins/clips/README.md).

## Backups

Stop both services first. A copy made while Zorro runs can be incomplete. `npm run backup` makes a checked backup and refuses while Zorro is running. See [Backup and restore](../README.md#backup-and-restore). To move from a Mac to Linux, use a [portable backup](linux.md#bring-your-data-from-a-mac) instead. A plain archive also works:

```sh
(umask 077 && tar -C ~ -czf ~/zorro-backup-$(date +%F).tgz .zorro)
```

Start the services again afterwards. The archive holds your chats, files, memory and keys, so keep it private. If you use another `ZORRO_HOME`, archive that folder as well.

| In `~/.zorro` | Contents |
| --- | --- |
| `zorro.sqlite` and files beginning with that name | Chats, tasks, deadlines, goals, approvals and records of files |
| `memory/`, `MEMORY.md`, `USER.md` | Memory, as Markdown. There is a file of facts for each day, and two short summaries |
| `media/`, `library/`, `workspace/`, `spaces/` | Files. They belong with the database, as memory does, so restore them together |
| `clips/`, `render/` | Working files of videos and images that are being made. Finished ones are in the library |
| `computer/` | The browser's logins and downloads |
| `IDENTITY.md`, `SOUL.md` | The assistant's name, self-description and persona. An older `persona.md` is no longer changed |
| `config.yaml`, `preferences.json`, `*.env` | Settings and keys |
| `action-relay.sqlite` | Only on a Mac that runs the relay |
| A folder with a file named `PG_VERSION` in it | The memory database of an earlier version. No longer used, see [recovery.md](recovery.md#an-old-memory-database) |

To restore such an archive, stop the services, move the present `~/.zorro` aside and unpack the archive in your home folder. A backup made with `npm run backup` is restored with `npm run restore`, see [recovery.md](recovery.md#restore-over-an-existing-home).

- The list of signed-in devices is not in any backup. After a restore every device signs in again, with the key in `app.env`.
- **Links to Spaces go back to how they were.** A snapshot link or public page that you ended after the backup works again. Look at `/spaces` after a restore, and end it once more.
- Python, speech models and ffmpeg are not in a backup when they are outside Zorro Home. Neither are the proxy, the services and the program itself.

## Upgrades

With releases, see [Change to a newer release](linux.md#change-to-a-newer-release) and [Go back](linux.md#go-back). Otherwise:

1. Stop both services and make a backup.
2. Update the project folder to the new version.
3. Run `npm ci --omit=dev`.
4. On Linux, copy the unit files again and run `systemctl --user daemon-reload`. On macOS, compare your launch agents with the ones above.
5. Start the services and [check that it works](#check-that-it-works).

To test a new version before using it, run `npm ci`, `npm run check` and `npm test` in a separate copy of the project.

There is no downgrade step. To go back, restore the old project version and the backup made with it.

Notes for older installations:

- Specialist jobs moved into `zorro.sqlite`. An old `specialists.sqlite` is read once and then no longer used. Keep it until the log says that its jobs were taken over.
- Memory used to be a server of its own with a database. It is now part of the backend and kept in Markdown files. Stop the old version completely before you upgrade. Its database folder stays where it is and is not read, see [An old memory database](recovery.md#an-old-memory-database).
- `plugins.memory` needs no settings. `memory: {}` turns it on and `memory: false` turns it off. The old `port` and `external` are ignored, and the [doctor](doctor.md#memory) names them until you remove them.
- `intelligence.memoryMinutes` is ignored. Older intelligence notes about people and facts stay in the database but are not used.
- `proactive.everyMinutes` still works and adds an interval to the review times. Remove it if you want the review times only.
