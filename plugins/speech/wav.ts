/** The two sound formats in use: raw PCM16LE mono 16 kHz from the owner, and WAV PCM16 mono 24 kHz for them. */

export const HEARD_RATE = 16_000;
export const SPOKEN_RATE = 24_000;
/** Two minutes of two-byte samples. */
export const MAX_PCM = 120 * HEARD_RATE * 2;

const HEADER = 44;

export const isWav = (bytes: Buffer) =>
  bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WAVE";

/**
 * Puts a WAV header before raw samples. The voice service guesses the format of a body without one, and quiet samples
 * can look like the start of an MP3 file.
 */
export function toWav(pcm: Uint8Array): Uint8Array<ArrayBuffer> {
  const wav = new Uint8Array(HEADER + pcm.length);
  const view = new DataView(wav.buffer);
  const tag = (at: number, text: string) => wav.set(Buffer.from(text, "latin1"), at);
  tag(0, "RIFF");
  view.setUint32(4, HEADER - 8 + pcm.length, true);
  tag(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, HEARD_RATE, true);
  view.setUint32(28, HEARD_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, "data");
  view.setUint32(40, pcm.length, true);
  wav.set(pcm, HEADER);
  return wav;
}

/** How many bytes of sound a WAV holds; undefined unless it is complete and PCM16 mono at the spoken rate. */
export function soundIn(wav: Buffer): number | undefined {
  if (!isWav(wav)) return undefined;
  let expected = false;
  for (let at = 12; at + 8 <= wav.length; ) {
    const kind = wav.toString("latin1", at, at + 4);
    const size = wav.readUInt32LE(at + 4);
    const start = at + 8;
    if (start + size > wav.length) return undefined;
    if (kind === "fmt ")
      expected =
        size >= 16 &&
        wav.readUInt16LE(start) === 1 &&
        wav.readUInt16LE(start + 2) === 1 &&
        wav.readUInt32LE(start + 4) === SPOKEN_RATE &&
        wav.readUInt16LE(start + 14) === 16;
    if (kind === "data") return expected && size % 2 === 0 ? size : undefined;
    // Chunks start at even positions.
    at = start + size + (size % 2);
  }
  return undefined;
}
