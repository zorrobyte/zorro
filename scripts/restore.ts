/** Restores a Zorro Home from a backup made by backup.ts. An existing home is moved aside, never deleted. */
import { mkdir, mkdtemp, readdir, readFile, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";
import { parse } from "yaml";
import {
  assertCopied,
  checkDatabase,
  contains,
  defaultHome,
  lockHome,
  placeOf,
  RecoveryError,
  runAsProgram,
  statOf,
  syncFolder,
  transfer,
  verifyBackup,
} from "./backup.ts";

/**
 * The settings in config.yaml that name a path or a service on the computer they were written for. Only their names:
 * a value could be private. This is advice, so a file that cannot be read is not an error.
 */
async function hostSettings(home: string): Promise<string[]> {
  const found: string[] = [];
  const visit = (value: unknown, name: string) => {
    if (typeof value === "string") {
      const local = /^https?:\/\/(localhost|127\.[\d.]+|\[::1\])([:/]|$)/i.test(value);
      if (local || isAbsolute(value) || value.startsWith("~/")) found.push(name);
    } else if (value !== null && typeof value === "object")
      for (const [key, item] of Object.entries(value)) visit(item, name ? `${name}.${key}` : key);
  };
  try {
    visit(parse(await readFile(join(home, "config.yaml"), "utf8")), "");
  } catch {
    return [];
  }
  return found;
}

export async function restoreBackup(options: {
  from: string;
  home: string;
  /** The digest that was printed when the backup was made. */
  digest?: string;
  /** Move an existing home aside and put the backup in its place. */
  replace?: boolean;
  /** The backup is a portable one, and the operator knows that it is not complete. */
  portable?: boolean;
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

  // Held until the new home is in place, so that neither Zorro nor a second restore can get in between.
  const lock = occupied ? await lockHome(home, { damaged: true }) : undefined;
  let stage: string | undefined;
  try {
    const { root, manifest } = await verifyBackup(from, options.digest);
    if (manifest.portable && !options.portable)
      throw new RecoveryError(
        "This is a portable backup. It is not complete: it has no browser profile, service env files or logs. Use --portable to restore it, and see deploy/recovery.md for the rest.",
      );
    if (!manifest.portable && options.portable)
      throw new RecoveryError("This is a complete backup, not a portable one. Restore without --portable.");

    // Next to the home, so that the last step is a rename on one file system.
    stage = await mkdtemp(`${home}.restore-`);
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

    let previous: string | undefined;
    if (lock) {
      await lock.checkUnused();
      const aside = `${home}.before-restore-${new Date().toISOString().replace(/[:.]/g, "-")}`;
      if (await statOf(aside)) throw new RecoveryError(`${aside} already exists.`);
      // SQLite removes its side files by name when it closes, and soon that name belongs to the new home.
      lock.unlock();
      await rename(home, aside);
      previous = aside;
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
    return { home, previous, manifest, check: manifest.portable ? await hostSettings(home) : [] };
  } finally {
    lock?.release();
    if (stage) await rm(stage, { recursive: true, force: true });
  }
}

const USAGE = `Usage:
  node scripts/restore.ts --from FOLDER [--home FOLDER] [--digest SHA256] [--replace] [--portable]`;

await runAsProgram(import.meta.url, async () => {
  const { values } = parseArgs({
    options: {
      from: { type: "string" },
      home: { type: "string" },
      digest: { type: "string" },
      replace: { type: "boolean" },
      portable: { type: "boolean" },
    },
  });
  if (!values.from) throw new RecoveryError(USAGE);
  const { home, previous, manifest, check } = await restoreBackup({
    from: values.from,
    home: values.home ?? defaultHome(),
    digest: values.digest,
    replace: values.replace,
    portable: values.portable,
  });
  console.log(`Restored the backup of ${manifest.createdAt} to ${home}`);
  if (previous) console.log(`The previous home is at ${previous}`);
  for (const path of [...manifest.skipped, ...(manifest.omitted ?? [])])
    console.log(`Not in the backup: ${JSON.stringify(path)}`);
  for (const name of check) console.log(`Check for this computer in config.yaml: ${JSON.stringify(name)}`);
  if (manifest.portable)
    console.log(
      "Do not start Zorro yet. Pending tasks, schedules and approvals go on at the first start, so be sure that you checked them on the old host. Write secrets.env again first, see deploy/recovery.md.",
    );
});
