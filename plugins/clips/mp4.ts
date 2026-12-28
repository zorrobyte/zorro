/** Reads the structure of an MP4, to tell whether it is a clip as this plugin makes them. It decodes nothing. */

export type Mp4 = { width: number; height: number; durationMs: number; audio: boolean };
type Box = { type: string; body: Buffer };

/** H.264 profiles with 8-bit 4:2:0 pictures, which every browser and phone plays: Baseline, Main and High. */
const PROFILES = [66, 77, 100];
/** Of a video sample entry, before the boxes in it. */
const VIDEO_ENTRY = 78;

/** The boxes that fill these bytes exactly; undefined when something is cut off or left over. */
function boxesIn(bytes: Buffer): Box[] | undefined {
  const boxes: Box[] = [];
  let at = 0;
  while (at < bytes.length) {
    if (at + 8 > bytes.length) return undefined;
    // The special sizes 0 and 1 are for streams and files over 4 GB.
    const size = bytes.readUInt32BE(at);
    if (size < 8 || at + size > bytes.length) return undefined;
    boxes.push({ type: bytes.toString("latin1", at + 4, at + 8), body: bytes.subarray(at + 8, at + size) });
    at += size;
  }
  return boxes;
}

/** The first box at the end of a path of types. */
function inside(bytes: Buffer, ...path: string[]): Buffer | undefined {
  let body: Buffer | undefined = bytes;
  for (const type of path) body = body && boxesIn(body)?.find((box) => box.type === type)?.body;
  return body;
}

/** The kind of a track, and how its samples are coded. */
function trackIn(trak: Buffer) {
  const handler = inside(trak, "mdia", "hdlr")?.toString("latin1", 8, 12);
  // A version, flags and a count come before the entries.
  const entries = inside(trak, "mdia", "minf", "stbl", "stsd")?.subarray(8);
  const entry = entries && boxesIn(entries);
  return { handler, entry: entry?.length === 1 ? entry[0] : undefined };
}

/**
 * The facts of a complete MP4 with one H.264 track, at most one AAC track, nothing else, and its index in front, so that
 * it plays while it loads. Undefined for anything else.
 */
export function readMp4(bytes: Buffer): Mp4 | undefined {
  try {
    const top = boxesIn(bytes);
    if (top?.[0]?.type !== "ftyp") return undefined;
    const index = top.findIndex(({ type }) => type === "moov");
    const media = top.findIndex(({ type }) => type === "mdat");
    if (index < 0 || media < index || !top[media]!.body.length) return undefined;

    const moov = boxesIn(top[index]!.body);
    const header = moov?.find(({ type }) => type === "mvhd")?.body;
    if (!moov || !header) return undefined;
    const long = header[0] === 1;
    const scale = header.readUInt32BE(long ? 20 : 12);
    const duration = long ? Number(header.readBigUInt64BE(24)) : header.readUInt32BE(16);
    if (!scale || !duration) return undefined;

    const tracks = moov.filter(({ type }) => type === "trak").map(({ body }) => trackIn(body));
    const video = tracks.filter(({ handler }) => handler === "vide");
    const audio = tracks.filter(({ handler }) => handler === "soun");
    if (video.length !== 1 || audio.length > 1 || tracks.length !== video.length + audio.length)
      return undefined;
    const picture = video[0]!.entry;
    if (picture?.type !== "avc1" || (audio[0] && audio[0].entry?.type !== "mp4a")) return undefined;
    const width = picture.body.readUInt16BE(24);
    const height = picture.body.readUInt16BE(26);
    const settings = inside(picture.body.subarray(VIDEO_ENTRY), "avcC");
    if (!width || !height || !settings || !PROFILES.includes(settings.readUInt8(1))) return undefined;
    return { width, height, durationMs: Math.round((duration / scale) * 1000), audio: audio.length === 1 };
  } catch {
    // A box is shorter than what has to be in it.
    return undefined;
  }
}
