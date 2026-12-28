/** Plain files in one folder. Every path is walked from the root without following links. */
import { randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import {
  chmod,
  copyFile,
  type FileHandle,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rm,
  unlink,
} from "node:fs/promises";
import { dirname, join } from "node:path";

export type Author = "owner" | "zorro";
export type Entry = {
  name: string;
  path: string;
  /** "other" is a link, a device or a name this workspace cannot address. It is listed and never opened. */
  kind: "file" | "folder" | "other";
  size: number;
  at: number;
  /** Changes whenever the file does, so an editor can tell that it is out of date. */
  tag: string;
};
export type TrashItem = {
  id: string;
  path: string;
  kind: "file" | "folder";
  size: number;
  at: number;
  by: Author;
};
/** Earlier content of a path, kept when a write replaced it. */
export type Version = {
  id: string;
  path: string;
  size: number;
  at: number;
  replacedAt: number;
  replacedBy: Author;
};
export type FileEvent = {
  at: number;
  by: Author;
  action: "created" | "updated" | "folder" | "moved" | "trashed" | "restored" | "deleted";
  path: string;
  to?: string;
};
export type State = { trash: TrashItem[]; versions: Version[]; events: FileEvent[] };

/** Where the durable records live. A change commits as a whole or not at all. */
export interface Ledger {
  read(): Promise<State>;
  change<T>(update: (state: State) => T): Promise<T>;
}

type Chunks = Iterable<Uint8Array> | AsyncIterable<Uint8Array>;

export const MAX_FILE = 100 * 1024 * 1024;
export const MAX_VERSIONS = 20;
const MAX_VERSION_BYTES = 1024 * 1024 * 1024;
const MAX_VERSION_COUNT = 2_000;
const MAX_EVENTS = 500;
const MAX_ENTRIES = 2_000;
const MAX_PATH = 1_000;
const MAX_DEPTH = 32;
/** Holds the trash, earlier versions and unfinished uploads. Hidden, and out of reach of every path. */
const RESERVED = ".zorro";
const ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export class WorkspaceError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

const missing = () => new WorkspaceError("There is nothing at that path.", 404);
const taken = () => new WorkspaceError("Something with that name is already there.", 409);

const SYSTEM: Record<string, [string, number]> = {
  EACCES: ["The system refused access to that.", 403],
  EPERM: ["The system refused access to that.", 403],
  ENOSPC: ["The disk is full.", 507],
  EDQUOT: ["The disk is full.", 507],
  EINVAL: ["That move is not possible.", 400],
  ENAMETOOLONG: ["That name is too long.", 400],
  EEXIST: ["Something with that name is already there.", 409],
  ENOENT: ["That changed while it was in use. Try again.", 409],
  ENOTDIR: ["That changed while it was in use. Try again.", 409],
  ELOOP: ["Links are not followed.", 409],
};
const codeOf = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code ?? "";

/** The error as something to tell the owner or the model; undefined when it is a fault in the program. */
export function problem(error: unknown): WorkspaceError | undefined {
  if (error instanceof WorkspaceError) return error;
  const known = Object.hasOwn(SYSTEM, codeOf(error)) ? SYSTEM[codeOf(error)] : undefined;
  return known && new WorkspaceError(...known);
}

/** Some file systems ignore case and invisible characters, so the reserved name is compared without them. */
const reserved = (name: string) =>
  name.replace(/\p{Default_Ignorable_Code_Point}/gu, "").toLowerCase() === RESERVED;

const usable = (name: string) =>
  name !== "" &&
  name !== "." &&
  name !== ".." &&
  name.isWellFormed() &&
  !/[\\\p{Cc}]/u.test(name) &&
  Buffer.byteLength(name) <= 255 &&
  !reserved(name);

/** The parts of a path relative to the workspace. An empty path is the workspace itself. */
export function parsePath(path: unknown): string[] {
  if (path === "") return [];
  const parts = typeof path === "string" && path.length <= MAX_PATH ? path.split("/") : [];
  if (!parts.length || parts.length > MAX_DEPTH || !parts.every(usable))
    throw new WorkspaceError("Give a path inside the workspace, such as notes/today.md.");
  return parts;
}

const statOf = (path: string) =>
  lstat(path).catch((error) => {
    if (codeOf(error) === "ENOENT" || codeOf(error) === "ENOTDIR") return undefined;
    throw error;
  });

const kindOf = (stats: Stats): Entry["kind"] =>
  stats.isFile() ? "file" : stats.isDirectory() ? "folder" : "other";
const sameFile = (a: Stats | undefined, b: Stats | undefined) =>
  a !== undefined && b !== undefined && a.ino === b.ino && a.dev === b.dev;
const tagOf = (stats: Stats) => `${stats.ino}-${stats.size}-${stats.mtimeMs}`;
const within = (path: string, folder: string) => path === folder || path.startsWith(`${folder}/`);

const describe = (path: string, stats: Stats): Entry => ({
  name: path.slice(path.lastIndexOf("/") + 1),
  path,
  kind: kindOf(stats),
  size: stats.isFile() ? stats.size : 0,
  at: stats.mtimeMs,
  tag: tagOf(stats),
});

/** Opens a regular file. A link is refused, and a pipe cannot block. */
async function openRegular(full: string): Promise<{ handle: FileHandle; stats: Stats }> {
  const handle = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) throw new WorkspaceError("That is not a file.");
    return { handle, stats };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** Moves without replacing anything. A file is linked first, so not even a race can overwrite. */
async function moveNew(from: string, to: string, stats: Stats) {
  const there = await statOf(to);
  if (there && !(sameFile(there, stats) && from.toLowerCase() === to.toLowerCase())) throw taken();
  // Folders cannot be linked, and a change of case only is the same file on some file systems.
  if (there || !stats.isFile()) return rename(from, to);
  try {
    await link(from, to);
  } catch (error) {
    if (codeOf(error) === "EEXIST") throw taken();
    if (!["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EMLINK"].includes(codeOf(error))) throw error;
    return rename(from, to);
  }
  await unlink(from);
}

/** Makes a rename survive a power cut, where the file system supports it. */
async function syncFolder(path: string) {
  const handle = await open(path, "r").catch(() => undefined);
  await handle?.sync().catch(() => {});
  await handle?.close();
}

/** Drops the versions beyond the limits, oldest first, and returns their ids. */
function prune(state: State, path: string): string[] {
  const drop = new Set(
    state.versions
      .filter((version) => version.path === path)
      .slice(0, -MAX_VERSIONS)
      .map((version) => version.id),
  );
  let bytes = 0;
  let count = 0;
  for (const { id, size } of state.versions.slice().reverse()) {
    if (drop.has(id)) continue;
    bytes += size;
    count++;
    if (count > 1 && (bytes > MAX_VERSION_BYTES || count > MAX_VERSION_COUNT)) drop.add(id);
  }
  if (drop.size) state.versions = state.versions.filter((version) => !drop.has(version.id));
  return [...drop];
}

export type Files = Awaited<ReturnType<typeof openFiles>>;

export async function openFiles(home: string, ledger: Ledger) {
  const root = join(await realpath(home), "workspace");
  const inner = join(root, RESERVED);

  const checked = async (path: string) => {
    if (!(await statOf(path))?.isDirectory())
      throw new WorkspaceError(`${path} must be an ordinary folder, not a link.`, 409);
    return path;
  };
  /** One of the reserved folders, checked again on each use because a command could have replaced it. */
  const store = async (name: "tmp" | "trash" | "versions") => {
    await checked(root);
    await checked(inner);
    return checked(join(inner, name));
  };
  for (const path of [root, inner, ...["tmp", "trash", "versions"].map((name) => join(inner, name))]) {
    await mkdir(path, { mode: 0o700 }).catch((error) => {
      if (codeOf(error) !== "EEXIST") throw error;
    });
    await checked(path);
  }

  let queue: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
    const result = queue.then(work);
    queue = result.catch(() => {});
    return result;
  };
  let held = false;
  /** Whatever walks the workspace runs one at a time, and not while a sandboxed command has it. */
  const locked = async <T>(work: () => Promise<T>): Promise<T> => {
    if (held) throw new WorkspaceError("A command is using the workspace. Try again when it ends.", 409);
    return enqueue(work);
  };

  async function folderAt(parts: string[], create = false): Promise<string> {
    let path = await checked(root);
    for (const part of parts) {
      path = join(path, part);
      if (create)
        await mkdir(path).catch((error) => {
          if (codeOf(error) !== "EEXIST") throw error;
        });
      const stats = await statOf(path);
      if (!stats) throw missing();
      if (stats.isSymbolicLink()) throw new WorkspaceError("Links are not followed.", 409);
      if (!stats.isDirectory()) throw new WorkspaceError(`${JSON.stringify(part)} is not a folder.`, 409);
    }
    return path;
  }

  /** Where a path is on disk, and what is there now. */
  async function locate(path: string, create = false) {
    const parts = parsePath(path);
    const name = parts.pop();
    if (name === undefined) throw new WorkspaceError("Name a file or folder in the workspace.");
    const full = join(await folderAt(parts, create), name);
    return { full, stats: await statOf(full) };
  }

  /** A file or folder that is there and can be moved. */
  async function existing(path: string) {
    const { full, stats } = await locate(path);
    if (!stats) throw missing();
    const kind = kindOf(stats);
    if (kind === "other") throw new WorkspaceError("Links and special files are left alone.", 409);
    return { full, stats, kind };
  }

  const record = (state: State, event: Omit<FileEvent, "at">) => {
    state.events.push({ at: Date.now(), ...event });
    if (state.events.length > MAX_EVENTS) state.events.splice(0, state.events.length - MAX_EVENTS);
  };

  const removeVersions = async (ids: string[]) => {
    if (!ids.length) return;
    const folder = await store("versions");
    for (const id of ids) await rm(join(folder, id), { force: true });
  };

  /** Writes the content to a private file on the same file system, ready to be moved into place. */
  async function stage(source: Chunks): Promise<string> {
    const staged = join(await store("tmp"), randomUUID());
    const handle = await open(staged, "wx", 0o600);
    try {
      let size = 0;
      for await (const chunk of source) {
        size += chunk.byteLength;
        if (size > MAX_FILE)
          throw new WorkspaceError(`Files can be at most ${MAX_FILE / 1024 / 1024} MB.`, 413);
        await handle.appendFile(chunk);
      }
      await handle.sync();
      await handle.close();
      return staged;
    } catch (error) {
      await handle.close().catch(() => {});
      await rm(staged, { force: true });
      throw error;
    }
  }

  /** Keeps what is at a path now. The record commits before the content is replaced, so a crash loses nothing. */
  async function keepVersion(full: string, path: string, stats: Stats, by: Author) {
    const id = randomUUID();
    const copy = join(await store("versions"), id);
    await link(full, copy).catch(() => copyFile(full, copy, constants.COPYFILE_EXCL));
    const dropped = await ledger.change((state) => {
      state.versions.push({
        id,
        path,
        size: stats.size,
        at: stats.mtimeMs,
        replacedAt: Date.now(),
        replacedBy: by,
      });
      return prune(state, path);
    });
    await removeVersions(dropped);
  }

  /**
   * Creates or replaces a file in one step. `base` guards the replacement: null means the path must be free,
   * and a tag means the file must still be the one the tag came from.
   */
  async function write(path: string, source: Chunks, by: Author, base?: string | null): Promise<Entry> {
    if (!parsePath(path).length) throw new WorkspaceError("Name a file in the workspace.");
    const staged = await stage(source);
    try {
      return await locked(async () => {
        // With a tag the file must be there already, so a stale save does not bring back a folder that is gone.
        const { full, stats } = await locate(path, typeof base !== "string");
        if (stats && !stats.isFile()) throw taken();
        if (base === null && stats) throw taken();
        if (typeof base === "string" && (!stats || tagOf(stats) !== base))
          throw new WorkspaceError("The file changed since you opened it.", 409);
        if (stats) {
          await chmod(staged, stats.mode & 0o777);
          await keepVersion(full, path, stats, by);
          await rename(staged, full);
        } else await moveNew(staged, full, await lstat(staged));
        await syncFolder(dirname(full));
        await ledger.change((state) => record(state, { by, action: stats ? "updated" : "created", path }));
        return describe(path, await lstat(full));
      });
    } finally {
      await rm(staged, { force: true });
    }
  }

  async function readVersion(id: string) {
    const version = (await ledger.read()).versions.find((entry) => entry.id === id);
    if (!version) throw new WorkspaceError("That version is no longer kept.", 404);
    return { version, ...(await openRegular(join(await store("versions"), version.id))) };
  }

  return {
    write,
    readVersion,

    /** The folder commands start in, and the one for their temporary files. */
    async workplace() {
      return { tmp: await store("tmp"), cwd: root };
    },

    /**
     * Runs a sandboxed command while nothing here walks the workspace. Otherwise the command could swap a folder for
     * a link between a check and its use, and have Zorro read or write outside for it.
     */
    async exclusive<T>(work: () => Promise<T>): Promise<T> {
      held = true;
      try {
        return await enqueue(work);
      } finally {
        held = false;
      }
    },

    list: (path: string) =>
      locked(async (): Promise<{ entries: Entry[]; truncated: boolean }> => {
        const parts = parsePath(path);
        const folder = await folderAt(parts);
        const names = (await readdir(folder)).filter((name) => !reserved(name)).sort();
        const entries: Entry[] = [];
        for (const name of names.slice(0, MAX_ENTRIES)) {
          const stats = await statOf(join(folder, name));
          if (!stats) continue;
          const entry = describe([...parts, name].join("/"), stats);
          entries.push(usable(name) ? entry : { ...entry, kind: "other" });
        }
        const rank = { folder: 0, file: 1, other: 2 };
        entries.sort(
          (a, b) => rank[a.kind] - rank[b.kind] || a.name.localeCompare(b.name, undefined, { numeric: true }),
        );
        return { entries, truncated: names.length > MAX_ENTRIES };
      }),

    /** Opens a file for reading. The caller closes the handle. */
    read: (path: string) =>
      locked(async () => {
        const { full, stats: before } = await existing(path);
        if (!before.isFile()) throw new WorkspaceError("That is a folder.");
        const opened = await openRegular(full);
        try {
          // Walked again, so a folder that was swapped for a link in between is noticed.
          if (!sameFile((await locate(path)).stats, opened.stats))
            throw new WorkspaceError("That changed while it was in use. Try again.", 409);
          return { ...opened, entry: describe(path, opened.stats) };
        } catch (error) {
          await opened.handle.close();
          throw error;
        }
      }),

    createFolder: (path: string, by: Author) =>
      locked(async () => {
        const { full, stats } = await locate(path, true);
        if (stats) throw taken();
        await mkdir(full);
        await ledger.change((state) => record(state, { by, action: "folder", path }));
        return describe(path, await lstat(full));
      }),

    move: (from: string, to: string, by: Author) =>
      locked(async () => {
        const source = await existing(from);
        if (from === to) throw taken();
        if (within(to, from)) throw new WorkspaceError("A folder cannot be moved into itself.");
        const target = await locate(to, true);
        await moveNew(source.full, target.full, source.stats);
        await syncFolder(dirname(target.full));
        await ledger.change((state) => {
          for (const version of state.versions)
            if (within(version.path, from)) version.path = to + version.path.slice(from.length);
          record(state, { by, action: "moved", path: from, to });
        });
        return describe(to, await lstat(target.full));
      }),

    trash: (path: string, by: Author) =>
      locked(async () => {
        const { full, stats, kind } = await existing(path);
        const id = randomUUID();
        const target = join(await store("trash"), id);
        // Recorded first: a crash can leave a record without an item, never an item nobody can find.
        await ledger.change((state) => {
          state.trash.push({ id, path, kind, size: kind === "file" ? stats.size : 0, at: Date.now(), by });
        });
        try {
          await moveNew(full, target, stats);
        } catch (error) {
          await ledger.change((state) => {
            state.trash = state.trash.filter((item) => item.id !== id);
          });
          throw error;
        }
        await ledger.change((state) => record(state, { by, action: "trashed", path }));
        return { id };
      }),

    /** Puts something back where it was, under a new name if that place is taken. */
    restore: (id: string, by: Author) =>
      locked(async () => {
        const item = (await ledger.read()).trash.find((entry) => entry.id === id);
        const source = item && join(await store("trash"), item.id);
        const stats = source && (await statOf(source));
        if (!item || !source || !stats) throw new WorkspaceError("That is no longer in the trash.", 404);
        const dot = item.kind === "file" ? item.path.lastIndexOf(".") : -1;
        const split = dot > item.path.lastIndexOf("/") + 1 ? dot : item.path.length;
        let path = item.path;
        let target = await locate(path, true);
        for (let n = 1; target.stats; n++) {
          path = `${item.path.slice(0, split)} (restored${n > 1 ? ` ${n}` : ""})${item.path.slice(split)}`;
          target = await locate(path);
        }
        await moveNew(source, target.full, stats);
        await syncFolder(dirname(target.full));
        await ledger.change((state) => {
          state.trash = state.trash.filter((entry) => entry.id !== id);
          record(state, {
            by,
            action: "restored",
            path: item.path,
            ...(path === item.path ? {} : { to: path }),
          });
        });
        return describe(path, await lstat(target.full));
      }),

    /**
     * Deletes one trashed item for good, or all of them, with the versions of paths that are now unused. A path is
     * still used while something else in the trash came from it.
     */
    purge: (id: string | undefined, by: Author) =>
      locked(async () => {
        const items = (await ledger.read()).trash.filter((item) => id === undefined || item.id === id);
        if (id !== undefined && !items.length)
          throw new WorkspaceError("That is no longer in the trash.", 404);
        for (const item of items) {
          await rm(join(await store("trash"), item.id), { recursive: true, force: true });
          const inUse = await locate(item.path)
            .then(({ stats }) => stats !== undefined)
            .catch(() => false);
          const dropped = await ledger.change((state) => {
            state.trash = state.trash.filter((entry) => entry.id !== item.id);
            const held = inUse ? [item.path] : state.trash.map((entry) => entry.path);
            const unused = state.versions.filter(
              ({ path }) => within(path, item.path) && !held.some((other) => within(path, other)),
            );
            const ids = unused.map((version) => version.id);
            if (ids.length) state.versions = state.versions.filter((version) => !ids.includes(version.id));
            record(state, { by, action: "deleted", path: item.path });
            return ids;
          });
          await removeVersions(dropped);
        }
      }),

    versions: async (path: string) =>
      (await ledger.read()).versions.filter((version) => version.path === path).reverse(),

    /** Makes an earlier version current. What it replaces becomes a version itself. */
    async revert(id: string, by: Author) {
      const { version, handle } = await readVersion(id);
      try {
        return await write(version.path, handle.createReadStream({ autoClose: false }), by);
      } finally {
        await handle.close();
      }
    },

    /** Clears what a crash left behind. Trashed items that lost their record are listed again. */
    recover: () =>
      locked(async () => {
        const tmp = await store("tmp");
        for (const name of await readdir(tmp)) await rm(join(tmp, name), { recursive: true, force: true });
        const trashFolder = await store("trash");
        const trashed = new Set((await readdir(trashFolder)).filter((name) => ID.test(name)));
        const kept = new Set((await readdir(await store("versions"))).filter((name) => ID.test(name)));
        const state = await ledger.read();
        const recorded = new Set(state.versions.map((version) => version.id));
        await removeVersions([...kept].filter((id) => !recorded.has(id)));
        const known = new Set(state.trash.map((item) => item.id));
        const found: TrashItem[] = [];
        for (const id of trashed) {
          const stats = known.has(id) ? undefined : await statOf(join(trashFolder, id));
          if (stats?.isFile() || stats?.isDirectory())
            found.push({
              id,
              path: `Recovered ${id.slice(0, 8)}`,
              kind: stats.isFile() ? "file" : "folder",
              size: stats.isFile() ? stats.size : 0,
              at: stats.mtimeMs,
              by: "owner",
            });
        }
        await ledger.change((current) => {
          current.trash = [...current.trash.filter((item) => trashed.has(item.id)), ...found];
          current.versions = current.versions.filter((version) => kept.has(version.id));
        });
      }),
  };
}
