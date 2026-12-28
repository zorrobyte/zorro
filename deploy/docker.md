# Docker Compose deployment

This is the initial container deployment for Zorro's core and authenticated web gateway. It uses one image and two containers, and retains the native deployment documented in [Running Zorro as a service](README.md). A separate computer container for browser and shell execution is a future backend, not part of this package. Leave the computer and local workspace-command plugins off if you want to keep execution isolated from the core.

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

## Operations

Use the same Compose invocation with:

| Command | Purpose |
| --- | --- |
| `ps` | Status and health |
| `logs -f` | Logs |
| `restart app` | Restart the gateway; the backend stays alive |
| `down` | Stop both containers, preserving the private bind-mounted data |
| `down`, `build core`, then `up -d` | Recreate both services together from a new source/release |

The core and gateway must run the same image version. Stop both before copying or restoring `data/`. Use the existing [backup and restore commands](../README.md#backup-and-restore) with the Docker data directory, or back up the stopped data directory and its private `compose.env`. These files contain sensitive state. Retain the previous verified release or image tag and the corresponding stopped backup before upgrading; a rollback must account for possible data-schema changes. Never overwrite the existing native home or schedule the same jobs in two active instances.

## Boundaries and limitations

The image is built as non-root, and the services run as your ordinary numeric UID/GID with read-only root filesystems, dropped capabilities and no host container socket. Only core mounts the explicitly chosen private data directory. This is **not** an isolated computer backend: commands enabled in core execute inside core, and a browser enabled there may share its trust boundary. Dedicated workspace/browser execution, host SSH provisioning and device-specific access need explicit separate configuration and are not auto-enabled here. Native installations remain useful for host-specific hardware and Apple integrations. Model inference is separate from this Compose package; no GPU driver changes are required.

A Docker build and live deployment require a Docker Engine. The included tests cover setup, configuration, image/Compose constraints and authenticated gateway behavior using isolated Node fixtures. A release still needs a real Docker smoke test before claiming container runtime compatibility.

## Verification of the initial package

The initial implementation was checked with the actual Docker Compose configuration resolver on Fedora (the Docker Engine was not running), and the same image built and ran as two disposable rootless Podman containers there. The smoke test verified backend health, gateway sign-in, refusal of wrong-host and unauthenticated requests, authenticated forwarding, the single loopback-published gateway port, no gateway data mount, and data persistence after removing and recreating both containers. No live Zorro instance was changed. Docker Engine/Compose end-to-end startup remains a separate validation step.
