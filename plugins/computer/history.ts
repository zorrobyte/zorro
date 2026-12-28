/** The record of what happened, with its pictures and the files that were downloaded. */
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type Browser, downloadPath, type SavedFile } from "./browser.ts";
import type { Entry, Store } from "./state.ts";

const MAX_LOG = 300;
const MAX_FILES = 200;
const MAX_SHOTS = 60;

export interface History {
  /** Adds a line and returns its id. */
  record(entry: Omit<Entry, "id" | "at">): Promise<string>;
  amend(id: string, change: Partial<Entry>): Promise<void>;
  /** Keeps what the page looks like after a step, without private fields. False when there is no picture. */
  photograph(id: string, browser: Browser | undefined): Promise<boolean>;
  /** Where the picture of a line is, while it is kept. */
  picture(id: string): Promise<string | undefined>;
  forgetPictures(): Promise<void>;
  keepFile(file: SavedFile): Promise<void>;
  /** False when it was already gone. */
  deleteFile(id: unknown): Promise<boolean>;
}

export function createHistory(options: { store: Store; directory: string; changed(): void }): History {
  const { store, directory, changed } = options;
  const shots = join(directory, "shots");
  return {
    async record(entry) {
      const id = crypto.randomUUID();
      await store.commit(({ log }) => {
        log.push({ id, at: Date.now(), ...entry });
        if (log.length > MAX_LOG) log.splice(0, log.length - MAX_LOG);
      });
      changed();
      return id;
    },
    async amend(id, change) {
      await store.commit(({ log }) => {
        const entry = log.find((item) => item.id === id);
        if (entry) Object.assign(entry, change);
      });
      changed();
    },
    async photograph(id, browser) {
      const shot = await browser?.screenshot(true).catch(() => undefined);
      if (!shot) return false;
      await mkdir(shots, { recursive: true, mode: 0o700 });
      // Named by time, so the oldest sort first.
      const known = (await readdir(shots)).sort();
      for (const old of known.slice(0, Math.max(0, known.length - MAX_SHOTS + 1)))
        await rm(join(shots, old), { force: true });
      await writeFile(join(shots, `${Date.now()}-${id}.jpg`), shot, { mode: 0o600 });
      return true;
    },
    async picture(id) {
      const names = /^[\da-f-]{36}$/.test(id) ? await readdir(shots).catch(() => []) : [];
      const name = names.find((item) => item.endsWith(`-${id}.jpg`));
      return name && join(shots, name);
    },
    async forgetPictures() {
      await rm(shots, { recursive: true, force: true });
      await store.commit(({ log }) => {
        for (const entry of log) delete entry.shot;
      });
    },
    async keepFile(file) {
      const dropped = await store.commit(({ files }) => {
        files.push({ ...file });
        return files.splice(0, Math.max(0, files.length - MAX_FILES)).map((old) => old.id);
      });
      for (const id of dropped) await rm(downloadPath(directory, id), { force: true });
      changed();
    },
    async deleteFile(id) {
      const found = await store.commit(({ files }) => {
        const index = files.findIndex((item) => item.id === id);
        return index < 0 ? undefined : files.splice(index, 1)[0]!.id;
      });
      if (!found) return false;
      await rm(downloadPath(directory, found), { force: true });
      return true;
    },
  };
}
