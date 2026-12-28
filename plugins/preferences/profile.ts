/**
 * IDENTITY.md and SOUL.md on disk: private, bounded, never reached through a link, and only ever replaced as a whole.
 * Errors name the file but never quote it.
 */
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, open, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { PreferenceError, replaceWhole } from "./store.ts";

export const PAGES = ["IDENTITY.md", "SOUL.md"] as const;
export type PageFile = (typeof PAGES)[number];
/** The text of both pages. */
export type Profile = Record<PageFile, string>;

/** Far more than either page may hold when it is saved, for one that was written by hand. */
const MAX_BYTES = 256 * 1024;
/** What a crash can leave behind. Nothing else in the home is ever removed. */
const TEMPORARY = /^(?:IDENTITY\.md|SOUL\.md|preferences\.json|avatar\.rgba64)\.[0-9a-f-]{36}\.tmp$/;

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;
const unusable = (name: string, why: string) => new PreferenceError(`${name} ${why}.`, 409);

export const digestOf = (text: string) => createHash("sha256").update(text).digest("hex");

/** The content of a file in the home, or undefined when there is none. */
export async function readText(home: string, name: string): Promise<string | undefined> {
  let handle: FileHandle;
  try {
    // Without waiting, in case it is a pipe.
    handle = await open(join(home, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (codeOf(error) === "ENOENT") return undefined;
    throw unusable(
      name,
      codeOf(error) === "ELOOP" ? "is a link, and links are not followed" : "cannot be read",
    );
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) throw unusable(name, "is not a regular file");
    if (stats.size > MAX_BYTES) throw unusable(name, "is too large");
    if (stats.mode & 0o077) await handle.chmod(0o600);
    try {
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await handle.readFile());
    } catch {
      // Writing it back would lose what could not be read.
      throw unusable(name, "is not UTF-8 text");
    }
  } catch (error) {
    throw error instanceof PreferenceError ? error : unusable(name, "cannot be read");
  } finally {
    await handle.close();
  }
}

export async function readProfile(home: string): Promise<Profile> {
  const read = async (name: PageFile) => {
    const text = await readText(home, name);
    if (text === undefined) throw unusable(name, "is missing. Restart Zorro to create it again");
    return text;
  };
  return { "IDENTITY.md": await read("IDENTITY.md"), "SOUL.md": await read("SOUL.md") };
}

/** Puts `after` in place of `before`, which is undefined for a new file. Refuses when the file holds anything else. */
export const replacePage = (home: string, name: PageFile, before: string | undefined, after: string) =>
  replaceWhole(join(home, name), after, async () => {
    if ((await readText(home, name)) !== before)
      throw unusable(name, "has changed in the meantime. Load it again, then edit it");
  });

/** Removes what an interrupted update left. Only for the process that holds the home. */
export async function removeLeftovers(home: string): Promise<void> {
  for (const name of await readdir(home))
    if (TEMPORARY.test(name)) await rm(join(home, name), { force: true });
}
