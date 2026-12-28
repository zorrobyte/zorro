/**
 * Where the window goes. Pure geometry.
 * Adapted from Friday's desktop shell (MIT, see NOTICE.md).
 */
export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WindowState {
  bounds: Rect;
  maximized: boolean;
}

export const DEFAULT_SIZE = { width: 1280, height: 860 } as const;
/** Narrow enough for the client's phone layout. */
export const MIN_SIZE = { width: 360, height: 520 } as const;

export function parseWindowState(raw: unknown): WindowState | null {
  const { bounds, maximized } = (raw ?? {}) as { bounds?: Partial<Record<keyof Rect, unknown>>; maximized?: unknown };
  const { x, y, width, height } = bounds ?? {};
  // Electron throws on a coordinate that is not a 32-bit integer.
  const whole = (value: unknown): value is number => Number.isInteger(value) && Math.abs(value as number) < 2 ** 31;
  if (!whole(x) || !whole(y) || !whole(width) || !whole(height) || width <= 0 || height <= 0) return null;
  return { bounds: { x, y, width, height }, maximized: maximized === true };
}

const clamp = (value: number, low: number, high: number) => Math.min(Math.max(value, low), high);

function overlap(a: Rect, b: Rect): number {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return width > 0 && height > 0 ? width * height : 0;
}

/**
 * Fits the saved window into the display that shows most of it. If less than a quarter is on any display, for
 * example because a monitor was unplugged, the window is centred on the primary one.
 */
export function restoreBounds(saved: Rect | null, areas: readonly Rect[], primary: Rect): Rect {
  const wanted = saved ?? { x: 0, y: 0, ...DEFAULT_SIZE };
  const best = areas.reduce((a, b) => (overlap(wanted, b) > overlap(wanted, a) ? b : a), primary);
  const visible = saved !== null && overlap(wanted, best) >= (wanted.width * wanted.height) / 4;
  const area = visible ? best : primary;
  // A display smaller than the minimum wins over the minimum.
  const width = Math.min(Math.max(wanted.width, MIN_SIZE.width), area.width);
  const height = Math.min(Math.max(wanted.height, MIN_SIZE.height), area.height);
  const right = area.x + area.width - width;
  const bottom = area.y + area.height - height;
  return {
    x: visible ? clamp(wanted.x, area.x, right) : Math.round((area.x + right) / 2),
    y: visible ? clamp(wanted.y, area.y, bottom) : Math.round((area.y + bottom) / 2),
    width,
    height,
  };
}
