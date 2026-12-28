/**
 * Offline export of Zorro Home, and verification of the result.
 *
 * A backup is a private folder: `data/` holds the files, `manifest.json` lists every one with its SHA-256, and
 * `manifest.sha256` covers the manifest. Nothing is followed, guessed or left out silently.
 *
 * A backup is complete unless the operator asks for a portable one, which is for a move to another kind of system. That
 * one leaves out what only works on this host, the service env files and logs, and says so in its manifest. It removes no
 * secrets from what it copies, so it is as sensitive as a complete one. Memory is plain files and goes into both.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import {
  chmod,
  type FileHandle,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";
import { acquireLease } from "../src/lease.ts";

export type Entry =
  | { path: string; kind: "folder" }
  | { path: string; kind: "file"; mode: number; size: number; sha256: string };

export interface Manifest {
  format: "zorro-home-backup";
  version: 1;
  createdAt: string;
  /** The kind of system it was made on. */
  platform: string;
  entries: Entry[];
  /** Links and special files that were left out because the operator chose to. */
  skipped: string[];
  /** Set when this is not a complete backup, but one for another kind of system. */
  portable?: true;
  /** What a portable backup left out. A folder stands for everything in it. */
  omitted?: string[];
}

/** A refusal or a finding to show to the operator as it is. */
export class RecoveryError extends Error {}

export const PLATFORM = `${process.platform}-${process.arch}`;
export const defaultHome = () => process.env.ZORRO_HOME ?? join(homedir(), ".zorro");

const MAX_MANIFEST = 512 * 1024 * 1024;
const DIGEST = /^[0-9a-f]{64}$/;
/** Zorro's own databases sit directly in the home. Other SQLite files are copied as plain files. */
const isDatabase = (path: string) => /^[^/]+\.sqlite$/.test(path);
/** SQLite's side files are folded into the database, and Chromium's locks name the old host. */
const isTransient = (path: string) =>
  /^[^/]+\.sqlite-(wal|shm|journal)$/.test(path) ||
  /^computer\/profile\/Singleton(Lock|Cookie|Socket)$/.test(path);
/** The lease of whoever uses the home, here this program. Older backups have it, so it is still accepted in one. */
const LEASE = "zorro.lock";

/** What stays behind in a move. macOS ignores case in names, so this does too. */
const NOT_PORTABLE = [
  // The browser's logins, caches and locks. A name that is not known here counts as one of them.
  /^computer\/(?!(downloads|shots)(\/|$))/i,
  // What the relay did on this Mac. The relay stays there, with its record.
  /^action-relay\.sqlite$/i,
  // The env files of Zorro's services, also copies such as "secrets.env.bak". Only here: deeper ones are the owner's.
  /^[^/]*\.env([^a-z0-9/][^/]*)?$/i,
  // Logs, which can quote facts.
  /^[^/]+\.log([.-][^/]*)?$/i,
  // Unfinished files. Zorro deletes them or makes them again.
  /^render$/i,
  /^workspace\/\.zorro\/tmp$/i,
  /^media\/tmp-[^/]*$/i,
  /^preferences\.json\.[^/]+\.tmp$/i,
  /^specialists-import-[a-z0-9]{6}$/i,
];
/**
 * The working folder of one run of a clip, by exactly the names that plugins/clips/folders.ts gives and sweeps. A run that
 * was interrupted starts over from the library, and a finished clip is in the library. Anything else in `clips` moves.
 * Older portable backups can have such a folder, so it is still accepted in one.
 */
const CLIP_RUN = /^clips\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}-[A-Za-z0-9]{6}$/;
/** The folders that Zorro uses now. What the owner keeps in them moves, whatever it is called. */
const IN_USE = /^(computer|library|media|memory|spaces|workspace)(\/|$)/i;
/**
 * Whether a folder with these names in it is a PostgreSQL data folder that an earlier version left behind. Its files are
 * tied to the system and processor, and nothing reads them any more. PostgreSQL puts PG_VERSION in each one.
 */
const isOldDatabase = (folder: string, names: string[]) =>
  names.includes("PG_VERSION") && !IN_USE.test(folder);
const isPortable = (path: string, names: string[] = []) =>
  !NOT_PORTABLE.some((pattern) => pattern.test(path)) && !isOldDatabase(path, names);

export async function statOf(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Resolves the folder a new path goes in, but never the last part, so a planted link is seen as one. */
export async function placeOf(path: string): Promise<string> {
  const full = resolve(path);
  try {
    return join(await realpath(dirname(full)), basename(full));
  } catch {
    throw new RecoveryError(`The folder ${dirname(full)} does not exist.`);
  }
}

export const contains = (folder: string, path: string) =>
  path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep);

/**
 * Everything below a folder, parents first. Links are reported and never followed. `omit` leaves out an item with all
 * that is in it. It is asked by path first, and for a folder once more with the names in it.
 */
async function walk(root: string, omit: (path: string, names?: string[]) => boolean = () => false) {
  const found: { path: string; stats: Stats }[] = [];
  const namesIn = async (folder: string) =>
    (await readdir(join(root, folder), { encoding: "buffer" }))
      .map((raw) => {
        const name = raw.toString("utf8");
        if (!Buffer.from(name).equals(raw))
          throw new RecoveryError(`A name in ${join(root, folder)} is not valid UTF-8. Rename it first.`);
        return name;
      })
      .sort();
  const visit = async (folder: string, names: string[]) => {
    for (const name of names) {
      const path = folder ? `${folder}/${name}` : name;
      if (omit(path)) continue;
      const stats = await lstat(join(root, path));
      const inside = stats.isDirectory() ? await namesIn(path) : undefined;
      if (inside && omit(path, inside)) continue;
      found.push({ path, stats });
      if (inside) await visit(path, inside);
    }
  };
  await visit("", await namesIn(""));
  return found;
}

/** Reads a regular file, and writes what it read to a new file if one is named. */
export async function transfer(from: string, to?: string, mode = 0o600) {
  const input = await open(from, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let output: FileHandle | undefined;
  try {
    if (!(await input.stat()).isFile()) throw new RecoveryError(`${from} is not a regular file.`);
    if (to !== undefined) output = await open(to, "wx", 0o600);
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let size = 0;
    for (;;) {
      const { bytesRead } = await input.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      const chunk = buffer.subarray(0, bytesRead);
      hash.update(chunk);
      size += bytesRead;
      await output?.appendFile(chunk);
    }
    await output?.chmod(mode);
    await output?.sync();
    return { size, sha256: hash.digest("hex") };
  } finally {
    await output?.close();
    await input.close();
  }
}

/** Makes a rename survive a power cut, where the file system supports it. */
export async function syncFolder(path: string) {
  const handle = await open(path, "r").catch(() => undefined);
  await handle?.sync().catch(() => {});
  await handle?.close();
}

export function checkDatabase(path: string) {
  let result: unknown;
  try {
    const database = new DatabaseSync(path);
    try {
      const rows = database.prepare("PRAGMA integrity_check").all();
      result = rows.length === 1 && rows[0] ? Object.values(rows[0])[0] : `${rows.length} problems`;
    } finally {
      database.close();
    }
  } catch (error) {
    result = error instanceof Error ? error.message : error;
  }
  if (result !== "ok")
    throw new RecoveryError(`${basename(path)} failed SQLite's integrity check: ${String(result)}`);
}

/** Processes of this user, other than this one, that have a file below the folder open. */
async function processesUsing(folder: string): Promise<number[]> {
  const users = new Set<number>();
  if (process.platform === "linux") {
    for (const pid of (await readdir("/proc")).filter((name) => /^\d+$/.test(name))) {
      if (Number(pid) === process.pid) continue;
      // Processes that end meanwhile, or belong to someone else, cannot be read.
      for (const fd of await readdir(`/proc/${pid}/fd`).catch(() => [])) {
        const path = await readlink(`/proc/${pid}/fd/${fd}`).catch(() => "");
        if (!contains(folder, path)) continue;
        if (!(await statOf(path).catch(() => undefined))?.isDirectory()) users.add(Number(pid));
      }
    }
  } else if (process.platform === "darwin") {
    const args = ["-n", "-P", "-w", "-u", String(process.getuid?.()), "-F", "pftn"];
    // lsof can exit with 1 after a complete listing. This process is always in it, so no output is a failure.
    const { stdout } = await promisify(execFile)("/usr/sbin/lsof", args, {
      maxBuffer: 256 * 1024 * 1024,
      timeout: 60_000,
    }).catch((error: { stdout?: string; killed?: boolean }) => ({
      stdout: error.killed ? "" : (error.stdout ?? ""),
    }));
    if (!stdout) throw new RecoveryError("Could not check for running processes with lsof.");
    let pid = 0;
    let fd = "";
    let type = "";
    for (const line of stdout.split("\n")) {
      const value = line.slice(1);
      if (line[0] === "p") pid = Number(value);
      else if (line[0] === "f") [fd, type] = [value, ""];
      else if (line[0] === "t") type = value;
      else if (line[0] === "n" && /^\d/.test(fd) && type !== "DIR" && pid !== process.pid)
        if (contains(folder, value)) users.add(pid);
    }
  } else throw new RecoveryError("Backup and restore support Linux and macOS.");
  return [...users];
}

/**
 * Proves that nothing uses the home, and keeps Zorro from starting on it until `release`.
 *
 * The lease stops Zorro, and the locks on the databases stop everything else that opens them. `unlock` gives up only
 * the locks, for a home that is about to be moved. While they are held this process must not open the database files in
 * any other way: closing such a handle would drop SQLite's POSIX locks. `damaged` lets a home that is about to be
 * replaced have broken databases.
 */
export async function lockHome(home: string, { damaged = false } = {}) {
  const stats = await statOf(home);
  if (!stats?.isDirectory()) throw new RecoveryError(`${home} is not a folder.`);
  if (stats.uid !== process.getuid?.())
    throw new RecoveryError(`${home} belongs to another user. Run this as the user that runs Zorro.`);
  const names = await readdir(home);
  if (!names.includes("config.yaml") && !names.some(isDatabase))
    throw new RecoveryError(`${home} does not look like a Zorro Home.`);

  let lease: () => void;
  try {
    lease = acquireLease(home);
  } catch (error) {
    throw new RecoveryError((error as Error).message);
  }
  const databases = new Map<string, DatabaseSync>();
  const unlock = () => {
    for (const database of databases.values()) database.close();
    databases.clear();
  };
  const release = () => {
    try {
      unlock();
    } finally {
      lease();
    }
  };
  /** Finds what SQLite's locks do not: Chromium, an idle database without a WAL, and what an old version left running. */
  const checkUnused = async () => {
    const users = await processesUsing(home);
    if (users.length)
      throw new RecoveryError(
        `${home} is in use by process ${users.join(", ")}. Stop Zorro and the action relay first. If that does not help, see deploy/recovery.md.`,
      );
  };
  try {
    for (const name of names.filter(isDatabase)) {
      const path = join(home, name);
      if (!(await lstat(path)).isFile()) throw new RecoveryError(`${path} is not a regular file.`);
      const database = new DatabaseSync(path);
      databases.set(name, database);
      try {
        // An open WAL database keeps a shared lock even when idle, so this fails while anyone has it open.
        // The mode keeps the lock after the commit.
        database.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT");
      } catch (error) {
        const code = ((error as { errcode?: number }).errcode ?? 0) & 0xff;
        if (code === 5 || code === 6)
          throw new RecoveryError(`${path} is in use. Stop Zorro and the action relay first.`);
        if (!damaged) throw new RecoveryError(`${path} cannot be read: ${(error as Error).message}`);
      }
    }
    await checkUnused();
    return { databases, checkUnused, unlock, release };
  } catch (error) {
    release();
    throw error;
  }
}

export async function createBackup(options: {
  home: string;
  output: string;
  skipLinks?: boolean;
  /** For a move to another kind of system. Not complete: the manifest lists what was left out. */
  portable?: boolean;
}) {
  const { portable = false } = options;
  const home = await realpath(options.home).catch(() => {
    throw new RecoveryError(`${options.home} does not exist.`);
  });
  const output = await placeOf(options.output);
  if (await statOf(output)) throw new RecoveryError(`${output} already exists. Choose a new name.`);
  if (contains(home, output)) throw new RecoveryError("Put the backup outside Zorro Home.");

  const { databases, release } = await lockHome(home);
  let stage: string | undefined;
  try {
    const omitted = new Set<string>();
    const omit = (path: string, names?: string[]) => {
      if (!portable || (isPortable(path, names) && !CLIP_RUN.test(path))) return false;
      omitted.add(path);
      return true;
    };
    const look = async () =>
      (await walk(home, omit)).filter(({ path }) => !isTransient(path) && path !== LEASE);
    const found = await look();
    const skipped = found
      .filter(({ stats }) => !stats.isFile() && !stats.isDirectory())
      .map(({ path }) => path);
    if (skipped.length && !options.skipLinks)
      throw new RecoveryError(
        `Links and special files cannot be backed up. Remove them, or leave them out with --skip-links:\n${skipped.map((path) => `  ${JSON.stringify(path)}`).join("\n")}`,
      );

    stage = await mkdtemp(`${output}.partial-`);
    const data = join(stage, "data");
    await mkdir(data, { mode: 0o700 });
    const entries: Entry[] = [];
    for (const { path, stats } of found) {
      const copy = join(data, path);
      const database = databases.get(path);
      if (stats.isDirectory()) {
        await mkdir(copy, { mode: 0o700 });
        entries.push({ path, kind: "folder" });
      } else if (database) {
        await backup(database, copy, { rate: 4096 });
        await chmod(copy, 0o600);
        checkDatabase(copy);
        entries.push({ path, kind: "file", mode: 0o600, ...(await transfer(copy)) });
      } else if (stats.isFile())
        entries.push({
          path,
          kind: "file",
          mode: stats.mode & 0o700,
          ...(await transfer(join(home, path), copy)),
        });
    }

    const state = (items: typeof found) =>
      items
        .filter(({ path }) => !databases.has(path))
        .map(({ path, stats }) => `${path}\0${stats.ino} ${stats.size} ${stats.mtimeMs} ${stats.ctimeMs}`)
        .join("\0");
    if (state(found) !== state(await look()))
      throw new RecoveryError(
        "Zorro Home changed during the backup. Stop everything that uses it and retry.",
      );

    const manifest: Manifest = {
      format: "zorro-home-backup",
      version: 1,
      createdAt: new Date().toISOString(),
      platform: PLATFORM,
      entries,
      skipped,
      ...(portable ? { portable, omitted: [...omitted].sort() } : {}),
    };
    await writeFile(join(stage, "manifest.json"), `${JSON.stringify(manifest, null, 1)}\n`, {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
    const { sha256 } = await transfer(join(stage, "manifest.json"));
    await writeFile(join(stage, "manifest.sha256"), `${sha256}  manifest.json\n`, {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
    await verifyBackup(stage, sha256);
    await syncFolder(stage);
    // A rename never replaces a folder that has something in it.
    await rename(stage, output);
    stage = undefined;
    await syncFolder(dirname(output));
    return { output, digest: sha256, manifest };
  } finally {
    release();
    if (stage) await rm(stage, { recursive: true, force: true });
  }
}

/** A manifest can come from anywhere, so each path is checked before it is used. */
function parseManifest(text: string): Manifest {
  const bad = (what: string) => new RecoveryError(`The manifest is not valid: ${what}.`);
  let value: Partial<Manifest> | null;
  try {
    value = JSON.parse(text);
  } catch {
    throw bad("it is not JSON");
  }
  if (value?.format !== "zorro-home-backup" || value.version !== 1) throw bad("unknown format or version");
  const { entries, skipped, createdAt, platform, portable, omitted } = value;
  if (
    portable === undefined
      ? omitted !== undefined
      : portable !== true || !Array.isArray(omitted) || !omitted.every((path) => typeof path === "string")
  )
    throw bad("it does not say clearly whether it is portable");
  if (
    !Array.isArray(entries) ||
    !Array.isArray(skipped) ||
    !skipped.every((path) => typeof path === "string") ||
    typeof createdAt !== "string" ||
    typeof platform !== "string"
  )
    throw bad("a field is missing");

  const kinds = new Map<string, string>([["", "folder"]]);
  for (const entry of entries) {
    const path: unknown = entry?.path;
    if (
      typeof path !== "string" ||
      !path.isWellFormed() ||
      path.includes("\0") ||
      path.split("/").some((part) => part === "" || part === "." || part === "..") ||
      isTransient(path)
    )
      throw bad(`unsafe path ${JSON.stringify(path)}`);
    const folder = path.slice(0, Math.max(0, path.lastIndexOf("/")));
    if (portable && (!isPortable(path) || isOldDatabase(folder, [basename(path)])))
      throw bad(`a portable backup must not have ${JSON.stringify(path)}`);
    if (kinds.has(path)) throw bad(`${JSON.stringify(path)} is listed twice`);
    if (kinds.get(folder) !== "folder") throw bad(`${JSON.stringify(path)} has no folder`);
    if (
      entry.kind !== "folder" &&
      (entry.kind !== "file" ||
        !Number.isSafeInteger(entry.size) ||
        entry.size < 0 ||
        !Number.isInteger(entry.mode) ||
        (entry.mode & 0o700) !== entry.mode ||
        typeof entry.sha256 !== "string" ||
        !DIGEST.test(entry.sha256))
    )
      throw bad(`wrong details for ${JSON.stringify(path)}`);
    kinds.set(path, entry.kind);
  }
  return value as Manifest;
}

/** Checks a whole backup without changing it. `digest` proves it is the one whose digest was written down. */
export async function verifyBackup(path: string, digest?: string) {
  const root = await placeOf(path);
  for (const folder of [root, join(root, "data")])
    if (!(await statOf(folder))?.isDirectory())
      throw new RecoveryError(`${folder} is not a folder of a Zorro backup.`);
  if (digest !== undefined && !DIGEST.test(digest))
    throw new RecoveryError("Expected a digest of 64 lowercase hexadecimal digits.");

  const read = async (name: string, limit: number) => {
    const file = join(root, name);
    const stats = await statOf(file);
    if (!stats?.isFile() || stats.size > limit)
      throw new RecoveryError(`${file} is missing or not usable. The backup may be incomplete.`);
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      return await handle.readFile();
    } finally {
      await handle.close();
    }
  };
  const bytes = await read("manifest.json", MAX_MANIFEST);
  const actual = createHash("sha256").update(bytes).digest("hex");
  if ((await read("manifest.sha256", 1024)).toString("utf8") !== `${actual}  manifest.json\n`)
    throw new RecoveryError("The manifest does not match manifest.sha256.");
  if (digest !== undefined && digest !== actual)
    throw new RecoveryError("The manifest does not match the digest you gave.");
  const manifest = parseManifest(bytes.toString("utf8"));

  const data = join(root, "data");
  const expected = new Map(manifest.entries.map((entry) => [entry.path, entry]));
  for (const { path, stats } of await walk(data)) {
    const kind = stats.isFile() ? "file" : stats.isDirectory() ? "folder" : "other";
    if (expected.get(path)?.kind !== kind)
      throw new RecoveryError(`The backup has an unexpected item: ${JSON.stringify(path)}`);
    expected.delete(path);
  }
  for (const path of expected.keys())
    throw new RecoveryError(`The backup is missing ${JSON.stringify(path)}`);
  for (const entry of manifest.entries)
    if (entry.kind === "file") assertCopied(entry, await transfer(join(data, entry.path)));
  return { root, digest: actual, manifest };
}

export function assertCopied(
  entry: Extract<Entry, { kind: "file" }>,
  copied: { size: number; sha256: string },
) {
  if (entry.size !== copied.size || entry.sha256 !== copied.sha256)
    throw new RecoveryError(`${JSON.stringify(entry.path)} does not match the manifest.`);
}

/** Runs a command line when its file is the program, and shows a refusal without a stack trace. */
export async function runAsProgram(url: string, main: () => Promise<void>) {
  if (!process.argv[1] || url !== pathToFileURL(await realpath(process.argv[1])).href) return;
  try {
    await main();
  } catch (error) {
    const expected =
      error instanceof RecoveryError || (error instanceof Error && "code" in error && error.code);
    console.error(expected ? (error as Error).message : error);
    process.exitCode = 1;
  }
}

const USAGE = `Usage:
  node scripts/backup.ts --output FOLDER [--home FOLDER] [--skip-links] [--portable]
  node scripts/backup.ts --verify FOLDER [--digest SHA256]`;

await runAsProgram(import.meta.url, async () => {
  const { values } = parseArgs({
    options: {
      output: { type: "string" },
      home: { type: "string" },
      "skip-links": { type: "boolean" },
      portable: { type: "boolean" },
      verify: { type: "string" },
      digest: { type: "string" },
    },
  });
  if (values.verify && !values.output && !values.portable) {
    const { manifest, digest } = await verifyBackup(values.verify, values.digest);
    const kind = manifest.portable ? "portable backup" : "backup";
    console.log(`The ${kind} of ${manifest.createdAt} is intact: ${manifest.entries.length} items.`);
    console.log(`Digest: ${digest}`);
  } else if (values.output && !values.verify) {
    const { output, manifest, digest } = await createBackup({
      home: values.home ?? defaultHome(),
      output: values.output,
      skipLinks: values["skip-links"],
      portable: values.portable,
    });
    console.log(`Backed up and verified ${manifest.entries.length} items in ${output}`);
    for (const path of [...manifest.skipped, ...(manifest.omitted ?? [])])
      console.log(`Left out: ${JSON.stringify(path)}`);
    console.log(`Digest: ${digest}`);
    console.log(
      manifest.portable
        ? "Keep the digest somewhere else. The backup is not encrypted and still contains secrets, such as the links to your Spaces and any in your chats, files or config.yaml. Protect it like a complete backup. It is not a complete backup: keep the old home, and see deploy/recovery.md for what was left out."
        : "Keep the digest somewhere else. The backup is not encrypted and contains your secrets.",
    );
  } else throw new RecoveryError(USAGE);
});
