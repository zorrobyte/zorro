/** Optional isolation of approved commands on Linux, with the bubblewrap the system provides. */
import { lstat, readlink } from "node:fs/promises";

/** "none" runs commands as Zorro's own user with no protection at all. */
export type Isolation = "none" | "bubblewrap" | "computer";
export type Launch = { file: string; args: string[]; cwd: string; env: Record<string, string> };

/** A fixed path: Zorro's own PATH can contain folders that a user's programs write to. */
export const BWRAP = "/usr/bin/bwrap";
/** Where a command sees the workspace. */
const INSIDE = "/workspace";
const SETTINGS = ["enabled", "isolation", "timeoutSeconds"];

/** The isolation chosen for commands that are switched on. A misspelt setting must not mean "none". */
export function commandIsolation(setting: unknown): Isolation {
  const settings = setting as Record<string, unknown>;
  const stray = Object.keys(settings).find((key) => !SETTINGS.includes(key));
  if (stray !== undefined) throw new Error(`workspace.commands.${stray} is not a setting.`);
  const { isolation = "none" } = settings;
  if (isolation !== "none" && isolation !== "bubblewrap" && isolation !== "computer")
    throw new Error("workspace.commands.isolation must be none, bubblewrap or computer.");
  return isolation;
}

/**
 * How to start a shell script that sees the workspace, a read-only system and nothing else. There is no fallback:
 * when bubblewrap cannot set this up it ends without running the script.
 */
export async function sandboxed(bwrap: string, root: string, script: string): Promise<Launch> {
  // All of /usr is visible inside, so Zorro's home must not be in it.
  if (root.startsWith("/usr/")) throw new Error("A sandboxed workspace cannot be under /usr.");
  const system: string[] = [];
  for (const path of ["/bin", "/sbin", "/lib", "/lib32", "/lib64"]) {
    const stats = await lstat(path).catch(() => undefined);
    if (stats?.isSymbolicLink()) system.push("--symlink", await readlink(path), path);
    else if (stats) system.push("--ro-bind", path, path);
  }
  for (const path of ["/etc/alternatives", "/etc/ld.so.cache", "/etc/localtime"])
    system.push("--ro-bind-try", path, path);
  return {
    file: bwrap,
    args: [
      // New user, process, network, IPC, host name and cgroup namespaces. The first may not be skipped quietly.
      ["--unshare-user", "--unshare-all"],
      // Every process inside ends with bubblewrap, also one that left the process group.
      ["--die-with-parent"],
      ["--cap-drop", "ALL"],
      ["--hostname", "sandbox"],
      ["--ro-bind", "/usr", "/usr"],
      system,
      ["--proc", "/proc"],
      ["--dev", "/dev"],
      ["--tmpfs", "/tmp"],
      ["--bind", root, INSIDE],
      // Covers the trash, earlier versions and unfinished uploads.
      ["--tmpfs", `${INSIDE}/.zorro`],
      ["--remount-ro", `${INSIDE}/.zorro`],
      ["--chdir", INSIDE],
      ["--", "/bin/sh", "-c", script],
    ].flat(),
    cwd: "/",
    env: {
      PATH: "/usr/local/bin:/usr/bin:/bin",
      HOME: INSIDE,
      TMPDIR: "/tmp",
      LANG: "C.UTF-8",
      TERM: "dumb",
    },
  };
}
