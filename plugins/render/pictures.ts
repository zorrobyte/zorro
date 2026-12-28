/**
 * The files Friday reads and writes, in one folder of Zorro's home. Every name comes from the id of a render, so
 * nobody can point a job at another file. They are only kept while a render needs them.
 */
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { dimensions, forDocument, type Picture, Problem } from "../library/images.ts";

export { Problem };
export type Size = { width: number; height: number };

export const MIN_SIDE = 256;
export const MAX_SIDE = 2048;
export const SIDE_STEP = 16;
const USUAL_PIXELS = 1024 * 1024;
const MAX_BYTES = 40 * 1024 * 1024;
const MAX_PIXELS = 40_000_000;
/** More than was asked for, in case a workflow rounds or enlarges. */
const MAX_OUTPUT_SIDE = 4096;
const NAME = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.(?:png|jpg|tmp)$/;
const SIGNATURE = Buffer.from("\x89PNG\r\n\x1a\n", "latin1");

/** About a megapixel in the shape of a picture. */
export function sizeLike({ width, height }: Size): Size {
  const scale = Math.sqrt(USUAL_PIXELS / (width * height));
  const side = (length: number) =>
    Math.min(MAX_SIDE, Math.max(MIN_SIDE, Math.round((length * scale) / SIDE_STEP) * SIDE_STEP));
  return { width: side(width), height: side(height) };
}

/** A library image in a form Friday can edit. Throws a Problem when it cannot be used. */
export async function toInput(bytes: Buffer, ext: string): Promise<Picture> {
  const size = ext === "svg" ? undefined : dimensions(bytes, ext);
  if (bytes.length > MAX_BYTES || (size && size.width * size.height > MAX_PIXELS))
    throw new Problem("That picture is too large to edit.");
  return forDocument(bytes, ext);
}

/** Makes sure that what Friday wrote is one whole PNG that can be shown. */
export async function checkOutput(bytes: Buffer): Promise<Size> {
  // A PNG ends with an empty IEND chunk and its checksum, so a file that was cut short lacks it.
  const whole =
    bytes.subarray(0, SIGNATURE.length).equals(SIGNATURE) &&
    bytes.subarray(-8, -4).toString("latin1") === "IEND";
  const size = whole ? dimensions(bytes, "png") : undefined;
  if (!size) throw new Problem("What Friday made is not a complete PNG image.");
  if (!size.width || !size.height || Math.max(size.width, size.height) > MAX_OUTPUT_SIDE)
    throw new Problem("What Friday made has an impossible size.");
  const { loadImage } = await import("@napi-rs/canvas");
  const image = await loadImage(bytes).catch(() => undefined);
  if (image?.width !== size.width || image.height !== size.height)
    throw new Problem("What Friday made cannot be read as an image.");
  return size;
}

export type Pictures = ReturnType<typeof openPictures>;

export function openPictures(home: string) {
  const root = resolve(home, "render");
  const folder = async (name: "in" | "out") => {
    const path = join(root, name);
    // One at a time, so that nothing is made behind a link.
    for (const part of [root, path]) {
      await mkdir(part, { recursive: true, mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
      if (!(await lstat(part)).isDirectory())
        throw new Problem("The render folder in Zorro's home and those in it must be ordinary folders.");
    }
    return path;
  };
  const drop = async (chosen: (id: string) => boolean) => {
    for (const name of ["in", "out"] as const) {
      const path = await folder(name);
      for (const file of await readdir(path)) {
        const id = NAME.exec(file)?.[1];
        if (id && chosen(id)) await rm(join(path, file), { force: true });
      }
    }
  };
  const outputOf = (id: string) => join(root, "out", `${id}.png`);

  return {
    outputOf,

    /** Puts a picture where Friday reads it and returns that path. */
    async putInput(id: string, picture: Picture): Promise<string> {
      const path = await folder("in");
      const staged = join(path, `${id}.tmp`);
      const target = join(path, `${id}.${picture.format}`);
      await rm(staged, { force: true });
      await writeFile(staged, picture.data, { flag: "wx", mode: 0o600, flush: true });
      await rename(staged, target);
      return target;
    },

    /** Friday makes the file itself; the folder is made here so that it is private. */
    async prepareOutput(id: string): Promise<string> {
      await folder("out");
      return outputOf(id);
    },

    /** What Friday wrote, read without following a link. */
    async takeOutput(id: string): Promise<Buffer> {
      await folder("out");
      const handle = await open(
        outputOf(id),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      ).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") throw new Problem("Friday said it was done, but there is no image.");
        if (error.code === "ELOOP") throw new Problem("Friday left a link instead of an image.");
        throw error;
      });
      try {
        const stats = await handle.stat();
        if (!stats.isFile() || stats.size === 0) throw new Problem("Friday left no image file.");
        if (stats.size > MAX_BYTES) throw new Problem("What Friday made is too large to keep.");
        return await handle.readFile();
      } finally {
        await handle.close();
      }
    },

    remove: (id: string) => drop((other) => other === id),
    /** Removes what renders that have ended left behind. */
    sweep: (active: ReadonlySet<string>) => drop((id) => !active.has(id)),
  };
}
