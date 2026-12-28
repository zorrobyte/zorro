# Start over with an empty Zorro

A reset gives you a Zorro without chats, memory, files or tasks, and with your settings and keys. It is a command for the computer that runs the backend. There is no button or address for it in the app.

**A reset deletes nothing.** The whole home is renamed to a folder next to it, which only you can open. You delete that folder yourself when you are sure.

**The old folder is not a backup.** It is on the same disk and has no digest to check it with. If you need a backup, [make one](recovery.md#back-up) first.

**A reset does not uninstall Zorro.** The program, its services, the proxy and the desktop and phone apps stay as they are.

It works offline on Linux and macOS. It needs Node 24, and on Linux the `flock` command of util-linux.

## Reset

Run the commands in the project folder, the one with `package.json`. The examples use `/home/me/.zorro`. Always write the full path of your own home. There is no default, so that no home is reset by mistake.

1. See what would happen. This writes nothing:

   ```sh
   node scripts/reset.ts --home /home/me/.zorro
   ```

   It lists everything in the home, what would be copied to the new one, and the text to confirm with. `ZORRO_HOME` can name the home instead of `--home`. If both are set, they must be the same.

2. Settle pending approvals and tasks if they matter. The new home does not know them.
3. Stop the backend, the app and the action relay, as the user that runs Zorro. On Linux:

   ```sh
   systemctl --user stop zorro-app zorro-backend
   ```

   With launch agents on a Mac, use `launchctl bootout` as in [README.md](README.md#macos-launchd), because a killed service starts again by itself. Otherwise, end each program with Ctrl+C.

4. Reset. The text after `--confirm` must match exactly, with the path:

   ```sh
   node scripts/reset.ts --home /home/me/.zorro --confirm "reset /home/me/.zorro"
   ```

5. Write down the folder it prints, then start Zorro again.

## Where everything goes

| Folder | Contents |
| --- | --- |
| `/home/me/.zorro.before-reset-TIME` | The whole old home: chats, memory, files, browser logins, settings, keys, logs and everything else. TIME is the time of the reset in UTC |
| `/home/me/.zorro` | A new home with copies of the files below, if you had them |

| Copied to the new home | Why |
| --- | --- |
| `config.yaml` | Models, port and plugin settings. Without it Zorro would start with a placeholder model |
| `secrets.env` | Model key, Composio key and other tokens |
| `app.env` | The address and your access key. Without it you could not sign in from other devices |
| `backend.env` | Settings of the backend service |

They are copied as they are, with mode 0600, and never printed. **A reset does not replace a key.** If a key may be known to someone else, change it before you start Zorro again.

Everything else starts empty, because it is data or may hold some: `zorro.sqlite` with chats, tasks, schedules, approvals and the choices made in the app, `memory/`, `MEMORY.md`, `USER.md`, the files in `workspace/`, `library/`, `media/` and `spaces/`, the browser's logins, `IDENTITY.md`, `SOUL.md`, `preferences.json`, and the relay's record. Links to Spaces stop working. To keep your assistant's name and persona, copy `IDENTITY.md` and `SOUL.md` from the old folder before the first start.

## Undo

Stop Zorro, move the new home away and rename the old one back:

```sh
mv /home/me/.zorro /home/me/.zorro.unwanted
mv /home/me/.zorro.before-reset-TIME /home/me/.zorro
```

What happened in the new home in the meantime stays in the folder you moved away.

## Delete the old data

The old folder is not encrypted and has all your data and keys. Until you delete it, a reset frees no disk space and removes no data from the computer. Look at it first, and then delete exactly that folder, for example in your file manager. Backups are separate and stay too.

## What is refused

- A path that is relative, has `..` or a slash at the end, or goes through a link. On a Mac, `/tmp` and `/var` are links, too.
- `/`, your home folder or a folder that contains it, and the Zorro program's own folder with everything in and above it.
- A folder without both `config.yaml` and `zorro.sqlite` as regular files. A home that Zorro has never started on has nothing to reset.
- A folder with `.git`, `package.json` or `manifest.sha256` in it, the inside of a backup, and a home that a reset or restore put aside.
- A home that belongs to another user, that Zorro runs on, or in which a process of yours has a file open. If a process is named, see [recovery.md](recovery.md#an-old-memory-database).
- A settings file or database directly in the home that is a link. Links deeper in the home move as links, and what they point to is not touched.

## If it fails

The new home is prepared next to the old one, and then two renames exchange them. If the second one fails, the first is undone. If that is not possible either, the message says where your whole home is.

If the computer stops at the exact moment of the exchange, the home can be missing. **Do not start Zorro then**, because it would create an empty home. Rename the `.before-reset-…` folder back first.

A leftover folder ending in `.reset-` and six characters is an unfinished new home. It has copies of your keys and is safe to delete.

## Limits

- **Only this home is reset.** Accounts connected in Composio, data at your model provider, an action relay database elsewhere, systemd's journal, and the browsers and apps you use Zorro with keep what they have. Remove connected accounts in Composio itself.
- `plugins.connections.userId` stays in `config.yaml`, so accounts that are connected in Composio can be used again after the reset.
- The checks see Zorro's lock, SQLite's locks and the open files of your own user. They cannot stop another program that starts during the reset. Do not run it as root.
- The dry run does not check whether Zorro is running, because that would write to the home.
- Even if the reset then fails, the old home can have mode 0700 and a `zorro.lock` file that it did not have before, and SQLite may have folded its `-wal` files into the databases. No content is lost by this.
- A home that is a mount point of its own cannot be renamed. The reset fails and changes nothing else.
