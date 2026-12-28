/**
 * Draws Zorro's mark (app/public/mark.svg), so the app needs no image files.
 * The supersampled drawing is adapted from Friday's desktop shell (MIT, see NOTICE.md).
 */
export interface Bitmap {
  width: number;
  height: number;
  /** BGRA with premultiplied alpha, as Electron's createFromBitmap expects. */
  data: Buffer;
}

type Point = readonly [x: number, y: number];
type Rgb = readonly [red: number, green: number, blue: number];

// In the 100 × 100 units of the SVG.
const LETTER: readonly Point[] = [[25, 27], [75, 27], [25, 73], [75, 73]];
const HALF_STROKE = 5;
const CORNER = 23;
const PAPER: Rgb = [0xff, 0xfb, 0xf2];
const RUST: Rgb = [0xab, 0x3a, 0x21];
const SAMPLES = 4;

function onLetter([x, y]: Point): boolean {
  return LETTER.slice(1).some(([bx, by], index) => {
    const [ax, ay] = LETTER[index]!;
    const [dx, dy] = [bx - ax, by - ay];
    const along = Math.min(Math.max(((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy), 0), 1);
    return Math.hypot(x - ax - along * dx, y - ay - along * dy) <= HALF_STROKE;
  });
}

function onTile([x, y]: Point): boolean {
  const past = (value: number) => Math.max(CORNER - value, value - (100 - CORNER), 0);
  return Math.hypot(past(x), past(y)) <= CORNER;
}

/** "tile" is the full mark. "template" is only the letter in black, which macOS colours for its menu bar. */
export function drawMark(size: number, style: "tile" | "template"): Bitmap {
  const data = Buffer.alloc(size * size * 4);
  const margin = style === "template" ? 14 : 0; // The letter alone fills more of the picture.
  const unit = (100 - 2 * margin) / (size * SAMPLES);
  const at = (sample: number) => margin + (sample + 0.5) * unit;
  for (let pixel = 0; pixel < size * size; pixel++) {
    const [left, top] = [(pixel % size) * SAMPLES, Math.floor(pixel / size) * SAMPLES];
    const sum = [0, 0, 0, 0]; // blue, green, red, alpha
    for (let sample = 0; sample < SAMPLES ** 2; sample++) {
      const point: Point = [at(left + (sample % SAMPLES)), at(top + Math.floor(sample / SAMPLES))];
      const letter = onLetter(point);
      if (!letter && (style === "template" || !onTile(point))) continue;
      const [red, green, blue] = style === "template" ? ([0, 0, 0] as const) : letter ? PAPER : RUST;
      for (const [channel, value] of [blue, green, red, 255].entries()) sum[channel]! += value;
    }
    for (const [channel, value] of sum.entries()) data[pixel * 4 + channel] = Math.round(value / SAMPLES ** 2);
  }
  return { width: size, height: size, data };
}
