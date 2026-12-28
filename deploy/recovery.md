# Backup, restore and moving to another host

A backup is a complete offline copy of Zorro Home (`~/.zorro`, or `ZORRO_HOME`): chats, files, memory, settings and secrets. It works on Linux and macOS and needs what Zorro itself needs: Node 24, the packages from `npm ci`, and on Linux the `flock` command of util-linux. For a move from a Mac to Linux there is also a [portable backup](#from-a-mac-to-linux), which is not complete.

**A backup is not encrypted and contains `secrets.env` and browser logins.** A [portable backup](#from-a-mac-to-linux) has neither, but still contains other secrets and needs the same protection. Keep it on an encrypted disk, and send it only over an encrypted connection. Things you asked Zorro to forget stay in older backups until you delete those, and so do links to Spaces that you ended.

## Back up

1. Stop everything that uses the home, as the user that runs Zorro. On Linux:

   ```sh
   systemctl --user stop zorro-app zorro-backend
   ```

   Elsewhere, end `npm start` or `npm run backend` with Ctrl+C. Stop `npm run action-relay` too if it runs on this host.

2. Make the backup. The folder must not exist yet and must be outside the home:

   ```sh
   npm run backup -- --output ~/zorro-backup-1
   ```

3. Write down the digest it prints, somewhere other than next to the backup.
4. Start Zorro again: `systemctl --user start zorro-backend zorro-app`.

The backup is refused if Zorro runs, a database is open or another process of yours has a file in the home open. Zorro cannot start on the home until the backup has ended. It is checked in full before it gets its final name. If it is interrupted, a folder ending in `.partial-…` can stay behind. It is safe to delete.

Links and special files are never followed. If the home has any, the backup lists them and stops. Remove them, or add `--skip-links` to leave them out. The backup records what was left out.

### Memory

Memory is plain Markdown in the home: `memory/YYYY-MM-DD.md` for each day, and the two short files `MEMORY.md` and `USER.md`. What is still to be done, with its deadlines, is in `zorro.sqlite`. Both kinds of backup have all of it, and nothing has to be exported or started for that. Memory and database belong together, so restore them from the same backup.

### An old memory database

Earlier versions kept memory in a PostgreSQL database in the home. Zorro no longer reads or changes it, and nothing here converts the facts in it. You can tell its folder by a file named `PG_VERSION`:

```sh
find ~/.zorro -maxdepth 2 -name PG_VERSION
```

- **A complete backup keeps the folder** exactly as it is, also when the database was not shut down cleanly. It restores on any kind of system, but a database program could open it only on the kind that wrote it.
- **A portable backup leaves out every folder that has a `PG_VERSION`**, with all that is in it, and lists it. Files next to that folder still move. `computer`, `library`, `media`, `memory`, `spaces` and `workspace` are not searched for old databases, because a folder with that file in there is your own.

The database can still be running after an upgrade. If a backup or restore names a process that is using the home, look at it with `ps -p PID`. If it is `postgres`, end it with `kill -INT` and the number in the first line of `postmaster.pid`, in the same folder. Check first with `ps` that this number is a `postgres` too.

Keep the folder, or a complete backup that has it, for as long as you may want those facts.

## Verify

```sh
npm run backup -- --verify ~/zorro-backup-1 --digest DIGEST
```

This reads every file and changes nothing. Without `--digest` it finds accidental damage, but not a backup that someone changed on purpose. Verify again after copying a backup.

## Move to another host

These steps are for the same kind of system and processor. Otherwise see [From a Mac to Linux](#from-a-mac-to-linux).

1. Stop Zorro on the old host, back up, and **leave it stopped**. Two running copies would both act for you.
2. Copy the folder, for example `rsync -a ~/zorro-backup-1 newhost:`.
3. On the new host, install the same version of Zorro with `npm ci`. Do not start it.
4. Restore:

   ```sh
   npm run restore -- --from ~/zorro-backup-1 --digest DIGEST
   ```

5. Check the addresses and paths in `config.yaml`, `app.env` and `backend.env`, and the Chromium path if you use the browser. Go through [Before the first start](#before-the-first-start). Then start Zorro.

These are not in the backup: the program itself, systemd units, the reverse proxy, the model server, variables set outside the home, and an action relay database that `ZORRO_ACTION_RELAY_DB` puts elsewhere.

### Between different kinds of system

Make a portable backup, as described next. If the old host is gone and a complete backup is all you have, restore that. Chats, memory, files and pending work are the same on every system. Browser logins may be lost, because Chromium can tie them to the old one. Correct the paths and addresses in `config.yaml` and the env files, and go through [Before the first start](#before-the-first-start).

### From a Mac to Linux

A portable backup leaves out what only works on the old host, the env files of Zorro's services and the logs. **It is not a complete backup.** Keep the old home, or a complete backup of it, until the new host works.

**It is not free of secrets either. Keep it private, and protect it as strictly as a complete backup.** It still has your chats and files, all of `zorro.sqlite`, with the secret part of every link to your Spaces and whatever earlier versions left in it, and any password or key in `config.yaml`, a chat or your own files, including `.env` files in the workspace. Nothing searches for secrets or removes them.

| Left out | What to do |
| --- | --- |
| `computer/`, except `downloads/` and `shots/` | Sign in again in Zorro's browser |
| `secrets.env`, `app.env`, `backend.env` and other `.env` files directly in the home | Write them again on the new host, with mode 0600 |
| `action-relay.sqlite` | The relay stays on the Mac, with its record of what it has done |
| A folder with a `PG_VERSION` file | Nothing. It is [an old memory database](#an-old-memory-database), which stays in the old home |
| The folder of a clip that was being made, `clips/ID-XXXXXX` | Nothing. The clip starts over from the library, if [ffmpeg](#clips-and-ffmpeg) is there |
| Logs, `render/`, unfinished uploads and other temporary files | Nothing |

Everything else moves: finished clips, which are in the library, anything else in `clips/`, chats, memory, tasks, deadlines, schedules, approvals, files with their trash and versions, attachments that are not sent yet, `config.yaml`, `IDENTITY.md`, `SOUL.md`, an older `persona.md` and `preferences.json`.

1. On the Mac, check the pending tasks and schedules, `/approvals`, `/renders` and `/clips`, and settle what should not go on elsewhere. Do this before the backup: the new host shows them only once it has started. Pending work moves with the database and **goes on when Zorro first starts on the new host**. A picture that is being made at that moment is not carried over, and a waiting action that needs a Mac app cannot run on Linux.
2. Stop Zorro and the action relay, and leave Zorro stopped.
3. Make the backup:

   ```sh
   npm run backup -- --portable --output ~/zorro-portable-1
   ```

   It lists what it left out and prints a digest. The backup is not encrypted and contains secrets.

4. Copy the folder over an encrypted connection. On the new host, install the same version of Zorro with `npm ci`, and do not start it.
5. Restore. This checks every file and refuses a complete backup:

   ```sh
   npm run restore -- --portable --from ~/zorro-portable-1 --digest DIGEST
   ```

6. The command names the settings in `config.yaml` with a path or a local address, such as `plugins.computer.executable` or the model server. Change those that differ here, and install what they name.
7. Write `secrets.env` again, and `app.env` and `backend.env` if you use them. Leave the two `ZORRO_PAGES_` lines out of `app.env` for now, and go through [Before the first start](#before-the-first-start).
8. Be sure that step 1 was done and that Zorro on the Mac is still stopped. If pending work should not go on after all, settle it on the Mac and begin again with a new backup. Then start Zorro here. If the action relay stays on the Mac, start it there again.

## Restore over an existing home

A restore only writes to a new or empty folder. To go back to a backup on the same host, stop Zorro as above and add `--replace`:

```sh
npm run restore -- --from ~/zorro-backup-1 --digest DIGEST --replace
```

The current home is not deleted. It is renamed to `~/.zorro.before-restore-TIME`, and the command prints the name. Delete it yourself once you are satisfied. Use `--home FOLDER` to restore somewhere else, for example to look at an old state.

The files are copied, checked against the manifest and tested with SQLite's integrity check in a folder next to the home. Only then do they take its place, so the disk needs room for a second copy. If anything fails, the current home stays as it was. If the computer stops at the exact moment of the exchange, the home can be missing: rename the `.before-restore-…` folder back. A leftover `.restore-…` folder is safe to delete.

Zorro cannot start on the old home during all this, and a second restore over it is refused.

Everything restored is readable only by you: folders get mode 0700, and files lose all access for group and others.

Before you start Zorro on the restored home, go through the next section. It matters most here, because an older state comes back on a host that may still be open to the internet.

## Before the first start

This is for every restore, on the same host or another one.

### Links to Spaces that you ended

**A restore can bring back links that you ended.** A backup has the links as they were when it was made. If you ended or replaced one later, or deleted its Space, the old address works again and shows the old page:

- A public page is open to anyone who still has its address, without signing in.
- A published snapshot opens again too, but only for someone who is signed in to Zorro.

The reverse holds as well: links made after the backup are gone. Zorro cannot tell which links were ended later, so look at them yourself **before the public port is reachable**:

1. Before you start Zorro, take `ZORRO_PAGES_ORIGIN` and `ZORRO_PAGES_PORT` out of `app.env`, and out of any other place that sets them for the app. A complete backup brings `app.env` back with them. Also take the pages site out of the proxy. Leave `publicOrigin` in `config.yaml`.
2. Start Zorro and open each Space at `/spaces`. Use **End public page** for every page that should not be public, and **Revoke** for snapshots you no longer want. If you are not sure, end it: publishing it again makes a new address.
3. Review this host as if public pages were new on it, also if they worked on the old one: the host name, the proxy with its logs and cache, and the firewall. Follow [Public pages](pages.md) from the start. Be sure that the old host no longer answers for that name.
4. Only then put both lines and the proxy site back, restart the app, and do the [checks](pages.md#check-it). Open an address that you ended, too. It must give 404.

Restoring the same or another backup later undoes this, so do it again then.

### Clips and ffmpeg

ffmpeg is not in a backup. If you use `clips`, install a build with libx264 and aac on the new host and correct `plugins.clips.ffmpeg`, which is an absolute path. `/clips` says what is missing. `chat.media` needs ffmpeg as well, if you set it up.

Finished clips are in the library and play without it. A clip that was still open starts over when Zorro starts. Without a working ffmpeg it fails, and you can restart it at `/clips` later.

### Speech on a Mac and on Linux

- `engine: mac` uses the `say` command and a local Whisper that needs Apple silicon, so it **does not work on Linux**. Use your own Friday voice service there, or remove the `speech` section. On another Mac, install the Python package and the model again and correct `python` and `model`. See the [speech README](../plugins/speech/README.md).
- With Friday, a `url` on `127.0.0.1` means the new host. Forward the port again or change the address, and put the token back in `secrets.env`.
- Voices differ between the two engines, so choose one again.
- **While the server has no speech service, the choice "Automatic" uses the browser's speech**, which may send the sound to the browser's maker. This is also so on Linux with `engine: mac` left in place. Choose "Your own speech service" in each browser if that must not happen. See [Voice](../docs/voice.md#which-one-is-used).

## Limits

The checks see SQLite locks and the open files of your own user. They cannot stop a program that starts during the copy and is not Zorro, although a change to a copied file is noticed. Do not run the commands as root or start Zorro until they finish.

A restore to a new or empty folder has nothing to lock. If something appears in that folder meanwhile, the restore fails and leaves it alone.

A portable backup goes by names, and gives no guarantee that credentials are removed. An old memory database without its `PG_VERSION` file is not recognized and would be copied, so read the list of what was left out. File names that differ only in case or in the form of an accent are different files on Linux, though a Mac may treat them as one.
