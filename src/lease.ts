import { spawnSync } from "node:child_process";
import { closeSync, constants, fstatSync, ftruncateSync, openSync, readFileSync, writeSync } from "node:fs";
import { join } from "node:path";

const { O_CREAT, O_NOFOLLOW, O_NONBLOCK, O_RDWR } = constants;
/** From macOS's fcntl.h: open() takes the flock(2) lock itself. Node has no name for it. */
const O_EXLOCK = 0x20;

/** Opens the file and takes an exclusive flock(2) on it, or returns undefined if someone else has it. */
function openLocked(file: string): number | undefined {
  const flags = O_RDWR | O_CREAT | O_NOFOLLOW;
  if (process.platform === "darwin")
    try {
      return openSync(file, flags | O_NONBLOCK | O_EXLOCK, 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EAGAIN") return undefined;
      throw error;
    }
  if (process.platform !== "linux") throw new Error("Zorro runs on macOS and Linux only");

  const fd = openSync(file, flags, 0o600);
  // The lock belongs to the open file, which the command shares. So it stays when the command ends.
  const { status, error, stderr } = spawnSync("flock", ["-n", "-x", "3"], {
    stdio: ["ignore", "ignore", "pipe", fd],
    encoding: "utf8",
  });
  if (status === 0) return fd;
  closeSync(fd);
  if (status === 1 && !stderr) return undefined;
  throw new Error(`the flock command of util-linux did not work: ${error?.message ?? stderr.trim()}`);
}

/** The process that wrote its number last. Only for messages: the lock decides, never this. */
function holder(file: string): string {
  try {
    const pid = readFileSync(file, "utf8").trim();
    return /^\d+$/.test(pid) ? ` (process ${pid})` : "";
  } catch {
    return "";
  }
}

/**
 * Makes this the only Zorro on the home until the returned function is called or the process ends in any way. The
 * kernel holds the lock, so a crash leaves nothing to clean up. The file itself stays: deleting it would let a second
 * Zorro lock a new one.
 */
export function acquireLease(home: string): () => void {
  const file = join(home, "zorro.lock");
  let fd: number | undefined;
  try {
    fd = openLocked(file);
    if (fd !== undefined) {
      // Opening refuses a symbolic link. A hard link looks like any file, and writing would destroy its other name's.
      const found = fstatSync(fd);
      if (!found.isFile() || found.nlink !== 1)
        throw new Error("it is not a plain file of its own. Remove it and start again");
      ftruncateSync(fd);
      writeSync(fd, `${process.pid}\n`, 0);
    }
  } catch (cause) {
    if (fd !== undefined) closeSync(fd);
    throw new Error(`Could not lock ${file}: ${(cause as Error).message}`, { cause });
  }
  if (fd === undefined)
    throw new Error(`Zorro is already running on ${home}${holder(file)}. Stop it before starting another.`);

  let held: number | undefined = fd;
  return () => {
    if (held === undefined) return;
    const last = held;
    held = undefined;
    closeSync(last);
  };
}
