# Machines

Machines lets the owner run an approved command on a specific computer from `/machines`. The plugin is off until the owner enables it in the backend configuration. It uses the backend's existing Pi Durable store for requests and history.

## Configure trusted machines

Give each machine a stable lowercase ID, a display label, a platform and a transport. For SSH, configure its direct DNS name or IP address, login account and optional port. Each machine can offer a catalog of exact commands with descriptions of their effects. One-off commands default to off.

```yaml
plugins:
  machines:
    enabled: true
    machines:
      - id: laptop
        label: MacBook
        platform: macos
        transport: ssh
        host: macbook.example.test
        user: operator
        knownHostsFile: /absolute/path/to/laptop_known_hosts
        commands:
          - id: uptime
            label: Show uptime
            command: /usr/bin/uptime
            consequences: Reads the machine's uptime and load averages.
      - id: tower-5090
        label: 5090 tower
        platform: windows
        transport: ssh
        host: 192.0.2.50
        user: operator
        port: 22
        knownHostsFile: /absolute/path/to/tower_5090_known_hosts
        commands:
          - id: display
            label: List display adapters
            command: Get-CimInstance Win32_VideoController | Select-Object Name
            consequences: Reads the names of the installed display adapters.
      - id: tower-4090
        label: 4090 tower
        platform: linux
        transport: ssh
        host: 192.0.2.40
        user: operator
        knownHostsFile: /absolute/path/to/tower_4090_known_hosts
        allowOneOff: true
        timeoutMs: 60000
      - id: nas
        label: NAS
        platform: linux
        transport: ssh
        host: 192.0.2.60
        user: operator
        knownHostsFile: /absolute/path/to/nas_known_hosts
        allowScheduled: true
        commands:
          - id: disk-space
            label: Show disk usage
            command: /bin/df -h
            consequences: Reads the mounted filesystems and available disk space.
```

The backend uses system OpenSSH with explicit host, port and user settings. Maintain host-specific SSH configuration for terminal use and copy the corresponding destination settings into Zorro. Zorro's SSH process reads its approved host keys from the configured file. Provision that file through your existing host-key verification process before making a request. Its default is the backend account's `~/.ssh/known_hosts`. A per-machine file limits approval invalidation to changes for that device. The optional `identityFile` is an absolute path on the backend. Use the backend account's existing noninteractive public-key authentication or a key available through its SSH agent.

For the host running Zorro, `transport: local` with matching `platform: macos` or `platform: linux` explicitly enables commands as the backend account. Omit SSH fields in that entry. Local commands run from Zorro's data directory using `/bin/sh`. The owner approves each local command in the same way as an SSH command. If the backend moves, update this profile and SSH access on the new host. Never commit private configuration or copy keys into this project.

POSIX SSH targets need a compatible login shell to invoke `/bin/sh -c`. Windows runs the exact text in a fresh, noninteractive Windows PowerShell process without a profile. For a command whose success depends on a native Windows program, use an explicit PowerShell exit code when you need the native program's failure reflected in the operation status. Output is decoded as UTF-8.

## Requests and results

Requests identify one machine and include one catalog entry or the full one-off command and its expected consequences. The approval shows the resolved command, the configured target including SSH port, and the consequences. The owner can approve once or deny. Pending requests expire after 24 hours, and an unused approval expires after one hour. A change to a machine's configured settings or trusted host-key file invalidates its earlier request before dispatch.

Each machine runs at most one approved command at a time. Other machines have independent queues. The default command timeout is 30 seconds and the maximum is five minutes. Named commands can specify a shorter `timeoutMs` within their machine's limit. The default output limit is 8,192 bytes, configurable per machine with `maxOutputBytes` up to 32,768 bytes. Standard output and standard error appear together in the owner interface. Recent results remain in the backend's run history.

An exit code confirms that the command process returned. A timed-out command, interrupted Zorro process, or an SSH client that cannot confirm the remote exit leaves the operation uncertain. Check the machine before requesting that command again. Confirmed and uncertain results both remain visible in the history. Machine reachability in the interface reflects prior command results.

The assistant can list configured machines, request approval and check a request's status. Scheduled jobs can propose a named command only on a machine with `allowScheduled: true`. They still require an owner decision. Keep credentials out of command text and output because the interface and durable history retain those fields.

## Interfaces

| Owner route | Role |
| --- | --- |
| `GET /machines/state` | Configured machines and bounded operation history, including output |
| `GET /machines/requests` | Status, timing and identity. Includes target, command and consequences only for pending requests. Excludes output and error text |
| `POST /machines/request` | Choose `machineId` and either `commandId` or both `command` and `consequences`. Supply a unique `requestId` to deduplicate retries for 24 hours |
| `POST /machines/decide` | Send the operation `id` and a `decision` of `approve` or `deny` |

The chat tools are `machines_list`, `machine_request` and `machine_status`. They never return captured command output. An operation links to `/machines#run-<id>`. The owner can also review pending requests at `/approvals` and see separate decision and result entries at `/activity`. Each machine retains up to 20 settled operations, with a global limit of 120, in addition to open operations.

Run `node --test tests/machines.test.ts tests/machines-ui.test.ts tests/activity-outcomes.test.ts` for transport, replay, machine controls and scheduled-action checks. Tests use synthetic machines and never contact your hosts.
