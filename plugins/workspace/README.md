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

Path checks protect against bad paths and planted links. They cannot stop another program running as the same user from swapping folders at the exact moment of a change. A sandboxed command could try the same, so files cannot be listed, opened or changed through Zorro while one runs.

## Commands: off by default

Zorro can ask to run shell commands only if you switch this on and restart:

```yaml
plugins:
  workspace:
    commands: { enabled: true, isolation: bubblewrap, timeoutSeconds: 60 }
```

| `isolation` | What an approved command can reach |
| --- | --- |
| `bubblewrap` | Linux only. The workspace, and the installed programs read-only |
| `computer` | Separate offline Linux computer using the optional Compose overlay; its own persistent files, not the shared workspace |
| `none` | **Everything your user can.** Also what you get when the setting is left out |

In all modes:

- Every command needs its own approval on the page. Exactly the text shown is what runs. There are no standing permissions, and requests expire after 24 hours. Asking for the same command with the same reason while it waits does not add a second request.
- An approval is used once. A second click is refused, and nothing is repeated after a restart: commands that were approved or running are marked as interrupted and need a new request. So are waiting requests when the isolation was changed.
- Commands run one at a time with `/bin/sh`, without input, each in a new shell. Their process group is stopped at the time limit (1 to 600 seconds).
- The shell also limits CPU time per process and the size of any one file. Native modes do not impose memory or total process limits; the dedicated computer has container resource limits. Total disk use is not limited. The last 16 KiB of output is kept.
- The environment is built from scratch, so keys in Zorro's own environment are not passed on: a fixed `PATH`, `HOME` set to the workspace, `TMPDIR`, `LANG` and `TERM`.
- Commands do not run as root or on Windows.

### `none`: NOT a sandbox

An approved command runs as your ordinary system user. It starts in the workspace folder, but it can read, change and send anything that user can, including `~/.zorro/secrets.env` and files elsewhere on the computer. Approve only what you understand. This is the only local command mode on a Mac.

When a command ends, its process group is killed. A process that deliberately leaves the group can survive.

### `bubblewrap`: a sandbox on Linux

Install the `bubblewrap` package of your distribution. Zorro uses `/usr/bin/bwrap`, without root, and nothing else has to be installed. A command then has:

- the workspace at `/workspace`, which it can read, change and delete. The reserved folder `.zorro` appears empty and read-only.
- `/usr` and the system's program and library folders, read-only, with three entries of `/etc`: `alternatives`, `ld.so.cache` and `localtime`. Do not keep secrets in `/usr`.
- its own empty `/tmp`, `/proc` and a minimal `/dev`. There is no graphics card.
- no network, not even to this computer, so it cannot reach Zorro, local models or cloud metadata addresses.
- none of your home folder, Zorro's home, its database or its keys.

All its processes end with it, also those that left the process group, and also when Zorro itself is killed.

If the sandbox cannot be set up, **nothing runs**. Zorro never falls back to `none`. It tries the sandbox at start, at each request and at each approval; the page says when it does not work, the log says why, and a waiting request keeps waiting. Common reasons:

- `bwrap` is not installed, or this is not Linux.
- The system does not let ordinary users create user namespaces. Ubuntu 23.10 and later need an AppArmor profile that allows it for `bwrap`. Prefer that over switching the restriction off for all programs.
- Only a setuid `bwrap` is offered. It cannot work in a service with `NoNewPrivileges=yes`.
- Zorro's home is under `/usr`, or the system keeps its programs elsewhere, as NixOS does.

What it does not do:

- It protects the rest of the computer, not the workspace. Changes by a command have no earlier versions.
- What a command leaves behind is untrusted. A script, a Git hook or a link it made does its work outside the sandbox if you or another program run or follow it there.
- The kernel is shared, so a flaw in it could be a way out. A command can also use up memory, processes or disk space; limits on the service, such as `MemoryMax=` and `TasksMax=` in systemd, contain the first two.


### `computer`: separate, offline Linux terminal

Use the [Docker computer overlay](../../deploy/docker.md#optional-dedicated-computer). This mode is explicitly selected, not a fallback. It runs commands in a different container; the ordinary shared workspace and Zorro's data are never mounted into it. Files in the computer's own `/work` persist across container restarts. Inspect and modify them through approved shell commands; a direct upload/download interface and remote browser are not included yet.

The request and response use a private authenticated Unix socket; the computer cannot reach the network. Approval stays in the core and is tied to the configured computer identity and time limit. If either changes before execution, a new approval is needed. A failed connection leaves completion uncertain if a command might have started. Commands are not retried or executed on the core. A durable claim on the worker also rejects duplicate run IDs.

Commands may change or delete anything in the computer's own working directory and may interfere with or leave processes running inside that container. It is not an isolation boundary between individual commands. Do not put core, host or connector credentials there. The kernel is shared with the host, and persistent disk consumption needs separate quota management.
