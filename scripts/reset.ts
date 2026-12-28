/**
 * Starts a Zorro Home over, offline. Nothing is deleted: the whole home is renamed to a private folder next to it, and a
 * new home gets copies of the settings and keys. Without the exact confirmation this only says what it would do, and
 * writes nothing.
 */
import { chmod, mkdtemp, readdir, realpath, rename, rm, rmdir } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { contains, lockHome, RecoveryError, runAsProgram, statOf, syncFolder, transfer } from "./backup.ts";

/** What the new home starts with: the settings, and the keys of the owner. Everything else is data. */
export const KEPT = ["config.yaml", "secrets.env", "app.env", "backend.env"];
/** Every home that Zorro has started on has both. One alone could be a folder of something else. */
const REQUIRED = ["config.yaml", "zorro.sqlite"];
/** Signs of a project or a backup, which can have files with the same names as a home. */
const FOREIGN = [".git", "package.json", "manifest.sha256"];
/** Folders that this program or a restore put aside or left unfinished. */
const ASIDE = /\.(before-reset|before-restore|reset|restore)-/;

/** The text to give with --confirm. It names the home, so it cannot be reused for another. */
export const confirmation = (home: string) => `reset ${home}`;

/** Refuses everything that is not clearly a Zorro Home, and lists what is in it. Only reads. */
async function inspect(home: string) {
  if (!isAbsolute(home)) throw new RecoveryError("Name the home with its full path, starting with a slash.");
  if (resolve(home) !== home) throw new RecoveryError(`Write the path of the home as ${resolve(home)}`);
  const stats = await statOf(home);
  if (!stats) throw new RecoveryError(`${home} does not exist.`);
  if (!stats.isDirectory())
    throw new RecoveryError(`${home} is a link or a file. Name the real folder of the home.`);
  const real = await realpath(home);
  if (real !== home) throw new RecoveryError(`The path goes through a link. The real path is ${real}`);

  const project = await realpath(join(import.meta.dirname, ".."));
  if (contains(home, project) || contains(project, home))
    throw new RecoveryError(`${home} overlaps the Zorro program at ${project}.`);
  // HOME can be set to anything, so the account's own entry counts too.
  for (const folder of [homedir(), userInfo().homedir])
    if (contains(home, await realpath(folder).catch(() => folder)))
      throw new RecoveryError(`${home} is or contains your home folder. Name the Zorro Home itself.`);

  const names = (await readdir(home)).sort();
  for (const name of REQUIRED)
    if (!names.includes(name) || !(await statOf(join(home, name)))?.isFile())
      throw new RecoveryError(
        `${home} is not a Zorro Home that has been used: it has no regular file ${name}. Nothing to reset.`,
      );
  const foreign = names.find((name) => FOREIGN.includes(name));
  if (foreign) throw new RecoveryError(`${home} has ${foreign}, so it may be something else.`);
  if (ASIDE.test(basename(home)) || (await statOf(join(dirname(home), "manifest.sha256"))))
    throw new RecoveryError(`${home} looks like a backup or a home that was put aside.`);

  const kept = KEPT.filter((name) => names.includes(name));
  for (const name of kept)
    if (!(await statOf(join(home, name)))?.isFile())
      throw new RecoveryError(`${join(home, name)} is a link or not a file. Make it a regular file.`);
  return { names, kept };
}

/** Removes an unfinished new home by the names it can have, so this can never reach anything else. */
async function discard(stage: string) {
  for (const name of KEPT) await rm(join(stage, name), { force: true });
  await rmdir(stage);
}

/** Without `confirm` nothing is written, and the result has no `recovery`. */
export async function resetHome({ home, confirm }: { home: string; confirm?: string }) {
  const { names, kept } = await inspect(home);
  if (confirm === undefined) return { home, names, kept, recovery: undefined };
  if (confirm !== confirmation(home))
    throw new RecoveryError(`Nothing was changed. The confirmation must be exactly: ${confirmation(home)}`);

  // Held until the new home is in place. It moves along with the old home, which it belongs to.
  const lock = await lockHome(home, { damaged: true });
  let stage: string | undefined;
  try {
    // Next to the home, so that both moves are renames on one file system.
    stage = await mkdtemp(`${home}.reset-`);
    for (const name of kept) await transfer(join(home, name), join(stage, name));
    await syncFolder(stage);

    await lock.checkUnused();
    const recovery = `${home}.before-reset-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    if (await statOf(recovery)) throw new RecoveryError(`${recovery} already exists.`);
    await chmod(home, 0o700);
    // SQLite removes its side files by name when it closes, and soon that name belongs to the new home.
    lock.unlock();
    await rename(home, recovery);
    try {
      // This replaces an empty folder, and fails if anything has appeared in it.
      await rename(stage, home);
    } catch (cause) {
      const reason = (cause as Error).message;
      await rename(recovery, home).catch(() => {
        throw new RecoveryError(
          `The reset failed: ${reason}\nNothing was deleted. Your whole home is at ${recovery}\nMove whatever is at ${home} away, then rename that folder back.`,
          { cause },
        );
      });
      throw new RecoveryError(`The reset failed and was undone: ${reason}`, { cause });
    }
    stage = undefined;
    await syncFolder(dirname(home));
    return { home, names, kept, recovery };
  } finally {
    lock.release();
    if (stage) await discard(stage);
  }
}

const USAGE = `Usage:
  node scripts/reset.ts --home /FULL/PATH [--confirm "reset /FULL/PATH"]

ZORRO_HOME can name the home instead of --home. There is no default.
Without --confirm this only shows what would happen.`;

await runAsProgram(import.meta.url, async () => {
  const { values } = parseArgs({ options: { home: { type: "string" }, confirm: { type: "string" } } });
  const fromEnvironment = process.env.ZORRO_HOME || undefined;
  const home = values.home ?? fromEnvironment;
  if (!home) throw new RecoveryError(USAGE);
  if (fromEnvironment !== undefined && fromEnvironment !== home)
    throw new RecoveryError("--home and ZORRO_HOME name different folders. Make them the same.");

  const { names, kept, recovery } = await resetHome({ home, confirm: values.confirm });
  const list = (items: string[]) => items.map((name) => `  ${JSON.stringify(name)}`).join("\n");
  if (recovery) {
    console.log(`Reset ${home}\nEverything that was in it is now in ${recovery}`);
    console.log(`Copied to the new home:\n${list(kept)}`);
    console.log("Nothing was deleted. That folder still has your data and keys, so keep it private.");
  } else {
    console.log("Dry run. Nothing was changed, and it was not checked whether Zorro is running.");
    console.log(`Would move everything to ${home}.before-reset-TIME:\n${list(names)}`);
    console.log(`Would copy these to a new home:\n${list(kept)}`);
    console.log(`Stop Zorro, then confirm with: --confirm "${confirmation(home)}"`);
  }
});
