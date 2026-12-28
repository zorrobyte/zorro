/**
 * Turns what the owner chose into what ffmpeg reads. Every picture is decoded and drawn here, so ffmpeg only sees plain
 * PNG files of one size that this plugin made itself. Sound is recognised by its bytes and read as nothing else.
 */
import { dimensions, Problem } from "../library/images.ts";
import { isWav } from "../speech/wav.ts";
import type { Spec } from "./request.ts";

type Size = { width: number; height: number };

const PICTURES = ["png", "jpg", "webp"];
const MAX_PIXELS = 60_000_000;

/** Refuses a picture that cannot be used, by its header alone. */
export function checkPicture(bytes: Buffer, ext: string): Size {
  if (!PICTURES.includes(ext)) throw new Problem("Clips are made from PNG, JPEG and WebP images only.");
  const size = dimensions(bytes, ext);
  if (!size?.width || !size.height || size.width * size.height > MAX_PIXELS)
    throw new Problem("One of the images is damaged or too large to use.");
  return size;
}

/** The orientation in EXIF data: 1 for upright, up to 8. */
function orientationIn(tiff: Buffer): number {
  const little = tiff.toString("latin1", 0, 2) === "II";
  const short = (at: number) => (little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at));
  try {
    const start = little ? tiff.readUInt32LE(4) : tiff.readUInt32BE(4);
    const count = short(start);
    for (let index = 0; index < count; index++) {
      const entry = start + 2 + 12 * index;
      if (short(entry) !== 0x0112) continue;
      const value = short(entry + 8);
      return value >= 1 && value <= 8 ? value : 1;
    }
  } catch {
    // Damaged: shown as it is.
  }
  return 1;
}

/**
 * Phones store photos lying down and say in the EXIF data how to turn them. That data is taken out, so that it is
 * applied exactly once, whether or not the decoder knows it.
 */
export function withoutExif(bytes: Buffer): { data: Buffer; orientation: number } {
  const kept = [bytes.subarray(0, 2)];
  let orientation = 1;
  let at = 2;
  // Up to the start of the picture itself.
  while (at + 4 <= bytes.length && bytes[at] === 0xff && bytes[at + 1] !== 0xda) {
    const end = at + 2 + bytes.readUInt16BE(at + 2);
    if (end > bytes.length) break;
    const segment = bytes.subarray(at, end);
    if (segment[1] === 0xe1 && segment.toString("latin1", 4, 10) === "Exif\0\0")
      orientation = orientationIn(segment.subarray(10));
    else kept.push(segment);
    at = end;
  }
  kept.push(bytes.subarray(at));
  return { data: Buffer.concat(kept), orientation };
}

type Matrix = [a: number, b: number, c: number, d: number, e: number, f: number];
/** Turns a picture of this stored size upright. */
const upright = (orientation: number, { width: w, height: h }: Size): Matrix =>
  (
    ({
      2: [-1, 0, 0, 1, w, 0],
      3: [-1, 0, 0, -1, w, h],
      4: [1, 0, 0, -1, 0, h],
      5: [0, 1, 1, 0, 0, 0],
      6: [0, 1, -1, 0, h, 0],
      7: [0, -1, -1, 0, h, w],
      8: [0, -1, 1, 0, 0, w],
    }) as Record<number, Matrix>
  )[orientation] ?? [1, 0, 0, 1, 0, 0];

/** One frame with the picture in it, as a PNG. */
export async function drawCard(bytes: Buffer, ext: string, frame: Size, fit: Spec["fit"]): Promise<Buffer> {
  const stored = checkPicture(bytes, ext);
  const { data, orientation } = ext === "jpg" ? withoutExif(bytes) : { data: bytes, orientation: 1 };
  const { createCanvas, loadImage } = await import("@napi-rs/canvas");
  const image = await loadImage(data).catch(() => undefined);
  if (image?.width !== stored.width || image.height !== stored.height)
    throw new Problem("One of the images could not be read.");

  const size = orientation >= 5 ? { width: stored.height, height: stored.width } : stored;
  const choose = fit === "pad" ? Math.min : Math.max;
  const scale = choose(frame.width / size.width, frame.height / size.height);
  // Whole pixels, so that the edges are sharp.
  const width = Math.max(1, Math.round(size.width * scale));
  const height = Math.max(1, Math.round(size.height * scale));
  const x = Math.round((frame.width - width) / 2);
  const y = Math.round((frame.height - height) / 2);

  const canvas = createCanvas(frame.width, frame.height);
  const context = canvas.getContext("2d");
  context.fillStyle = "#000";
  context.fillRect(0, 0, frame.width, frame.height);
  // Behind a transparent picture, which is usually drawn for a light page.
  context.fillStyle = "#fff";
  context.fillRect(x, y, width, height);
  context.imageSmoothingQuality = "high";
  context.translate(x, y);
  context.scale(width / size.width, height / size.height);
  context.transform(...upright(orientation, stored));
  context.drawImage(image, 0, 0);
  return canvas.encode("png");
}

/** The ffmpeg format of a sound file, and the name it gets in the working folder. Throws a Problem for other files. */
export function soundOf(bytes: Buffer): { file: string; format: "wav" | "mp3" | "mov" } {
  if (isWav(bytes)) return { file: "narration.wav", format: "wav" };
  if (bytes.toString("latin1", 4, 8) === "ftyp") return { file: "narration.m4a", format: "mov" };
  const frame = bytes.length > 1 && bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0;
  if (frame || bytes.toString("latin1", 0, 3) === "ID3") return { file: "narration.mp3", format: "mp3" };
  throw new Problem("The narration is not a WAV, MP3 or M4A file.");
}
