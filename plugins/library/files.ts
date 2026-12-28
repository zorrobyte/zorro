/** Binary files on disk, next to the database that records them. Each version of an artifact has its own file. */
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const NAME = /^[0-9a-f-]{36}$/;

export function openFiles(directory: string) {
  const pathOf = (name: string) => {
    if (!NAME.test(name)) throw new Error("Invalid file name");
    return join(directory, name);
  };
  return {
    /** On disk for certain once this resolves, so the record that names it can be committed next. */
    async write(bytes: Uint8Array): Promise<string> {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const name = randomUUID();
      await writeFile(pathOf(name), bytes, { flag: "wx", mode: 0o600, flush: true });
      return name;
    },
    read: (name: string) => readFile(pathOf(name)),
    async remove(names: Iterable<string>) {
      for (const name of names) await rm(pathOf(name), { force: true });
    },
    /** Deletes files no record names, left by a crash between writing a file and committing its record. */
    async sweep(known: ReadonlySet<string>) {
      const present = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
      await this.remove(present.filter((name) => NAME.test(name) && !known.has(name)));
    },
  };
}
