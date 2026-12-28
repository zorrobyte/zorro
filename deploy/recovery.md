# Backup, restore and moving to another host

A backup is a complete offline copy of Zorro Home (`~/.zorro`, or `ZORRO_HOME`): chats, files, memory, settings and secrets. It works on Linux and macOS and needs only Node 24.

**A backup is not encrypted and contains `secrets.env` and browser logins.** Keep it on an encrypted disk, and send it only over an encrypted connection. Things you asked Zorro to forget stay in older backups until you delete those.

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

The backup is refused if a database is open or another process of yours has a file in the home open. It is checked in full before it gets its final name. If it is interrupted, a folder ending in `.partial-…` can stay behind. It is safe to delete.

Links and special files are never followed. If the home has any, the backup lists them and stops. Remove them, or add `--skip-links` to leave them out. The backup records what was left out.

### If Hindsight is still running

Hindsight keeps its memory in a PostgreSQL that can outlive the backend. If the backup names a process that is still using the home, look at it with `ps -p PID`. If it is `postgres`, find its main process and ask it to shut down:

```sh
find ~/.zorro/hindsight -name postmaster.pid -exec head -n 1 {} \;
ps -p PID        # must be postgres
kill -INT PID
```

If the backup says PostgreSQL was not shut down cleanly and nothing is running, start Zorro, wait until memory works, and stop it again. Do not delete `postmaster.pid` by hand.

## Verify

```sh
npm run backup:verify -- ~/zorro-backup-1 --digest DIGEST
```

This reads every file and changes nothing. Without `--digest` it finds accidental damage, but not a backup that someone changed on purpose. Verify again after copying a backup.

## Move to another host

1. Stop Zorro on the old host, back up, and **leave it stopped**. Two running copies would both act for you.
2. Copy the folder, for example `rsync -a ~/zorro-backup-1 newhost:`.
3. On the new host, install the same version of Zorro with `npm ci`. Do not start it.
4. Restore:

   ```sh
   npm run restore -- --from ~/zorro-backup-1 --digest DIGEST
   ```

5. Check the addresses and paths in `config.yaml`, `app.env` and `backend.env`, and the Chromium path if you use the browser. Then start Zorro.

These are not in the backup: the program itself, systemd units, the reverse proxy, the model server, variables set outside the home, and an action relay database that `ZORRO_ACTION_RELAY_DB` puts elsewhere.

### Between different kinds of system

PostgreSQL files only work on the operating system and processor type that wrote them, for example not from a Mac to a Linux PC. If the backup has a `hindsight` folder from another kind of system, the restore stops. You can:

- move Hindsight's data with PostgreSQL's own `pg_dump` and `pg_restore`, or
- restore with `--any-platform`, then move the `hindsight` folder out of the restored home before the first start. Zorro then begins with an empty Hindsight memory. Chats, files and the rest are not affected.

Browser logins may also be lost between different systems, because Chromium can tie them to the old one.

## Restore over an existing home

A restore only writes to a new or empty folder. To go back to a backup on the same host, stop Zorro as above and add `--replace`:

```sh
npm run restore -- --from ~/zorro-backup-1 --digest DIGEST --replace
```

The current home is not deleted. It is renamed to `~/.zorro.before-restore-TIME`, and the command prints the name. Delete it yourself once you are satisfied. Use `--home FOLDER` to restore somewhere else, for example to look at an old state.

The files are copied, checked against the manifest and tested with SQLite's integrity check in a folder next to the home. Only then do they take its place, so the disk needs room for a second copy. If anything fails, the current home stays as it was. If the computer stops at the exact moment of the exchange, the home can be missing: rename the `.before-restore-…` folder back. A leftover `.restore-…` folder is safe to delete.

Everything restored is readable only by you: folders get mode 0700, and files lose all access for group and others.

## Limits

The checks see SQLite locks and the open files of your own user. They cannot stop a program that starts during the copy and is not Zorro, although a change to a copied file is noticed. Do not run the commands as root or start Zorro until they finish.
