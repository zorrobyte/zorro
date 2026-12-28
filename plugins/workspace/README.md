# Workspace

A folder of ordinary files that the owner and Zorro share. It lives at `~/.zorro/workspace` (or `workspace` under `ZORRO_HOME`), and the owner manages it at `/workspace`: upload, download, open, edit text, make folders, move, trash, restore, and bring back earlier versions. Any other program can use the same files.

Zorro gets `workspace_list`, `workspace_read`, `workspace_write`, `workspace_move` and `workspace_trash`. It cannot delete anything for good.

## Files

- Paths are relative to the workspace. Absolute paths, `..`, backslashes and control characters are refused. Links and special files are listed but never followed, opened or moved.
- A write goes to a private temporary file and then takes the place of the old one in a single step, so a reader never sees half a file. Moving, restoring and creating never replace anything.
- Replacing a file through Zorro or the page keeps the old content: up to 20 versions per path and 1 GiB overall, oldest dropped first. Changes made by other programs or by commands are not versioned.
- Trashed items stay until the owner deletes them. Restoring uses a new name if the old place is taken. Deleting for good also removes the earlier versions, unless the path is in use again or something else in the trash came from it.
- Files can be at most 100 MB. History keeps the last 500 changes. Names of deleted files can remain in database records and backups.

The hidden folder `.zorro` inside the workspace holds the trash, versions and unfinished uploads. Leave it alone, and back it up together with `zorro.sqlite`, which holds the records that go with it. On start, versions without a record are removed, and trashed items without one are listed as "Recovered".

Path checks protect against bad paths and planted links. They cannot stop another program running as the same user from swapping folders at the exact moment of a change.

## Commands: off by default, and NOT a sandbox

Zorro can ask to run shell commands only if you switch this on and restart:

```yaml
plugins:
  workspace:
    commands: { enabled: true, timeoutSeconds: 60 }
```

**This is not a sandbox.** An approved command runs as your ordinary system user. It starts in the workspace folder, but it can read, change and send anything that user can, including `~/.zorro/secrets.env` and files elsewhere on the computer. Approve only what you understand.

- Every command needs its own approval on the page. Exactly the text shown is what runs. There are no standing permissions, and requests expire after 24 hours.
- Commands run one at a time with `/bin/sh`, without input. When a command ends, reaches its time limit (1 to 600 seconds) or is stopped, its process group is killed. A process that deliberately leaves the group can survive.
- The shell also limits CPU time and the size of any one file. Memory, disk use, network and the number of processes are not limited. The last 16 KiB of output is kept.
- The environment is built from scratch, so keys in Zorro's own environment are not passed on: a fixed `PATH`, `HOME` set to the workspace, `TMPDIR`, `LANG` and `TERM`.
- A restart cancels approved commands that have not finished. They are marked as interrupted and need a new request.
- Commands do not run as root or on Windows.
