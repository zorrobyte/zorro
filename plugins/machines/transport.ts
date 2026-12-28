import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { homedir, hostname, tmpdir } from "node:os";
import { join } from "node:path";
import type { Machine } from "./settings.ts";

const MAX_KNOWN_HOSTS_BYTES = 1_048_576;
const SSH = "/usr/bin/ssh";
const POSIX_SHELL = "/bin/sh";

export type PreparedTarget = { key: string; knownHosts?: Buffer };
export type Outcome = {
  status: "succeeded" | "failed" | "uncertain" | "blocked";
  output?: string;
  error?: string;
  exitCode?: number;
  truncated?: boolean;
};
export type Transport = {
  prepare(machine: Machine, home: string): Promise<PreparedTarget>;
  execute(
    machine: Machine,
    target: PreparedTarget,
    command: string,
    options: { home: string; timeoutMs: number; signal: AbortSignal },
  ): Promise<Outcome>;
};

export const digest = (value: string) => createHash("sha256").update(value).digest("hex");

async function readPins(path: string): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const { size, isFile } = await file.stat().then((stat) => ({ size: stat.size, isFile: stat.isFile() }));
    if (!isFile || size < 1 || size > MAX_KNOWN_HOSTS_BYTES) throw new Error("Invalid host keys file.");
    const bytes = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await file.read(bytes, offset, size - offset, offset);
      if (bytesRead === 0) throw new Error("The host keys file changed while it was read.");
      offset += bytesRead;
    }
    const { bytesRead } = await file.read(Buffer.alloc(1), 0, 1, size);
    if (bytesRead !== 0 || (await file.stat()).size !== size)
      throw new Error("The host keys file changed while it was read.");
    return bytes;
  } finally {
    await file.close();
  }
}

export async function prepareTarget(machine: Machine, home: string): Promise<PreparedTarget> {
  if (machine.transport === "local")
    return { key: digest(JSON.stringify([machine, hostname(), process.getuid?.(), home])) };
  const knownHosts = await readPins(machine.knownHostsFile);
  const pins = createHash("sha256").update(knownHosts).digest("hex");
  return { knownHosts, key: digest(JSON.stringify([machine, pins])) };
}

const quotePosix = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const quoteSshConfig = (value: string) => `"${value.replace(/["\\]/g, "\\$&")}"`;

export function remoteCommand(platform: Machine["platform"], command: string): string {
  if (platform !== "windows") return `${POSIX_SHELL} -c ${quotePosix(command)}`;
  const encoded = Buffer.from(command, "utf16le").toString("base64");
  return `powershell.exe -NoLogo -NoProfile -NonInteractive -OutputFormat Text -EncodedCommand ${encoded}`;
}

export function sshArgs(
  machine: Extract<Machine, { transport: "ssh" }>,
  knownHosts: string,
  command: string,
) {
  const options = [
    "BatchMode=yes",
    "StrictHostKeyChecking=yes",
    "GlobalKnownHostsFile=/dev/null",
    `UserKnownHostsFile=${quoteSshConfig(knownHosts)}`,
    "KnownHostsCommand=none",
    "CheckHostIP=no",
    "VerifyHostKeyDNS=no",
    "UpdateHostKeys=no",
    "PreferredAuthentications=publickey",
    "IdentitiesOnly=yes",
    "PasswordAuthentication=no",
    "KbdInteractiveAuthentication=no",
    "NumberOfPasswordPrompts=0",
    "AddKeysToAgent=no",
    "ClearAllForwardings=yes",
    "ForwardAgent=no",
    "ForwardX11=no",
    "PermitLocalCommand=no",
    "ControlMaster=no",
    "ControlPath=none",
    "ProxyCommand=none",
    "ProxyJump=none",
    "CanonicalizeHostname=no",
    "RequestTTY=no",
    "EscapeChar=none",
    "ConnectTimeout=10",
    "ConnectionAttempts=1",
    "ServerAliveInterval=5",
    "ServerAliveCountMax=2",
  ];
  return [
    "-F",
    "/dev/null",
    "-n",
    "-T",
    ...options.flatMap((option) => ["-o", option]),
    "-l",
    machine.user,
    "-p",
    String(machine.port),
    ...(machine.identityFile === undefined ? [] : ["-i", machine.identityFile]),
    "--",
    machine.host,
    remoteCommand(machine.platform, command),
  ];
}

type RunOptions = {
  home: string;
  timeoutMs: number;
  maxOutputBytes: number;
  signal: AbortSignal;
  ssh: boolean;
};

function environment(ssh: boolean): NodeJS.ProcessEnv {
  return {
    HOME: homedir(),
    PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
    LANG: process.env.LANG ?? "C",
    ...(ssh ? { SSH_ASKPASS_REQUIRE: "never", SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK } : {}),
  };
}

function run(executable: string, args: string[], options: RunOptions): Promise<Outcome> {
  const { home, timeoutMs, maxOutputBytes, signal, ssh } = options;
  const stoppedBefore = { status: "failed", error: "The service stopped before it started." } as const;
  if (signal.aborted) return Promise.resolve(stoppedBefore);
  return new Promise((resolve) => {
    const ownGroup = process.platform !== "win32";
    const child = spawn(executable, args, {
      cwd: home,
      env: environment(ssh),
      detached: ownGroup,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const chunks: Buffer[] = [];
    let captured = 0;
    let truncated = false;
    let stopped: Outcome | undefined;
    let settled = false;
    let closeDeadline: ReturnType<typeof setTimeout> | undefined;
    let outputError = false;

    const capture = (bytes: Buffer) => {
      const keep = Math.min(bytes.length, maxOutputBytes - captured);
      if (keep < bytes.length) truncated = true;
      if (keep) {
        chunks.push(keep === bytes.length ? bytes : Buffer.from(bytes.subarray(0, keep)));
        captured += keep;
      }
    };

    const finish = (outcome: Outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearTimeout(closeDeadline);
      signal.removeEventListener("abort", abort);
      const decode = new TextDecoder();
      // When the limit cuts a multibyte character, keep only the complete text.
      const output = decode.decode(Buffer.concat(chunks), { stream: truncated });
      resolve({ ...outcome, ...(output && { output }), ...(truncated && { truncated }) });
    };

    const stop = (error: string) => {
      if (settled || stopped) return;
      stopped = child.pid === undefined ? stoppedBefore : { status: "uncertain", error };
      const { pid } = child;
      if (pid !== undefined) {
        try {
          if (ownGroup) process.kill(-pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch {
          // The OS may already have reaped the process.
        }
      }
      closeDeadline = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
        if (stopped) finish(stopped);
      }, 750);
    };

    const abort = () =>
      stop("Zorro stopped during the command. Check the machine before requesting it again.");
    const timeout = setTimeout(
      () =>
        stop(
          `The command timed out after ${timeoutMs} ms. Completion is unknown. Check the machine before requesting it again.`,
        ),
      timeoutMs,
    );
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();

    child.stdout.on("data", capture);
    child.stderr.on("data", capture);
    for (const stream of [child.stdout, child.stderr])
      stream.on("error", () => {
        outputError = true;
      });
    child.once("error", () => {
      finish(stopped ?? { status: "failed", error: "The command process could not be started." });
    });
    child.once("close", (code) => {
      if (stopped) finish(stopped);
      else if (code === null || (ssh && code === 255))
        finish({
          status: "uncertain",
          error: ssh
            ? "SSH did not confirm command completion. Review the output and check the machine before requesting it again."
            : "The command process ended without a confirmed result. Check the machine before requesting it again.",
        });
      else if (code === 0)
        finish({ status: "succeeded", exitCode: code, ...(outputError && { truncated: true }) });
      else
        finish({
          status: "failed",
          exitCode: code,
          error: `The command exited with code ${code}.`,
          ...(outputError && { truncated: true }),
        });
    });
  });
}

async function execute(
  machine: Machine,
  target: PreparedTarget,
  command: string,
  options: { home: string; timeoutMs: number; signal: AbortSignal },
): Promise<Outcome> {
  const limits = { ...options, maxOutputBytes: machine.maxOutputBytes };
  if (machine.transport === "local") return run(POSIX_SHELL, ["-c", command], { ...limits, ssh: false });
  if (!target.knownHosts) return { status: "blocked", error: "The approved SSH host keys are unavailable." };

  // The command sees the exact trust file that was compared with the approved request.
  let dir: string | undefined;
  let knownHosts: string;
  try {
    // Keep the transient host list outside Zorro Home so a concurrent backup cannot capture it.
    dir = await mkdtemp(join(tmpdir(), "zorro-machine-ssh-"));
    knownHosts = join(dir, "known_hosts");
    if (/[%$\n\t]/.test(knownHosts)) throw new Error("Invalid SSH trust file path.");
    await writeFile(knownHosts, target.knownHosts, { mode: 0o600, flag: "wx" });
    return await run(SSH, sshArgs(machine, knownHosts, command), { ...limits, ssh: true });
  } catch {
    return { status: "failed", error: "The SSH client or its private trust file could not be prepared." };
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export const systemTransport: Transport = { prepare: prepareTarget, execute };
