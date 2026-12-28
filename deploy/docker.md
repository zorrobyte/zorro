# Docker Compose deployment

Zorro's container deployment has a core, authenticated web gateway, and an optional dedicated offline terminal computer. The base two-service package still works unchanged; native deployment is documented in [Running Zorro as a service](README.md). For an isolated shell, use the separate computer overlay below rather than running local commands in core. Browser execution is not yet part of the isolated computer.

## Prepare

Install Docker Engine or Docker Desktop with Compose v2, Node 24 or later for the setup script, and arrange an HTTPS endpoint (a private tailnet reverse proxy or your own Caddy). Choose a model server reachable **from the container**. A service on the Docker host must listen on an address accessible to Docker, not just its loopback. The alias `host.docker.internal` is provided for the host; do not expose a model server without its own access controls.

From the source or an unpacked release:

```sh
node scripts/docker-init.ts \
  --origin https://zorro.example.com \
  --model-url http://host.docker.internal:8000/v1 \
  --model your-model-id
```

This creates a new private `~/.zorro-docker/` with `compose.env`, `data/config.yaml` and `data/secrets.env`. It generates a random gateway key, uses your numeric user/group IDs, and refuses to overwrite an existing directory, including a native home. No Docker or existing Zorro process is started. Use `--home` to select another new directory, `--port` to choose a different host port (especially if native Zorro is already running), and `--help` for more options. If running multiple Compose installations, give each a different `--project-name` as well. Edit the model configuration and put your actual model key in `data/secrets.env`; never put it on the setup command line. A local model server that needs no key can use a dummy value. Proactive work starts disabled in this fresh configuration; enable it when ready.

## Start

Run from the project root. Keep the data outside the repository, and never copy the environment file into an image or commit it.

```sh
docker compose --env-file ~/.zorro-docker/compose.env -f deploy/compose.yaml build core
docker compose --env-file ~/.zorro-docker/compose.env -f deploy/compose.yaml up -d
docker compose --env-file ~/.zorro-docker/compose.env -f deploy/compose.yaml ps
```

The core keeps its API on loopback inside the container's network namespace. The app shares that namespace but has no data volume or model secrets. The only published port is the gateway at host `127.0.0.1:7802` (or your chosen host port). The gateway's non-loopback container listener refuses to start without a valid HTTPS origin and a gateway key. It serves a sign-in page only under the configured origin. Configure your HTTPS proxy to forward the exact original Host to the published loopback app port. Do **not** publish port 7800, expose Docker's socket, change the host bind to all interfaces, or use unencrypted HTTP access. If using Caddy on the Docker host, adapt [Caddyfile.example](Caddyfile.example) to your origin and published port.

Read the gateway access key from `compose.env` privately and sign in at your HTTPS address. The health checks report core responsiveness and gateway sign-in reachability, not model or connector availability. The usual /status checks remain available after sign-in.

## Optional dedicated computer

For a new installation that should have its own computer, add `--computer` to the setup command above. This creates private `computer/work/` and `computer/rpc/` directories, generates a separate random computer key, and configures the workspace plugin's commands to use `isolation: computer`. Every exact command still requires approval. No other keys or state are copied to the computer.

Use **both** Compose files for all build, up, status, logs, down and upgrade operations:

```sh
docker compose --env-file ~/.zorro-docker/compose.env -f deploy/compose.yaml -f deploy/compose.computer.yaml build core
docker compose --env-file ~/.zorro-docker/compose.env -f deploy/compose.yaml -f deploy/compose.computer.yaml up -d
docker compose --env-file ~/.zorro-docker/compose.env -f deploy/compose.yaml -f deploy/compose.computer.yaml ps
```

The computer shares the same application image but has its own persistent working directory and private Unix socket. It runs as a non-root user with a read-only image, no network, no host or core data mounts, no Docker socket, no added capabilities, and CPU/memory/process limits. Core mounts only the RPC directory read-only, not the computer's files. The gateway has neither mount nor computer credential. The two endpoints (health and one exact shell command) authenticate both requests and responses with a separate installation key; dropped or unconfirmed runs are never retried or run locally instead. Each run ID is claimed before execution and duplicate IDs are refused, including after a computer restart. Rotating the computer key or changing its command limit invalidates pending approvals when core restarts.

The usual workspace approval page and unified approval inbox identify the dedicated target. Ask Zorro to use the computer; it starts a new noninteractive shell in `/work`. Use approved commands to create, inspect and modify its files. These files are not the shared workspace at `/workspace` in the app; direct file transfer and remote browser are future work. No external network requests, package installs from the internet, or host SSH can run from this offline shell. For owner-approved host access use the separate [Machines plugin](../plugins/machines/README.md), with explicitly configured targets. Do not add general host mounts, network access, or host credentials to the worker.

The isolation boundary is the container, not each command inside it: an approved shell can change all computer files and interfere with its worker. Keep only working material there. Ordinary command process groups are killed at exit, stop or timeout, but a deliberately detached process can remain inside the computer until the container is recreated. Restart the computer to clear its processes; inspect its files before retrying an interrupted command. Total persistent disk use is not quota-limited by the overlay; configure a host filesystem quota if needed. Back up the stopped `computer/work/` directory and claims under `computer/rpc/claims/` separately from core, excluding stale socket files. If you recreate or replace the computer's data, generate a new independent key in the private environment file and restart both core and computer before approving further commands.

For an existing two-service setup, do not rerun the initializer over the data. Either use a new private home or, with services stopped, create fresh private work and RPC directories, add their absolute paths and a new independent 64-hex-character random key to `compose.env` as `ZORRO_COMPUTER_WORK_DIR`, `ZORRO_COMPUTER_RPC_DIR`, and `ZORRO_COMPUTER_KEY`, and set `plugins.workspace.commands: { enabled: true, isolation: computer, timeoutSeconds: 60 }` in `data/config.yaml` (the dotted path denotes YAML nesting, not a literal key). Then use both Compose files. Retain a backup before changing settings.

## Operations

Use the same Compose invocation with:

| Command | Purpose |
| --- | --- |
| `ps` | Status and health |
| `logs -f` | Logs |
| `restart app` | Restart the gateway; the backend stays alive |
| `down` | Stop the services, preserving the private bind-mounted data |
| `down`, `build core`, then `up -d` | Recreate both services together from a new source/release |

The core and gateway must run the same image version. Stop all services before copying or restoring `data/`. Use the existing [backup and restore commands](../README.md#backup-and-restore) with the Docker data directory, or back up the stopped data directory and its private `compose.env`. These files contain sensitive state. Retain the previous verified release or image tag and the corresponding stopped backup before upgrading; a rollback must account for possible data-schema changes. Never overwrite the existing native home or schedule the same jobs in two active instances.

## Boundaries and limitations

The image is built as non-root, and the services run as your ordinary numeric UID/GID with read-only root filesystems, dropped capabilities and no host container socket. Only core mounts the explicitly chosen private data directory. The base deployment by itself does not isolate commands or browser execution from core. Use the explicit computer overlay for isolated terminal execution. Remote browser, host SSH provisioning and device-specific access require separate configuration and are not auto-enabled. Native installations remain useful for host-specific hardware and Apple integrations. Model inference is separate from this Compose package; no GPU driver changes are required.

A Docker build and live deployment require a Docker Engine. The included tests cover setup, configuration, image/Compose constraints and authenticated gateway behavior using isolated Node fixtures. A release still needs a real Docker smoke test before claiming container runtime compatibility.

## Verification of the initial package

The initial implementation was checked with the actual Docker Compose configuration resolver on Fedora (the Docker Engine was not running), and the same image built and ran as two disposable rootless Podman containers there. The smoke test verified backend health, gateway sign-in, refusal of wrong-host and unauthenticated requests, authenticated forwarding, the single loopback-published gateway port, no gateway data mount, and data persistence after removing and recreating both containers. No live Zorro instance was changed. Docker Engine/Compose end-to-end startup remains a separate validation step.


The optional computer overlay was also resolved by Docker Compose and exercised in a disposable three-container rootless Podman installation on Fedora. The smoke test checked authenticated core-to-computer execution, wrong-key rejection, no core or gateway credential/data mounts in the worker, no network route, read-only socket directory in core, persistence after worker recreation, duplicate-run rejection across restart, and failure without local fallback when the worker was removed. No Docker Engine or live installation was started. Browser isolation and direct file transfer remain separate work.
