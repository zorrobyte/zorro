/**
 * The working files of a clip: a private folder of its own in Zorro's home, for as long as one run takes. A run that is
 * repeated gets a new one, so nothing that an interrupted ffmpeg still writes can end up in it.
 */
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Problem } from "../library/images.ts";
import { MAX_FILE } from "../library/records.ts";

/** The id of a clip and what mkdtemp adds. */
const NAME = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}-[A-Za-z0-9]{6}$/;

export type Folders = ReturnType<typeof openFolders>;

export function openFolders(home: string) {
  const root = resolve(home, "clips");
  const prepare = async () => {
    await mkdir(root, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    if (!(await lstat(root)).isDirectory())
      throw new Problem("The clips folder in Zorro's home must be an ordinary folder.");
  };
  // Again if a killed ffmpeg was just writing in it.
  const remove = (path: string) => rm(path, { recursive: true, force: true, maxRetries: 3 });

  return {
    async create(id: string) {
      await prepare();
      const path = await mkdtemp(join(root, `${id}-`));
      return {
        path,
        put: (name: string, bytes: Uint8Array) =>
          writeFile(join(path, name), bytes, { flag: "wx", mode: 0o600 }),
        /** What ffmpeg wrote, read without following a link. */
        async take(name: string): Promise<Buffer> {
          const handle = await open(
            join(path, name),
            constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
          ).catch((error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT" || error.code === "ELOOP")
              throw new Problem("ffmpeg left no clip behind.");
            throw error;
          });
          try {
            const stats = await handle.stat();
            if (!stats.isFile() || !stats.size) throw new Problem("ffmpeg left no clip behind.");
            if (stats.size > MAX_FILE)
              throw new Problem("The clip is larger than 50 MB. Make it shorter or use fewer images.");
            return await handle.readFile();
          } finally {
            await handle.close();
          }
        },
        remove: () => remove(path),
      };
    },

    /** Removes what a crash left behind. Only for the start, when no clip is being made. */
    async sweep() {
      await prepare();
      for (const name of await readdir(root)) if (NAME.test(name)) await remove(join(root, name));
    },
  };
}
