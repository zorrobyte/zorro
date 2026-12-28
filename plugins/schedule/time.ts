/** Clock times in the owner's timezone, and what a cron rule means when the clocks change. No I/O. */
import { CronExpressionParser } from "cron-parser";

const DAY = 86_400_000;
/** Longer than any change of the clocks. */
const NEAR = 3 * 3_600_000;
/** Counting stops here, so a rule for every minute stays cheap after a long pause. */
export const MOST_COUNTED = 1_000;
const MAX_CRON = 200;

const formats = new Map<string, Intl.DateTimeFormat>();

/** What the clock on the wall shows at `at`, written as if it were UTC. */
function wallClock(at: number, timeZone: string): number {
  let format = formats.get(timeZone);
  if (!format) {
    const two = "2-digit";
    format = new Intl.DateTimeFormat("sv-SE", {
      timeZone,
      year: "numeric",
      month: two,
      day: two,
      hour: two,
      minute: two,
      second: two,
    });
    formats.set(timeZone, format);
  }
  return Date.parse(`${format.format(at).replace(" ", "T")}Z`) + (at % 1000);
}

/** How far the clock is ahead of UTC a day before `wall` and a day after it. They differ when the clocks change near it. */
const offsets = (wall: number, timeZone: string): [number, number] => [
  wallClock(wall - DAY, timeZone) - (wall - DAY),
  wallClock(wall + DAY, timeZone) - (wall + DAY),
];

/** When the clock shows `wall`: once, twice when that hour repeats, or never when it is skipped. Earliest first. */
function instants(wall: number, timeZone: string, [before, after] = offsets(wall, timeZone)): number[] {
  if (before === after) return [wall - before];
  return [wall - before, wall - after].filter((at) => wallClock(at, timeZone) === wall).sort((a, b) => a - b);
}

/** "2026-12-28T09:00" as the owner's clock shows it, in epoch milliseconds. */
export function localTime(text: string, timeZone: string): number {
  const stamp = text.replace(" ", "T");
  const wall = Date.parse(`${stamp}Z`);
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(stamp) ||
    Number.isNaN(wall) ||
    new Date(wall).toISOString().slice(0, 16) !== stamp
  )
    throw new Error(`Not a date and time: ${text}. Use YYYY-MM-DDTHH:MM.`);
  // When the clock repeats a minute, use its first occurrence.
  const [first] = instants(wall, timeZone);
  if (first === undefined) throw new Error(`${text} does not exist in ${timeZone}.`);
  return first;
}

/** The reverse of `localTime`, to the minute. */
export const localStamp = (at: number, timeZone: string) =>
  new Date(wallClock(at, timeZone)).toISOString().slice(0, 16);

export const showTime = (at: number, timeZone: string) =>
  new Date(at).toLocaleString("en-US", { timeZone, dateStyle: "medium", timeStyle: "short" });

/** When the owner's current day began. A few zones skip midnight when the clocks change. */
export function dayStart(now: number, timeZone: string): number {
  const wall = Date.parse(`${localStamp(now, timeZone).slice(0, 10)}T00:00Z`);
  const around = offsets(wall, timeZone);
  return instants(wall, timeZone, around)[0] ?? wall - around[0];
}

/**
 * The times after `after` that a cron rule names, in order and without end. A rule for fixed hours runs once for each
 * time it names: at the first of two equal times, and as much later as the clocks jumped when its time is skipped. A
 * rule for every hour follows the hours that really pass.
 */
function* occurrences(cron: string, after: number, timeZone: string): Generator<number, never> {
  const everyHour = cron.trim().split(/\s+/).at(-4)?.startsWith("*") === true;
  const here = wallClock(after, timeZone);
  // Near a change, clock times up to that much earlier can still come.
  const back = Math.max(
    ...[-NEAR, NEAR].map((shift) => Math.abs(wallClock(after + shift, timeZone) - shift - here)),
  );
  const walls = CronExpressionParser.parse(cron, { tz: "UTC", currentDate: new Date(here - back) });
  const waiting: number[] = [];
  let last = after;
  while (true) {
    const wall = walls.next().getTime();
    const around = offsets(wall, timeZone);
    const found = instants(wall, timeZone, around);
    waiting.push(...(everyHour ? found : [found[0] ?? wall - around[0]]));
    waiting.sort((a, b) => a - b);
    // No later clock time comes before this, so what is waiting up to here is in its final order.
    const settled = wall - Math.max(...around);
    while (waiting[0] !== undefined && waiting[0] <= settled) {
      const at = waiting.shift()!;
      if (at <= last) continue;
      last = at;
      yield at;
    }
  }
}

/** The first time after `after` that a cron rule names. */
export const nextRun = (cron: string, after: number, timeZone: string): number =>
  occurrences(cron, after, timeZone).next().value;

/** How many times the rule names after `after`, up to and including `until`. At most `MOST_COUNTED`, in one pass. */
export function countRuns(cron: string, after: number, until: number, timeZone: string): number {
  let count = 0;
  if (until <= after) return count;
  for (const at of occurrences(cron, after, timeZone)) {
    if (at > until) break;
    count++;
    if (count === MOST_COUNTED) break;
  }
  return count;
}

/** When a job set for `at` or `cron` first runs; throws for anything but one of them, in the future. */
export function firstRun(
  at: string | undefined,
  cron: string | undefined,
  now: number,
  timeZone: string,
): number {
  if ((at === undefined) === (cron === undefined)) throw new Error("Give either at or cron.");
  if (cron !== undefined) {
    if (cron.length > MAX_CRON) throw new Error(`Use a cron expression of at most ${MAX_CRON} characters.`);
    // Five fields leave out seconds. H stands for a random value, which would be another one at every look.
    if (cron.trim().split(/\s+/).length !== 5 || /(?:^|[\s,])h(?![a-z])/i.test(cron))
      throw new Error("Use a five-field cron expression.");
  }
  const first = cron === undefined ? localTime(at!, timeZone) : nextRun(cron, now, timeZone);
  if (first <= now)
    throw new Error(`${showTime(first, timeZone)} has passed. It is ${showTime(now, timeZone)}.`);
  return first;
}
