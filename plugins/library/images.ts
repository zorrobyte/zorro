/** Checking and drawing pictures, and turning them into forms a document or the model can take. */
import { crc32 } from "node:zlib";

/** Something the person or the model can put right; its message is shown to them. */
export class Problem extends Error {}

export type Picture = { data: Buffer; format: "png" | "jpg"; width: number; height: number };

const MAX_PIXELS = 60_000_000;
/** The longest side worth sending to a model. */
const MODEL_SIDE = 1568;
const MODEL_BYTES = 3_500_000;

/** Width and height from the header alone, or undefined when there is none to read. */
export function dimensions(bytes: Buffer, ext: string): { width: number; height: number } | undefined {
  try {
    if (ext === "png") return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
    if (ext === "gif") return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
    if (ext === "webp") {
      const chunk = bytes.toString("latin1", 12, 16);
      if (chunk === "VP8X")
        return { width: bytes.readUIntLE(24, 3) + 1, height: bytes.readUIntLE(27, 3) + 1 };
      if (chunk === "VP8L") {
        const packed = bytes.readUInt32LE(21);
        return { width: (packed & 0x3fff) + 1, height: ((packed >>> 14) & 0x3fff) + 1 };
      }
      return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
    }
    if (ext === "jpg") {
      for (let at = 2; bytes[at] === 0xff; at += 2 + bytes.readUInt16BE(at + 2)) {
        const marker = bytes[at + 1]!;
        // The frame headers, apart from the three markers in their range that are something else.
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker))
          return { width: bytes.readUInt16BE(at + 7), height: bytes.readUInt16BE(at + 5) };
      }
    }
  } catch {
    // The file ends early.
  }
  return undefined;
}

const PNG_SIGNATURE = Buffer.from("\x89PNG\r\n\x1a\n", "latin1");

/** Whether every chunk is there and undamaged, from the header to the end mark, with nothing after it. */
function isWholePng(bytes: Buffer): boolean {
  let at = PNG_SIGNATURE.length;
  if (!bytes.subarray(0, at).equals(PNG_SIGNATURE)) return false;
  if (bytes.toString("latin1", at + 4, at + 8) !== "IHDR") return false;
  // Each chunk is a length, a type, its data and a checksum over the type and data.
  while (at + 12 <= bytes.length) {
    const end = at + 12 + bytes.readUInt32BE(at);
    if (end > bytes.length || crc32(bytes.subarray(at + 4, end - 4)) !== bytes.readUInt32BE(end - 4))
      return false;
    if (bytes.toString("latin1", at + 4, at + 8) === "IEND") return end === bytes.length;
    at = end;
  }
  return false;
}

/** The size of a PNG that is complete and can be shown. Throws a Problem for anything else. */
export async function checkPng(bytes: Buffer): Promise<{ width: number; height: number }> {
  const size = isWholePng(bytes) ? dimensions(bytes, "png") : undefined;
  if (!size) throw new Problem("That is not a complete PNG image.");
  // Before it is decoded, which takes memory for every pixel it claims to have.
  if (!size.width || !size.height || size.width * size.height > MAX_PIXELS)
    throw new Problem("That image is empty or has too many pixels.");
  const { loadImage } = await import("@napi-rs/canvas");
  const image = await loadImage(bytes).catch(() => undefined);
  if (image?.width !== size.width || image.height !== size.height)
    throw new Problem("That image could not be read.");
  return size;
}

/** Draws one SVG element as a PNG, at least 1600 pixels on its longer side. */
export async function drawSvg(source: string): Promise<Picture> {
  const start = source.search(/<svg\b/i);
  const end = source.toLowerCase().lastIndexOf("</svg>");
  if (start < 0 || end < start) throw new Problem("Write the image as one complete <svg> element.");
  if (/<!(doctype|entity)/i.test(source))
    throw new Problem("The SVG must not declare a DOCTYPE or entities.");
  const svg = source.slice(start, end + 6);
  const root = /^<svg\b[^>]*>/i.exec(svg)?.[0] ?? "";
  const size = (name: string) =>
    Number(new RegExp(`\\s${name}\\s*=\\s*["']\\s*([\\d.]+)(?:px)?\\s*["']`, "i").exec(root)?.[1] ?? 0);
  const box = /\sviewBox\s*=\s*["']([^"']+)["']/i
    .exec(root)?.[1]
    ?.trim()
    .split(/[\s,]+/)
    .map(Number);
  const [x, y, w, h] = box?.length === 4 ? box : [0, 0, size("width"), size("height")];
  if (![x, y, w, h].every(Number.isFinite) || !(w! > 0) || !(h! > 0))
    throw new Problem('Give the SVG a viewBox, such as viewBox="0 0 800 600".');
  const longest = Math.max(w!, h!);
  const scale = Math.min(4096, Math.max(1600, longest)) / longest;
  const width = Math.max(1, Math.round(w! * scale));
  const height = Math.max(1, Math.round(h! * scale));
  const namespace = /\sxmlns\s*=/i.test(root) ? "" : ' xmlns="http://www.w3.org/2000/svg"';
  const sized = root
    .replace(/\s(?:width|height|viewBox)\s*=\s*(?:"[^"]*"|'[^']*')/gi, "")
    .replace(
      /^<svg/i,
      () => `<svg${namespace} width="${width}" height="${height}" viewBox="${x} ${y} ${w} ${h}"`,
    );

  const { createCanvas, loadImage } = await import("@napi-rs/canvas");
  const image = await loadImage(Buffer.from(sized + svg.slice(root.length))).catch(() => {
    throw new Problem("That SVG could not be drawn. Check that it is well formed.");
  });
  const canvas = createCanvas(width, height);
  canvas.getContext("2d").drawImage(image, 0, 0, width, height);
  return { data: await canvas.encode("png"), format: "png", width, height };
}

async function redraw(bytes: Buffer, ext: string, longest: number, format: "png" | "jpg"): Promise<Picture> {
  const size = dimensions(bytes, ext);
  if (!size || size.width * size.height > MAX_PIXELS || !size.width || !size.height)
    throw new Problem("That picture is damaged or too large to use.");
  const { createCanvas, loadImage } = await import("@napi-rs/canvas");
  const image = await loadImage(bytes).catch(() => {
    throw new Problem("That picture could not be read.");
  });
  const scale = Math.min(1, longest / Math.max(image.width, image.height));
  const width = Math.max(1, Math.round(image.width * scale));
  const height = Math.max(1, Math.round(image.height * scale));
  const canvas = createCanvas(width, height);
  const context = canvas.getContext("2d");
  if (format === "jpg") {
    // JPEG has no transparency, which would otherwise turn black.
    context.fillStyle = "#fff";
    context.fillRect(0, 0, width, height);
  }
  context.drawImage(image, 0, 0, width, height);
  const data = format === "png" ? await canvas.encode("png") : await canvas.encode("jpeg", 85);
  return { data, format, width, height };
}

/** A picture every document format takes. */
export async function forDocument(bytes: Buffer, ext: string): Promise<Picture> {
  if (ext === "svg") return drawSvg(bytes.toString("utf8"));
  const size = dimensions(bytes, ext);
  if ((ext === "png" || ext === "jpg") && size?.width && size.height)
    return { data: bytes, format: ext, ...size };
  return redraw(bytes, ext, 4096, "png");
}

/** A picture small enough for the model to look at. */
export async function forModel(bytes: Buffer, ext: string): Promise<{ data: Buffer; mimeType: string }> {
  const source = ext === "svg" ? (await drawSvg(bytes.toString("utf8"))).data : bytes;
  const kind = ext === "svg" ? "png" : ext;
  const size = dimensions(source, kind);
  if ((kind === "png" || kind === "jpg") && size && source.length <= MODEL_BYTES)
    if (Math.max(size.width, size.height) <= MODEL_SIDE)
      return { data: source, mimeType: kind === "png" ? "image/png" : "image/jpeg" };
  return { data: (await redraw(source, kind, MODEL_SIDE, "jpg")).data, mimeType: "image/jpeg" };
}
