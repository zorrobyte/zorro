/** The archive's files on disk: private, never reached through a link, and only ever replaced as a whole. */
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, type FileHandle, lstat, mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { ArchiveError, FOLDER, isDate } from "./archive-format.ts";

const MAX_FILE = 8 * 1024 * 1024;
/** What a crash can leave behind. Nothing else in the folder is ever removed. */
const TEMPORARY = /^\.(?:\d{4}-\d{2}-\d{2}\.md|MEMORY\.md|USER\.md|\.forget\.json)\.[0-9a-f-]{36}\.tmp$/;

/** Someone else, such as the owner in an editor, changed a file since it was read. */
export class Changed extends Error {}

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;

export class Files {
  private readonly home: string;
  private readonly folder: string;
  /** The last content of each file, with what the file looked like then. */
  private readonly cache = new Map<string, { stamp: string; text: string }>();

  constructor(home: string) {
    this.home = home;
    this.folder = join(home, FOLDER);
  }

  async prepare(): Promise<void> {
    await mkdir(this.folder, { recursive: true, mode: 0o700 });
    await this.checkFolder();
    await chmod(this.folder, 0o700);
    for (const name of await readdir(this.folder))
      if (TEMPORARY.test(name)) await rm(join(this.folder, name), { force: true });
  }

  private async checkFolder(): Promise<void> {
    if (!(await lstat(this.folder)).isDirectory()) throw new ArchiveError(`${FOLDER} is not a folder`);
  }

  /** The content of every dated source by its path, oldest first. */
  async sources(): Promise<Map<string, string>> {
    await this.checkFolder();
    const found = new Map<string, string>();
    for (const name of (await readdir(this.folder)).sort()) {
      if (!name.endsWith(".md") || !isDate(name.slice(0, -3))) continue;
      const path = `${FOLDER}/${name}`;
      const text = await this.read(path);
      if (text !== undefined) found.set(path, text);
    }
    return found;
  }

  /** Undefined when there is no such file. */
  async read(path: string): Promise<string | undefined> {
    let handle: FileHandle;
    try {
      const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
      handle = await open(join(this.home, path), flags);
    } catch (error) {
      if (codeOf(error) === "ENOENT") {
        this.cache.delete(path);
        return undefined;
      }
      throw codeOf(error) === "ELOOP" ? new ArchiveError(`${path} is a link`) : error;
    }
    try {
      const stats = await handle.stat({ bigint: true });
      if (!stats.isFile()) throw new ArchiveError(`${path} is not a file`);
      if (stats.size > MAX_FILE) throw new ArchiveError(`${path} is too large`);
      if (stats.mode & 0o077n) await handle.chmod(0o600);
      const stamp = [stats.dev, stats.ino, stats.size, stats.mtimeNs, stats.ctimeNs].join(":");
      const known = this.cache.get(path);
      if (known?.stamp === stamp) return known.text;
      const bytes = await handle.readFile();
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      } catch {
        // Writing it back would lose what could not be read.
        throw new ArchiveError(`${path} is not UTF-8 text`);
      }
      this.cache.set(path, { stamp, text });
      return text;
    } finally {
      await handle.close();
    }
  }

  /** Puts `after` in place of `before`, which is undefined for a new file. A crash leaves the one or the other. */
  async replace(path: string, before: string | undefined, after: string): Promise<void> {
    if (Buffer.byteLength(after) > MAX_FILE) throw new ArchiveError(`${path} is full`);
    const target = join(this.home, path);
    const temporary = join(this.folder, `.${basename(path)}.${randomUUID()}.tmp`);
    try {
      const handle = await open(temporary, "wx", 0o600);
      try {
        await handle.writeFile(after);
        await handle.sync();
      } finally {
        await handle.close();
      }
      if ((await this.read(path)) !== before) throw new Changed();
      await rename(temporary, target);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {});
      throw error;
    }
    await syncFolder(dirname(target));
  }

  async remove(path: string): Promise<void> {
    await rm(join(this.home, path), { force: true });
    this.cache.delete(path);
    await syncFolder(dirname(join(this.home, path)));
  }
}

/** Makes a change of names survive a power cut, where the file system supports it. */
async function syncFolder(path: string): Promise<void> {
  const handle = await open(path, "r").catch(() => undefined);
  await handle?.sync().catch(() => {});
  await handle?.close();
}
