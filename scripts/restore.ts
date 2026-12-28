/** Restores a Zorro Home from a backup made by backup.ts. An existing home is moved aside, never deleted. */
import { mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import {
  assertCopied,
  checkDatabase,
  contains,
  defaultHome,
  lockHome,
  PLATFORM,
  placeOf,
  RecoveryError,
  runAsProgram,
  statOf,
  syncFolder,
  transfer,
  verifyBackup,
} from "./backup.ts";

export async function restoreBackup(options: {
  from: string;
  home: string;
  /** The digest that was printed when the backup was made. */
  digest?: string;
  /** Move an existing home aside and put the backup in its place. */
  replace?: boolean;
  /** Restore Hindsight's PostgreSQL files on another kind of system, where they may not work. */
  anyPlatform?: boolean;
}) {
  const home = await placeOf(options.home);
  const existing = await statOf(home);
  if (existing && !existing.isDirectory())
    throw new RecoveryError(`${home} is a link or a file. Name the real folder to restore to.`);
  const occupied = existing !== undefined && (await readdir(home)).length > 0;
  if (occupied && !options.replace)
    throw new RecoveryError(
      `${home} is not empty. Restore somewhere else, or use --replace to move it aside first.`,
    );
  const from = await placeOf(options.from);
  if (contains(from, home) || contains(home, from))
    throw new RecoveryError("The backup and the restored home must not be inside each other.");
  const checkIdle = async () => (await lockHome(home, { damaged: true })).release();
  if (occupied) await checkIdle();

  const { root, manifest } = await verifyBackup(from, options.digest);
  if (
    manifest.platform !== PLATFORM &&
    !options.anyPlatform &&
    manifest.entries.some(({ path }) => path.startsWith("hindsight/"))
  )
    throw new RecoveryError(
      `Hindsight's memory was stored on ${manifest.platform} and this is ${PLATFORM}. PostgreSQL files do not move between the two. See deploy/recovery.md before using --any-platform.`,
    );

  // Next to the home, so that the last step is a rename on one file system.
  let stage: string | undefined = await mkdtemp(`${home}.restore-`);
  let previous: string | undefined;
  try {
    for (const entry of manifest.entries) {
      const target = join(stage, entry.path);
      if (entry.kind === "folder") await mkdir(target, { mode: 0o700 });
      // Checked again: this is what was written, not what verification saw.
      else assertCopied(entry, await transfer(join(root, "data", entry.path), target, entry.mode));
    }
    for (const { path } of manifest.entries)
      if (/^[^/]+\.sqlite$/.test(path)) checkDatabase(join(stage, path));
    for (const entry of manifest.entries)
      if (entry.kind === "folder") await syncFolder(join(stage, entry.path));
    await syncFolder(stage);

    if (occupied) {
      await checkIdle();
      previous = `${home}.before-restore-${new Date().toISOString().replace(/[:.]/g, "-")}`;
      if (await statOf(previous)) throw new RecoveryError(`${previous} already exists.`);
      await rename(home, previous);
    }
    try {
      // This replaces an empty folder, and fails if anything has appeared in it.
      await rename(stage, home);
    } catch (error) {
      if (previous)
        await rename(previous, home).catch(() => {
          throw new RecoveryError(`The restore failed. Your previous home is safe at ${previous}`);
        });
      throw error;
    }
    stage = undefined;
    await syncFolder(dirname(home));
    return { home, previous, manifest };
  } finally {
    if (stage) await rm(stage, { recursive: true, force: true });
  }
}

const USAGE = `Usage:
  node scripts/restore.ts --from FOLDER [--home FOLDER] [--digest SHA256] [--replace] [--any-platform]`;

await runAsProgram(import.meta.url, async () => {
  const { values } = parseArgs({
    options: {
      from: { type: "string" },
      home: { type: "string" },
      digest: { type: "string" },
      replace: { type: "boolean" },
      "any-platform": { type: "boolean" },
    },
  });
  if (!values.from) throw new RecoveryError(USAGE);
  const { home, previous, manifest } = await restoreBackup({
    from: values.from,
    home: values.home ?? defaultHome(),
    digest: values.digest,
    replace: values.replace,
    anyPlatform: values["any-platform"],
  });
  console.log(`Restored the backup of ${manifest.createdAt} to ${home}`);
  if (previous) console.log(`The previous home is at ${previous}`);
  for (const path of manifest.skipped) console.log(`Not in the backup: ${JSON.stringify(path)}`);
});
