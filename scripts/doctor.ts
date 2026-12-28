/**
 * Checks an installation before the first start, and finds out what is wrong with one later.
 *
 * It only looks. Nothing is created or changed in Zorro Home, no program is started, and no request leaves this machine
 * unless the operator asks for the model to be checked. Reports get pasted into chats and tickets, so they never quote a
 * key, a configured address, a path, an answer or anything the owner wrote.
 *
 * Whatever needs an installed package is imported late, so that this also runs before `npm ci`.
 */
import { accessSync, constants, existsSync, readFileSync, type Stats, statSync } from "node:fs";
import { statfs } from "node:fs/promises";
import { connect } from "node:net";
import { homedir, userInfo } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { parseArgs, parseEnv } from "node:util";
import { type Finding, memoryTarget, modelServer, probe, type Target } from "../plugins/status/health.ts";
import type { Config } from "../src/config.ts";
import { defaultHome, runAsProgram } from "./backup.ts";

/** `skip` is for what is off, not needed or not asked for. */
export type CheckState = "ok" | "warn" | "fail" | "skip";

export interface Check {
  id: string;
  state: CheckState;
  detail: string;
  /** What the operator can do about it. */
  action?: string;
}

export interface Diagnosis {
  format: "zorro-doctor";
  version: 1;
  generatedAt: string;
  /** The worst of the checks. */
  state: "ok" | "warn" | "fail";
  runtime: { node: string; platform: string; arch: string };
  /** Remote when the app has a ZORRO_ORIGIN. */
  mode: "local" | "remote";
  /** Where the parts listen on this machine. Absent without a usable configuration. */
  endpoints?: { backend: string; app: string };
  checks: Check[];
}

export interface DoctorOptions {
  home: string;
  /** Asks the model server for its list of models. */
  checkModel?: boolean;
  /** Has the model answer one fixed sentence, which can cost money. */
  smokeModel?: boolean;
  /** Milliseconds for each check, and for the answer of the model, which may have to be loaded first. */
  timeout?: number;
  smokeTimeout?: number;
  /** Tests bring their own. */
  node?: string;
  platform?: string;
}

type Env = Record<string, string | undefined>;

const ROOT = join(import.meta.dirname, "..");
const LOW_SPACE = 1024 ** 3;
const EXAMPLE_MODEL = "local/your-model-id";
const SECRET_FILES = ["secrets.env", "app.env", "backend.env"];
const PRIVATE_FILES = ["config.yaml", "preferences.json", "persona.md", "zorro.sqlite"];
/** Options of plugins.memory from when memory was a server of its own. */
const RETIRED_MEMORY_OPTIONS = ["port", "external"];
const SMOKE_PROMPT = "This is a connection test. Reply with the single word: ready";
const SMOKE_TOKENS = 256;

const check = (id: string, state: CheckState, detail: string, action?: string): Check => ({
  id,
  state,
  detail,
  ...(action ? { action } : {}),
});

/** What the status plugin's words for a part mean here. */
function judged(id: string, { state, detail }: Finding, action: string): Check {
  if (state === "healthy") return check(id, "ok", detail);
  if (state === "disabled") return check(id, "skip", detail);
  return check(id, state === "degraded" ? "warn" : "fail", detail, action);
}

const statOf = (path: string): Stats | undefined => {
  try {
    return statSync(path);
  } catch {
    return undefined;
  }
};

const allows = (path: string, mode: number) => {
  try {
    accessSync(path, mode);
    return true;
  } catch {
    return false;
  }
};

const openToOthers = (stats: Stats) => (stats.mode & 0o077) !== 0;
const isPort = (port: number) => Number.isInteger(port) && port >= 1 && port <= 65535;

/** The variables of a service's file. One that cannot be read is reported with the permissions. */
function readEnv(home: string, name: string): Env {
  const file = join(home, name);
  if (!statOf(file)?.isFile() || !allows(file, constants.R_OK)) return {};
  return parseEnv(readFileSync(file, "utf8"));
}

function checkRuntime(node: string, platform: string): Check[] {
  const major = Number.parseInt(node, 10);
  const install = "Install Node 24 or 26.";
  return [
    !(major >= 24)
      ? check("runtime", "fail", `Node ${node} is too old.`, install)
      : major === 24 || major === 26
        ? check("runtime", "ok", `Node ${node}.`)
        : check("runtime", "warn", `Node ${node} may work, but Zorro is meant for Node 24 and 26.`, install),
    platform === "darwin" || platform === "linux"
      ? check("system", "ok", platform === "darwin" ? "macOS." : "Linux.")
      : check("system", "fail", "Zorro runs on macOS and Linux only."),
    ...(process.getuid?.() === 0
      ? [
          check(
            "user",
            "warn",
            "This runs as root. Zorro needs no such rights, and its approved commands would have them too.",
            "Run Zorro and the doctor under your ordinary account.",
          ),
        ]
      : []),
  ];
}

/** Every package at the exact version that package.json names. */
function checkPackages(): Check {
  const read = (file: string) => JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  const { dependencies } = read(join(ROOT, "package.json")) as { dependencies: Record<string, string> };
  const wrong = Object.entries(dependencies).filter(([name, version]) => {
    try {
      return read(join(ROOT, "node_modules", name, "package.json")).version !== version;
    } catch {
      return true;
    }
  });
  return wrong.length
    ? check(
        "packages",
        "fail",
        `${wrong.length} of ${Object.keys(dependencies).length} packages are missing or have another version.`,
        "Run npm ci --omit=dev in the project folder, or npm ci if you also develop there.",
      )
    : check("packages", "ok", "Every package has the expected version.");
}

const onPath = (name: string, path: string) =>
  path
    .split(delimiter)
    .filter(Boolean)
    .map((folder) => join(folder, name))
    .some((file) => statOf(file)?.isFile() && allows(file, constants.X_OK));

/** Whether a program is found here and by the services, whose PATH is not the one of a terminal. */
function checkProgram(name: string, servicePath: string, install: string): Check {
  if (onPath(name, servicePath)) return check(name, "ok", `${name} is installed.`);
  return name === "node" || onPath(name, process.env.PATH ?? "")
    ? check(
        name,
        "warn",
        `${name} is installed, but not where the services from deploy/README.md look for it.`,
        "For systemd, set a full PATH= line in backend.env and app.env. For launchd, change PATH in the launch agents.",
      )
    : check(name, "fail", `${name} is not installed.`, install);
}

function checkHome(home: string): Check[] {
  const stats = statOf(home);
  if (!stats)
    return [
      check(
        "home",
        "fail",
        "Zorro Home does not exist. It was not created.",
        "Follow First start in README.md, or name another folder with --home.",
      ),
    ];
  if (!stats.isDirectory()) return [check("home", "fail", "Zorro Home is not a folder.")];
  if (stats.uid !== process.getuid?.())
    return [
      check(
        "home",
        "fail",
        "Zorro Home belongs to another user.",
        "Run this as the user that runs Zorro, or correct the owner.",
      ),
    ];
  if (!allows(home, constants.R_OK | constants.W_OK | constants.X_OK))
    return [check("home", "fail", "Zorro Home cannot be read and written.", "Run chmod 700 on it.")];

  const reachable = openToOthers(stats);
  const checks = [
    reachable
      ? check("home", "warn", "Other users can get into Zorro Home.", "Run chmod 700 on it.")
      : check("home", "ok", "Zorro Home is private."),
  ];
  // Behind a private folder only the files with keys matter: they are the ones that get copied around.
  for (const name of reachable ? [...SECRET_FILES, ...PRIVATE_FILES] : SECRET_FILES) {
    const file = statOf(join(home, name));
    if (!file) continue;
    if (!allows(join(home, name), constants.R_OK))
      checks.push(check(name, "fail", `${name} cannot be read.`, `Run chmod 600 on ${name}.`));
    else if (openToOthers(file))
      checks.push(
        check(
          name,
          reachable ? "fail" : "warn",
          reachable
            ? `Other users can get at ${name}.`
            : `${name} is open to other users. Only the folder protects it.`,
          `Run chmod 600 on ${name}.`,
        ),
      );
  }
  return checks;
}

async function checkDisk(home: string): Promise<Check> {
  try {
    const { bavail, bsize } = await statfs(home);
    return bavail * bsize < LOW_SPACE
      ? check("disk", "warn", "Less than 1 GB is free.", "Make room on the disk that holds Zorro Home.")
      : check("disk", "ok", "There is room on the disk.");
  } catch {
    return check("disk", "warn", "The free space cannot be read.");
  }
}

/** Loads the configuration the way Zorro does, but only when that has nothing left to create. */
async function readConfig(home: string): Promise<{ config?: Config; found: Check }> {
  const file = join(home, "config.yaml");
  if (!statOf(home)?.isDirectory() || !statOf(file)?.isFile())
    return {
      found: check(
        "config",
        "fail",
        "There is no config.yaml. It was not created.",
        "Write it as shown under First start in README.md.",
      ),
    };
  let load: typeof import("../src/config.ts").loadConfig;
  try {
    load = (await import("../src/config.ts")).loadConfig;
    // Brings in the other packages that the checks after this one need.
    await import("../plugins/preferences/index.ts");
  } catch {
    return { found: check("config", "skip", "Not read, because packages are missing.") };
  }
  try {
    const { config } = load(home);
    return {
      config,
      found:
        config.model === EXAMPLE_MODEL
          ? check(
              "config",
              "fail",
              "config.yaml still names the example model.",
              "Set model and providers in config.yaml to your own server.",
            )
          : check("config", "ok", "config.yaml is valid."),
    };
  } catch (error) {
    // Messages of the system hold paths, and those about a wrong type or timezone quote the value.
    const plain = error instanceof Error && error.constructor === Error && !("code" in error);
    return {
      found: check(
        "config",
        "fail",
        plain
          ? `config.yaml cannot be used: ${error.message}`
          : error instanceof RangeError
            ? "config.yaml cannot be used: this system does not know the timezone."
            : "config.yaml or secrets.env cannot be read or used.",
        "Correct it and run this again.",
      ),
    };
  }
}

/** Remote mode, by the rules of the gateway itself. It is only made, never served. */
async function checkGateway(origin: string | undefined, key: string | undefined): Promise<Check> {
  if (!existsSync(join(ROOT, "app/main.ts")))
    return check("gateway", "skip", "The app is not installed here.");
  let gateway: typeof import("../app/gateway.ts").gateway;
  try {
    gateway = (await import("../app/gateway.ts")).gateway;
    gateway(7800);
  } catch {
    return check("gateway", "fail", "The web client in app/ cannot be loaded.", "Copy the project again.");
  }
  if (!origin)
    return key
      ? check(
          "gateway",
          "warn",
          "There is an access key but no ZORRO_ORIGIN, so the app runs in local mode and asks nobody to sign in.",
          "Set ZORRO_ORIGIN in app.env, and until then keep every proxy and tunnel away from the app.",
        )
      : check("gateway", "ok", "Local mode: only this machine can use the app, and nobody has to sign in.");
  try {
    gateway(7800, origin, key);
  } catch {
    return check(
      "gateway",
      "fail",
      "Remote mode is not set up correctly, so the app will not start.",
      "In app.env, ZORRO_ORIGIN must be the exact https address without a slash at the end, and ZORRO_ACCESS_KEY at least 32 random characters.",
    );
  }
  return check(
    "gateway",
    "ok",
    "Remote mode: the settings are valid. The certificate and the proxy are not checked from here.",
    "Open your ZORRO_ORIGIN on another device to check those.",
  );
}

/** Whether anything takes connections on a port of this machine. */
const accepts = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    const settle = (open: boolean) => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(1_000, () => settle(false));
    socket.once("connect", () => settle(true));
    socket.once("error", () => settle(false));
  });

/** Whether a part answers on this machine. Not running is no fault before the first start. */
async function checkService(
  id: string,
  port: number,
  target: Target | undefined,
  offline: Check,
  timeout: number,
  action = "See whether another program has the port, then read the log of the service.",
): Promise<Check> {
  if (!isPort(port) || !(await accepts(port))) return offline;
  if (!target) return check(id, "ok", "Something listens on its port, which is all that can be seen.");
  const answer = await probe(target, { timeout, stop: new AbortController().signal, now: Date.now });
  return judged(id, answer, action);
}

/** The chat plugin's answer, which the app passes on from the backend. */
const healthOf = (port: number): Target => ({
  url: `http://127.0.0.1:${port}/health`,
  judge: ({ ok }) =>
    ok === true
      ? { state: "healthy", detail: "It answers." }
      : { state: "unhealthy", detail: "It answered, but not like Zorro." },
});

/** Settings that are valid one by one, but not safe or not working together. */
async function checkCombinations(
  config: Config,
  ports: { app: number; backend: number },
  origin: string | undefined,
  backendOrigin: string | undefined,
): Promise<Check[]> {
  const checks: Check[] = [];
  if (![config.port, ports.app, ports.backend].every(isPort))
    checks.push(check("ports", "fail", "A port is not a number between 1 and 65535."));
  else if (ports.backend !== config.port)
    checks.push(
      check(
        "ports",
        "fail",
        "The app looks for the backend on another port than the one in config.yaml.",
        "Set ZORRO_BACKEND_PORT in app.env to the port in config.yaml.",
      ),
    );
  else if (ports.app === config.port)
    checks.push(
      check("ports", "fail", "The app and the backend have the same port.", "Give each a port of its own."),
    );
  else checks.push(check("ports", "ok", "The ports go together."));

  const memory = config.plugins.memory || {};
  const retired = RETIRED_MEMORY_OPTIONS.filter((name) => Object.hasOwn(memory, name));
  if (retired.length)
    checks.push(
      check(
        "memory-options",
        "warn",
        `Ignored in config.yaml: ${retired.map((name) => `plugins.memory.${name}`).join(" and ")}. Memory is part of the backend now.`,
        "Remove it. Keep memory: {} under plugins, or memory: false to switch memory off.",
      ),
    );

  const { sharedKeys } = await import("../src/config.ts");
  if (sharedKeys(config).length)
    checks.push(
      check(
        "shared-keys",
        "warn",
        "Different model servers get the same key.",
        "Give each provider in config.yaml a key of its own.",
      ),
    );
  const exposed = Object.keys(config.providers).some((name) => {
    const server = modelServer({ ...config, model: `${name}/` });
    return typeof server !== "string" && server.separate && server.url.startsWith("http:");
  });
  if (exposed)
    checks.push(
      check(
        "model-transport",
        "warn",
        "The model URL uses HTTP, so it relies on the network for privacy.",
        "Verify that a VPN or SSH tunnel protects the whole way to the model server, or use HTTPS.",
      ),
    );
  const computer = config.plugins.computer;
  if (origin && computer && computer.enabled === true && backendOrigin !== origin)
    checks.push(
      check(
        "browser",
        "warn",
        "Zorro's own browser is on and does not know the address of the app, so it could open it.",
        "Put the ZORRO_ORIGIN line from app.env in backend.env too.",
      ),
    );
  return checks;
}

function checkApps(config: Config): Check {
  const options = config.plugins.connections;
  if (options === false) return check("composio", "skip", "The connections plugin is off.");
  const key = Boolean(process.env.COMPOSIO_API_KEY?.trim());
  if (key && options?.userId) return check("composio", "ok", "Set up. It is never contacted from here.");
  if (!key && !options?.userId) return check("composio", "skip", "Not set up.");
  return check(
    "composio",
    "warn",
    "Only half set up.",
    key ? "Set plugins.connections.userId in config.yaml." : "Set COMPOSIO_API_KEY in secrets.env.",
  );
}

/** Puts the model in the configuration that Zorro would run with, as the preferences plugin does. */
async function applyPreferences(config: Config, home: string): Promise<Check[]> {
  if (config.plugins.preferences === false) return [];
  const [{ buildModels }, { choicesOf, settle }, { readPreferences }] = await Promise.all([
    import("../src/models.ts"),
    import("../plugins/preferences/models.ts"),
    import("../plugins/preferences/store.ts"),
  ]);
  const { saved, unreadable } = readPreferences(home);
  const { model, thinking, warnings } = settle(saved, config, choicesOf(buildModels(config), config));
  Object.assign(config, { model, thinking });
  if (unreadable)
    return [
      check(
        "preferences",
        "warn",
        "preferences.json cannot be used, so the defaults apply.",
        "Save your choices again at /preferences.",
      ),
    ];
  // A missing key is told with the model. The other warnings name the model, which can be a path.
  return warnings.length && typeof modelServer(config) !== "string"
    ? [
        check(
          "preferences",
          "warn",
          "The chosen model or thinking level does not fit the configuration.",
          "See /preferences for the reason. A context that is too small is a common one.",
        ),
      ]
    : [];
}

/** One request with a fixed sentence: no tools, no instructions, nothing of the owner's, and nothing is kept. */
async function smoke(config: Config, timeout: number): Promise<Check> {
  const [{ contentText }, { buildModels }] = await Promise.all([
    import("@earendil-works/pi-ai"),
    import("../src/models.ts"),
  ]);
  const failed = (detail: string) =>
    check("model-answer", "fail", detail, "Read the log of the model server.");
  const slash = config.model.indexOf("/");
  const models = buildModels(config);
  const model = models.getModel(config.model.slice(0, slash), config.model.slice(slash + 1));
  if (!model) return failed("The model is not configured.");
  const signal = AbortSignal.timeout(timeout);
  let status = 0;
  try {
    const answer = await models.completeSimple(
      model,
      { messages: [{ role: "user", content: SMOKE_PROMPT, timestamp: Date.now() }] },
      {
        maxTokens: Math.min(SMOKE_TOKENS, model.maxTokens),
        // Asked once, so that it is paid for once.
        maxRetries: 0,
        cacheRetention: "none",
        disableContinuation: true,
        identity: { attribution: null },
        signal,
        fetch: async (input: string | URL | Request, init?: RequestInit) => {
          // A redirect could carry the key to another server.
          const response = await fetch(input, { ...init, redirect: "manual" });
          status = response.status;
          return response;
        },
      },
    );
    if (answer.stopReason !== "error" && answer.stopReason !== "aborted") {
      // Thinking does not count: only text shows that the owner would get an answer.
      if (contentText(answer.content).trim())
        return check("model-answer", "ok", "The model answers with visible text.");
      return check(
        "model-answer",
        "warn",
        answer.stopReason === "length"
          ? "The model server was reached, but the few tokens of this test ran out before any visible text."
          : "The model server was reached, but the answer has no visible text.",
        "Ask the model something in the chat to see whether it gives a usable answer.",
      );
    }
  } catch {
    // The message can hold the key, the address or the answer. What matters is told below.
  }
  if (signal.aborted) return failed("The model did not answer in time.");
  if (status === 401 || status === 403) return failed(`The model server refused the key (HTTP ${status}).`);
  if (status >= 300) return failed(`The model server answered with an error (HTTP ${status}).`);
  return failed(status ? "The answer broke off or was malformed." : "The model server could not be reached.");
}

async function checkModelServer(config: Config, options: DoctorOptions, timeout: number): Promise<Check[]> {
  const server = modelServer(config);
  if (typeof server === "string") return [check("model", "fail", server, "Correct it and run this again.")];
  const checks: Check[] = [];
  if (options.checkModel)
    checks.push(
      judged(
        "model",
        await probe(server, { timeout, stop: new AbortController().signal, now: Date.now }),
        "Compare baseUrl, key and model in config.yaml with the model server, and see that it runs.",
      ),
    );
  else
    checks.push(check("model", "skip", "Set up, but not asked.", "Add --check-model to ask for its models."));
  if (options.smokeModel) checks.push(await smoke(config, options.smokeTimeout ?? 120_000));
  return checks;
}

/** systemd ends a user's services at logout, unless the user may linger. */
function checkLinger(): Check[] {
  if (!existsSync(join(homedir(), ".config/systemd/user/zorro-backend.service"))) return [];
  return existsSync(join("/var/lib/systemd/linger", userInfo().username))
    ? [check("linger", "ok", "The services keep running after you log out.")]
    : [
        check(
          "linger",
          "warn",
          "The services stop when you log out, and do not start with the machine.",
          'Run loginctl enable-linger "$USER".',
        ),
      ];
}

export async function diagnose(options: DoctorOptions): Promise<Diagnosis> {
  const { home, timeout = 5_000, node = process.versions.node, platform = process.platform } = options;
  const appEnv = readEnv(home, "app.env");
  const backendEnv = readEnv(home, "backend.env");
  // Before the configuration is loaded: that adds secrets.env to the environment, which the app never sees.
  const app = (name: string) => appEnv[name] ?? process.env[name];
  const origin = app("ZORRO_ORIGIN") || undefined;
  const accessKey = app("ZORRO_ACCESS_KEY");
  const ports = {
    app: Number(app("ZORRO_APP_PORT") ?? 7802),
    backend: Number(app("ZORRO_BACKEND_PORT") ?? 7800),
  };

  const checks = [...checkRuntime(node, platform), checkPackages(), ...checkHome(home)];
  if (backendEnv.ZORRO_HOME && resolve(backendEnv.ZORRO_HOME) !== resolve(home))
    checks.push(
      check(
        "other-home",
        "warn",
        "backend.env sends the backend service to another Zorro Home than the one checked here.",
        "Check that one with --home, or remove ZORRO_HOME from backend.env.",
      ),
    );
  if (statOf(home)?.isDirectory()) checks.push(await checkDisk(home));

  const { config, found } = await readConfig(home);
  checks.push(found);

  const servicePath =
    backendEnv.PATH ??
    [
      join(homedir(), ".local/bin"),
      ...(platform === "darwin" ? ["/opt/homebrew/bin"] : []),
      "/usr/local/bin",
      "/usr/bin",
      "/bin",
    ].join(delimiter);
  checks.push(checkProgram("node", servicePath, ""));
  if (platform === "linux")
    checks.push(checkProgram("flock", servicePath, "Install util-linux."), ...checkLinger());

  checks.push(await checkGateway(origin, accessKey));
  if (config) {
    const backendOrigin = backendEnv.ZORRO_ORIGIN ?? process.env.ZORRO_ORIGIN;
    checks.push(...(await checkCombinations(config, ports, origin, backendOrigin)));
    // Without the chat plugin nothing answers at /health.
    const health = (port: number) => (config.plugins.chat === false ? undefined : healthOf(port));
    checks.push(
      ...(await Promise.all([
        checkService(
          "backend",
          config.port,
          health(config.port),
          check("backend", "warn", "It is not running.", "Start it with npm run backend or its service."),
          timeout,
        ),
        checkService(
          "app",
          ports.app,
          // In remote mode it answers only to its public host name.
          origin ? undefined : health(ports.app),
          origin
            ? check("app", "warn", "It is not running.", "Start it with npm run app or its service.")
            : check("app", "skip", "It is not running. With npm start it is not needed."),
          timeout,
          "It passes on the health of the backend, so correct that first. Then read the log of the app.",
        ),
        config.plugins.memory === false
          ? check("memory", "skip", "The memory plugin is off.")
          : checkService(
              "memory",
              config.port,
              memoryTarget(config.port),
              check("memory", "skip", "It is part of the backend, which is not running."),
              timeout,
              "If the backend has a problem too, correct that first. Then read its log.",
            ),
      ])),
    );
    checks.push(checkApps(config), ...(await applyPreferences(config, home)));
    checks.push(...(await checkModelServer(config, options, timeout)));
  } else if (options.checkModel || options.smokeModel)
    checks.push(check("model", "fail", "The model cannot be asked without a usable configuration."));

  const has = (state: CheckState) => checks.some((each) => each.state === state);
  const at = (port: number) => `http://127.0.0.1:${port}`;
  return {
    format: "zorro-doctor",
    version: 1,
    generatedAt: new Date().toISOString(),
    state: has("fail") ? "fail" : has("warn") ? "warn" : "ok",
    runtime: { node, platform, arch: process.arch },
    mode: origin ? "remote" : "local",
    ...(config ? { endpoints: { backend: at(config.port), app: at(ports.app) } } : {}),
    checks,
  };
}

/** The same report for people. */
export function render({ state, mode, endpoints, checks }: Diagnosis): string {
  const width = Math.max(...checks.map(({ id }) => id.length));
  const lines = checks.flatMap(({ id, state: each, detail, action }) => [
    `${each.toUpperCase().padEnd(4)}  ${id.padEnd(width)}  ${detail}`,
    ...(action ? [`${" ".repeat(width + 8)}> ${action}`] : []),
  ]);
  const places = Object.entries(endpoints ?? {}).map(([name, url]) => `${name} ${url}`);
  const summary = {
    ok: "Everything that was checked is in order.",
    warn: "Nothing stands in the way, but see the warnings.",
    fail: "Something has to be corrected first.",
  }[state];
  return [
    ...lines,
    "",
    `Mode: ${mode}`,
    ...(places.length ? [`On this machine: ${places.join(", ")}`] : []),
    summary,
  ].join("\n");
}

const USAGE = `Usage: node scripts/doctor.ts [--home FOLDER] [--json] [--check-model] [--smoke-model]

  --home FOLDER   Zorro Home to look at. Default: ZORRO_HOME, or ~/.zorro
  --json          Print the report as JSON
  --check-model   Ask the configured model server for its list of models
  --smoke-model   Have the configured model answer one fixed sentence. This can cost money

Exit codes: 0 nothing has failed, 1 a check has failed, 2 wrong usage or the doctor itself failed`;

function readArguments() {
  try {
    return parseArgs({
      options: {
        home: { type: "string" },
        json: { type: "boolean" },
        "check-model": { type: "boolean" },
        "smoke-model": { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    }).values;
  } catch {
    return undefined;
  }
}

await runAsProgram(import.meta.url, async () => {
  const values = readArguments();
  if (!values || values.home === "") {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  if (values.help) {
    console.log(USAGE);
    return;
  }
  try {
    const diagnosis = await diagnose({
      home: resolve(values.home ?? defaultHome()),
      checkModel: values["check-model"],
      smokeModel: values["smoke-model"],
    });
    console.log(values.json ? JSON.stringify(diagnosis, null, 2) : render(diagnosis));
    process.exitCode = diagnosis.state === "fail" ? 1 : 0;
  } catch (error) {
    // Only the kind of error: its message can hold paths and content.
    const { code, name } = error as NodeJS.ErrnoException;
    console.error(`The doctor could not finish (${code ?? name ?? "unknown error"}).`);
    process.exitCode = 2;
  }
});
