/** Writes a drawing as a macOS icon file. The same drawing always gives the same bytes. */
import { crc32, deflateSync } from "node:zlib";
import type { Bitmap } from "../src/icon.ts";

/** The pictures macOS looks for: the entry's type and its width in pixels. All are stored as PNG. */
const ENTRIES: ReadonlyMap<string, number> = new Map([
  ["ic11", 32], // 16 points at double density
  ["ic12", 64],
  ["ic07", 128],
  ["ic13", 256], // 128 points at double density
  ["ic08", 256],
  ["ic14", 512], // 256 points at double density
  ["ic09", 512],
  ["ic10", 1024],
]);
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function uint32(value: number): Buffer {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  return Buffer.concat([uint32(data.length), body, uint32(crc32(body))]);
}

/** Bitmaps have blue first and colours multiplied by alpha. PNG has red first and plain colours. */
export function encodePng({ width, height, data }: Bitmap): Buffer {
  const stride = width * 4 + 1; // Each row starts with its filter, 0 for none.
  const rows = Buffer.alloc(stride * height);
  for (let pixel = 0; pixel < width * height; pixel++) {
    const from = pixel * 4;
    const to = Math.floor(pixel / width) * stride + 1 + (pixel % width) * 4;
    const alpha = data[from + 3]!;
    if (alpha === 0) continue;
    for (let channel = 0; channel < 3; channel++)
      rows[to + channel] = Math.min(255, Math.round((data[from + 2 - channel]! * 255) / alpha));
    rows[to + 3] = alpha;
  }
  // 8 bits per channel, red, green, blue and alpha.
  const header = Buffer.concat([uint32(width), uint32(height), Buffer.from([8, 6, 0, 0, 0])]);
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(rows, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

export function makeIcns(draw: (size: number) => Bitmap): Buffer {
  const pictures = new Map([...new Set(ENTRIES.values())].map((size) => [size, encodePng(draw(size))]));
  const entries = [...ENTRIES].map(([type, size]) => {
    const png = pictures.get(size)!;
    return Buffer.concat([Buffer.from(type, "latin1"), uint32(png.length + 8), png]);
  });
  const body = Buffer.concat(entries);
  return Buffer.concat([Buffer.from("icns", "latin1"), uint32(body.length + 8), body]);
}

/** What is wrong with an icon file, or nothing. */
export function icnsProblems(file: Buffer): string[] {
  if (file.length < 8 || file.toString("latin1", 0, 4) !== "icns" || file.readUInt32BE(4) !== file.length)
    return ["the icon is not a complete icns file"];
  const found = new Map<string, number>();
  for (let at = 8; at < file.length; ) {
    const length = at + 8 <= file.length ? file.readUInt32BE(at + 4) : 0;
    if (length < 8 || at + length > file.length) return ["the icon has a broken entry"];
    const png = file.subarray(at + 8, at + length);
    const square = png.length >= 24 && png.subarray(0, 8).equals(PNG_SIGNATURE) && png.readUInt32BE(16) === png.readUInt32BE(20);
    found.set(file.toString("latin1", at, at + 4), square ? png.readUInt32BE(16) : 0);
    at += length;
  }
  return [...ENTRIES]
    .filter(([type, size]) => found.get(type) !== size)
    .map(([type, size]) => `the icon has no ${size} pixel picture (${type})`);
}
