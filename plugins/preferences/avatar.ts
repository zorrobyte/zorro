/** Only a fixed square of pixels leaves the owner's app. No file name, metadata, original file or remote URL. */
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { digestOf, readText } from "./profile.ts";
import { PreferenceError, replaceWhole } from "./store.ts";

const FILE = "avatar.rgba64";
const SIDE = 160;

async function decode(pixels: unknown) {
  if (typeof pixels === "string") {
    const bytes = Buffer.from(pixels, "base64");
    if (bytes.length === SIDE * SIDE * 4 && bytes.toString("base64") === pixels) {
      const { createCanvas, ImageData } = await import("@napi-rs/canvas");
      const canvas = createCanvas(SIDE, SIDE);
      canvas.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(bytes), SIDE, SIDE), 0, 0);
      return { version: digestOf(pixels), png: await canvas.encode("png") };
    }
  }
  throw new PreferenceError("Choose a picture and try again.");
}

/** The private file is authoritative. Keep a display copy in memory, outside the agent's instructions and transcripts. */
export function createAvatar(home: string) {
  let picture: Awaited<ReturnType<typeof decode>> | undefined;
  let warning: string | undefined;
  const path = join(home, FILE);
  const info = () => ({ side: SIDE, version: picture?.version ?? null, warning });
  return {
    info,
    async load() {
      try {
        const pixels = await readText(home, FILE);
        if (pixels !== undefined) picture = await decode(pixels);
      } catch {
        warning = "Zorro couldn’t read your avatar. You can replace it or restore the default.";
      }
    },
    image() {
      return new Response(picture ? new Uint8Array(picture.png) : null, {
        status: picture ? 200 : 404,
        headers: {
          "cache-control": "private, no-store",
          "content-type": "image/png",
          "x-content-type-options": "nosniff",
          "cross-origin-resource-policy": "same-origin",
        },
      });
    },
    /** Runs on the same queue as edits to the identity pages. A stale tab cannot replace a newer picture. */
    async save({ version, pixels }: Record<string, unknown>) {
      if (version !== info().version)
        throw new PreferenceError("The avatar changed. Reopen Voice and avatar to see it.", 409);
      if (pixels === null) {
        await rm(path, { force: true });
        picture = undefined;
      } else {
        if (typeof pixels !== "string") throw new PreferenceError("Choose a picture first.");
        const next = await decode(pixels);
        await replaceWhole(path, pixels);
        picture = next;
      }
      warning = undefined;
    },
  };
}
