/**
 * Offline export of Zorro Home, and verification of the result.
 *
 * A backup is a private folder: `data/` holds the files, `manifest.json` lists every one with its SHA-256, and
 * `manifest.sha256` covers the manifest. Nothing is followed, guessed or left out silently.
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

export type Entry =
  | { path: string; kind: "folder" }
  | { path: string; kind: "file"; mode: number; size: number; sha256: string };

export interface Manifest {
  format: "zorro-home-backup";
  version: 1;
  createdAt: string;
  /** Hindsight's PostgreSQL files only work on the kind of system that wrote them. */
  platform: string;
  entries: Entry[];
  /** Links and special files that were left out because the operator chose to. */
  skipped: string[];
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

/** Everything below a folder, parents first. Links are reported and never followed. */
async function walk(root: string) {
  const found: { path: string; stats: Stats }[] = [];
  const visit = async (folder: string) => {
    const names = (await readdir(join(root, folder), { encoding: "buffer" })).map((raw) => {
      const name = raw.toString("utf8");
      if (!Buffer.from(name).equals(raw))
        throw new RecoveryError(`A name in ${join(root, folder)} is not valid UTF-8. Rename it first.`);
      return name;
    });
    for (const name of names.sort()) {
      const path = folder ? `${folder}/${name}` : name;
      const stats = await lstat(join(root, path));
      found.push({ path, stats });
      if (stats.isDirectory()) await visit(path);
    }
  };
  await visit("");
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
 * Proves that nothing uses the home, and keeps Zorro from opening its databases until `release`.
 *
 * While the locks are held this process must not open the database files in any other way: closing such a handle
 * would drop SQLite's POSIX locks. `damaged` lets a home that is about to be replaced have broken databases.
 */
export async function lockHome(home: string, { damaged = false } = {}) {
  const stats = await statOf(home);
  if (!stats?.isDirectory()) throw new RecoveryError(`${home} is not a folder.`);
  if (stats.uid !== process.getuid?.())
    throw new RecoveryError(`${home} belongs to another user. Run this as the user that runs Zorro.`);
  const names = await readdir(home);
  if (!names.includes("config.yaml") && !names.some(isDatabase))
    throw new RecoveryError(`${home} does not look like a Zorro Home.`);

  const databases = new Map<string, DatabaseSync>();
  const release = () => {
    for (const database of databases.values()) database.close();
    databases.clear();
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
          throw new RecoveryError(`${path} is in use. Stop Zorro, Hindsight and the action relay first.`);
        if (!damaged) throw new RecoveryError(`${path} cannot be read: ${(error as Error).message}`);
      }
    }
    // Finds what SQLite's locks do not: PostgreSQL, Chromium, and an idle database without a WAL.
    const users = await processesUsing(home);
    if (users.length)
      throw new RecoveryError(
        `${home} is in use by process ${users.join(", ")}. Stop Zorro, Hindsight and the action relay first.`,
      );
    return { databases, release };
  } catch (error) {
    release();
    throw error;
  }
}

export async function createBackup(options: { home: string; output: string; skipLinks?: boolean }) {
  const home = await realpath(options.home).catch(() => {
    throw new RecoveryError(`${options.home} does not exist.`);
  });
  const output = await placeOf(options.output);
  if (await statOf(output)) throw new RecoveryError(`${output} already exists. Choose a new name.`);
  if (contains(home, output)) throw new RecoveryError("Put the backup outside Zorro Home.");

  const { databases, release } = await lockHome(home);
  let stage: string | undefined;
  try {
    const found = (await walk(home)).filter(({ path }) => !isTransient(path));
    if (found.some(({ path }) => /^hindsight\/(.*\/)?postmaster\.pid$/.test(path)))
      throw new RecoveryError("Hindsight's PostgreSQL was not shut down cleanly. See deploy/recovery.md.");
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
        .filter(({ path }) => !databases.has(path) && !isTransient(path))
        .map(({ path, stats }) => `${path}\0${stats.ino} ${stats.size} ${stats.mtimeMs} ${stats.ctimeMs}`)
        .join("\0");
    if (state(found) !== state(await walk(home)))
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
  const { entries, skipped, createdAt, platform } = value;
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
    if (kinds.has(path)) throw bad(`${JSON.stringify(path)} is listed twice`);
    if (kinds.get(path.slice(0, Math.max(0, path.lastIndexOf("/")))) !== "folder")
      throw bad(`${JSON.stringify(path)} has no folder`);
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
  node scripts/backup.ts --output FOLDER [--home FOLDER] [--skip-links]
  node scripts/backup.ts --verify FOLDER [--digest SHA256]`;

await runAsProgram(import.meta.url, async () => {
  const { values } = parseArgs({
    options: {
      output: { type: "string" },
      home: { type: "string" },
      "skip-links": { type: "boolean" },
      verify: { type: "string" },
      digest: { type: "string" },
    },
  });
  if (values.verify && !values.output) {
    const { manifest, digest } = await verifyBackup(values.verify, values.digest);
    console.log(`The backup of ${manifest.createdAt} is intact: ${manifest.entries.length} items.`);
    console.log(`Digest: ${digest}`);
  } else if (values.output && !values.verify) {
    const { output, manifest, digest } = await createBackup({
      home: values.home ?? defaultHome(),
      output: values.output,
      skipLinks: values["skip-links"],
    });
    console.log(`Backed up and verified ${manifest.entries.length} items in ${output}`);
    for (const path of manifest.skipped) console.log(`Left out: ${JSON.stringify(path)}`);
    console.log(`Digest: ${digest}`);
    console.log("Keep the digest somewhere else. The backup is not encrypted and contains your secrets.");
  } else throw new RecoveryError(USAGE);
});
