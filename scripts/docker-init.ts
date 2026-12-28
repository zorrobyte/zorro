/** Prepare a new private Compose installation without touching a native Zorro home or starting anything. */
import { randomBytes } from "node:crypto";
import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

export interface DockerInit {
  home: string;
  origin: string;
  modelUrl: string;
  model: string;
  owner: string;
  timezone: string;
  publishPort: number;
  uid: number;
  gid: number;
  computer?: boolean;
}

function checkedUrl(value: string, label: string) {
  if (!URL.canParse(value)) throw Error(`Invalid ${label}.`);
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw Error(`${label} must be HTTP(S), without credentials, query or fragment.`);
  return url;
}
function checkedText(value: string, label: string) {
  if (!value.trim() || /[\p{C}]/u.test(value)) throw Error(`Invalid ${label}.`);
  return value;
}
function envValue(value: string) {
  // Compose's single-quoted dotenv values are literal, including dollar signs. Refuse ambiguous paths.
  if (/[\p{C}'\\]/u.test(value)) throw Error("Choose a setup path without quotes, backslashes or newlines.");
  return `'${value}'`;
}
type Result = { home: string; created: boolean };
export async function prepareDocker(options: DockerInit): Promise<Result> {
  const origin = checkedUrl(options.origin, "origin");
  if (origin.protocol !== "https:" || options.origin !== origin.origin)
    throw Error("Give an exact HTTPS origin, such as https://zorro.example.com.");
  const modelUrl = checkedUrl(options.modelUrl, "model URL");
  checkedText(options.model, "model id");
  checkedText(options.owner, "owner");
  // Validate the timezone rather than silently falling back to the container's timezone.
  new Intl.DateTimeFormat("en", { timeZone: options.timezone });
  if (!Number.isInteger(options.publishPort) || options.publishPort < 1024 || options.publishPort > 65535)
    throw Error("Choose a host port from 1024 through 65535.");
  if (
    !Number.isSafeInteger(options.uid) ||
    options.uid <= 0 ||
    !Number.isSafeInteger(options.gid) ||
    options.gid < 0
  )
    throw Error("Run setup as an ordinary user, not root.");
  const wanted = resolve(options.home);
  const home = join(await realpath(dirname(wanted)), basename(wanted));
  const data = join(home, "data");
  const env = [
    `ZORRO_DATA_DIR=${envValue(data)}`,
    `ZORRO_UID=${options.uid}`,
    `ZORRO_GID=${options.gid}`,
    `ZORRO_ORIGIN=${envValue(origin.origin)}`,
    `ZORRO_PUBLISH_PORT=${options.publishPort}`,
    `ZORRO_ACCESS_KEY=${randomBytes(32).toString("hex")}`,
    ...(options.computer
      ? [
          `ZORRO_COMPUTER_WORK_DIR=${envValue(join(home, "computer", "work"))}`,
          `ZORRO_COMPUTER_RPC_DIR=${envValue(join(home, "computer", "rpc"))}`,
          `ZORRO_COMPUTER_KEY=${randomBytes(32).toString("hex")}`,
        ]
      : []),
    "",
  ].join("\n");
  // JSON string literals are valid quoted YAML scalars. Keep this bootstrap dependency-free so
  // a fresh checkout or release can prepare Docker before npm ci.
  const config = [
    `owner: ${JSON.stringify(options.owner)}`,
    `timezone: ${JSON.stringify(options.timezone)}`,
    "port: 7800",
    `model: ${JSON.stringify(`local/${options.model}`)}`,
    "thinking: low",
    "",
    "providers:",
    "  local:",
    `    baseUrl: ${JSON.stringify(modelUrl.href.replace(/\/$/, ""))}`,
    "    key: ZORRO_MODEL_KEY",
    "    models:",
    `      - { id: ${JSON.stringify(options.model)}, context: 131072 }`,
    "",
    "plugins:",
    "  memory: {}",
    "  proactive: { settings: { enabled: false } }",
    ...(options.computer
      ? ["  workspace: { commands: { enabled: true, isolation: computer, timeoutSeconds: 60 } }"]
      : []),
    "",
  ].join("\n");
  try {
    await mkdir(home, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const known = await lstat(home);
    if (!known.isDirectory() || known.isSymbolicLink()) throw Error("Setup path must be a real directory.");
    // Never fill or overwrite an existing directory. It may be a native or partially created home.
    return { home, created: false };
  }
  await mkdir(data, { mode: 0o700 });
  if (options.computer) {
    await mkdir(join(home, "computer"), { mode: 0o700 });
    for (const name of ["work", "rpc"]) await mkdir(join(home, "computer", name), { mode: 0o700 });
  }
  await writeFile(join(data, "config.yaml"), config, { flag: "wx", mode: 0o600 });
  await writeFile(join(data, "secrets.env"), "ZORRO_MODEL_KEY=replace-me\n", { flag: "wx", mode: 0o600 });
  await writeFile(join(home, "compose.env"), env, { flag: "wx", mode: 0o600 });
  return { home, created: true };
}
async function main() {
  const { values } = parseArgs({
    options: {
      home: { type: "string", default: join(homedir(), ".zorro-docker") },
      origin: { type: "string" },
      "model-url": { type: "string" },
      model: { type: "string" },
      owner: { type: "string", default: "Owner" },
      timezone: { type: "string", default: Intl.DateTimeFormat().resolvedOptions().timeZone },
      port: { type: "string", default: "7802" },
      computer: { type: "boolean", default: false },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log(
      "Usage: node scripts/docker-init.ts --origin https://zorro.example.com --model-url http://model-host:8000/v1 --model model-id [--home <new-private-directory>] [--owner <name>] [--timezone <zone>] [--port 7802] [--computer]",
    );
    return;
  }
  if (!values.origin || !values["model-url"] || !values.model)
    throw Error("Supply --origin, --model-url and --model. Use --help.");
  const result = await prepareDocker({
    home: values.home!,
    origin: values.origin,
    modelUrl: values["model-url"],
    model: values.model,
    owner: values.owner!,
    timezone: values.timezone!,
    publishPort: Number(values.port),
    uid: process.getuid?.() ?? 0,
    gid: process.getgid?.() ?? 0,
    computer: values.computer,
  });
  if (result.created) {
    console.log(
      `Created private Docker setup at ${result.home}. Edit data/secrets.env with your model key, review config.yaml, then follow deploy/docker.md. No services started.`,
    );
  } else {
    console.log(
      `Directory already exists: ${result.home}. Nothing changed. Use the existing configuration or choose a new directory.`,
    );
  }
}
if (
  process.argv[1] &&
  import.meta.url ===
    pathToFileURL(await realpath(process.argv[1]).catch(() => resolve(process.argv[1]!))).href
)
  await main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Docker setup failed.");
    process.exitCode = 1;
  });
