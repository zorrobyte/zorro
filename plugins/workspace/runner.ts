/** Shared bounded shell runner. Trust and placement are decided by the caller. */
import { spawn } from "node:child_process";
import { type Launch, sandboxed } from "./sandbox.ts";

const MAX_OUTPUT = 16 * 1024;
/** Largest file a command may write, in the shell's 512-byte blocks. */
const FILE_BLOCKS = 2 * 1024 * 1024;
/** Nothing is inherited, so keys in Zorro's own environment are not passed on. */
const environment = (cwd: string, tmp: string) => ({
  PATH: `${process.platform === "darwin" ? "/opt/homebrew/bin:" : ""}/usr/local/bin:/usr/bin:/bin`,
  HOME: cwd,
  TMPDIR: tmp,
  LANG: "C.UTF-8",
  TERM: "dumb",
});

export interface CommandResult {
  ended: "exit" | "timeout" | "aborted";
  exitCode: number | null;
  output: string;
  truncated: boolean;
}

/**
 * Runs one command in its own session and process group, which is killed when the command ends for any reason. With
 * `bwrap` it runs in the sandbox or not at all.
 */
export async function runCommand(
  command: string,
  options: { cwd: string; tmp: string; seconds: number; signal: AbortSignal; bwrap?: string },
): Promise<CommandResult> {
  const { cwd, tmp, seconds, signal, bwrap } = options;
  const script = `{ ulimit -c 0; ulimit -t ${seconds}; ulimit -f ${FILE_BLOCKS}; } 2>/dev/null\n${command}`;
  const launch: Launch =
    bwrap === undefined
      ? { file: "/bin/sh", args: ["-c", script], cwd, env: environment(cwd, tmp) }
      : await sandboxed(bwrap, cwd, script);
  return new Promise((resolve, reject) => {
    if (signal.aborted) return resolve({ ended: "aborted", exitCode: null, output: "", truncated: false });
    const child = spawn(launch.file, launch.args, {
      cwd: launch.cwd,
      env: launch.env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let ended: CommandResult["ended"] = "exit";
    let output = Buffer.alloc(0);
    let truncated = false;
    let grace: NodeJS.Timeout | undefined;
    const kill = () => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        // The whole group has ended.
      }
    };
    const stop = (why: "timeout" | "aborted") => {
      if (ended === "exit") ended = why;
      kill();
    };
    const abort = () => stop("aborted");
    const timer = setTimeout(() => stop("timeout"), seconds * 1000);
    signal.addEventListener("abort", abort, { once: true });
    const finish = () => {
      clearTimeout(timer);
      clearTimeout(grace);
      signal.removeEventListener("abort", abort);
    };
    // The end of long output is kept, since that is where errors are.
    const collect = (chunk: Buffer) => {
      output = Buffer.concat([output, chunk]);
      if (output.length <= MAX_OUTPUT) return;
      output = Buffer.from(output.subarray(-MAX_OUTPUT));
      truncated = true;
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.once("error", (error) => {
      finish();
      reject(error);
    });
    child.once("exit", () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      kill();
      // A process that left the group could hold the pipes open.
      grace = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
      }, 1_000);
    });
    child.once("close", (exitCode) => {
      finish();
      resolve({ ended, exitCode, output: output.toString("utf8").toWellFormed(), truncated });
    });
  });
}
