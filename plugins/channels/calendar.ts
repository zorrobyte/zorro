/** Reads the primary calendar's next seven days, and finds events that are at the same time. */
import { clock, day, minute } from "../proactive/policy.ts";
import type { Item, Reading } from "./compare.ts";
import { LEFT_OUT, screened } from "./private.ts";
import { type Call, isObject, type Json, listing, parsed, words } from "./results.ts";

/** Google may end a page early, even an empty one. A calendar with more than this is read in part. */
const MAX_PAGES = 4;
/** These say where the owner is or whose day it is. They take up no time. */
const NOT_BUSY = ["workingLocation", "birthday"];

type Local = ReturnType<typeof clock>;
type Event = Omit<Item, "note" | "overlaps"> & { title: string; start: number; busy: boolean };
type Ended = { id: string; ended: "cancelled" | "declined" };

function clockOf(zone: unknown): Local | undefined {
  try {
    return typeof zone === "string" && zone ? clock(zone) : undefined;
  } catch {
    return undefined;
  }
}

/** When a wall clock shows this time. One that daylight saving skips lands an hour beside it. */
function instant(wall: string, local: Local): number {
  const target = /^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(wall) ? Date.parse(`${wall.slice(0, 16)}Z`) : Number.NaN;
  if (Number.isNaN(target)) return target;
  let at = target;
  // The first step may land on the other side of a clock change, which the second corrects.
  for (let step = 0; step < 2; step++) {
    const { date, time } = local(at);
    at += target - Date.parse(`${date}T${time}Z`);
  }
  return at;
}

const declined = ({ attendees }: Json) =>
  Array.isArray(attendees) &&
  attendees.filter(isObject).some((guest) => guest.self === true && guest.responseStatus === "declined");

function overlapNote(others: Event[]) {
  const titles = others.slice(0, 2).map(({ title }) => title.slice(0, 60).toWellFormed());
  const more = others.length - titles.length;
  return `Overlaps ${titles.join(" and ")}${more ? ` and ${more} more` : ""}`;
}

export async function readCalendar(call: Call, now: number, timezone: string): Promise<Reading> {
  const local = clock(timezone);
  const raw: Json[] = [];
  let calendar: Local | undefined;
  let token = "";
  for (let pages = 0; pages < MAX_PAGES; pages++) {
    const result = await call("GOOGLECALENDAR_EVENTS_LIST", {
      calendarId: "primary",
      timeMin: new Date(now).toISOString(),
      timeMax: new Date(now + 7 * day).toISOString(),
      singleEvents: true,
      showDeleted: false,
      orderBy: "startTime",
      maxResults: 250,
      ...(token ? { pageToken: token } : {}),
    });
    const { page, list } = listing(result, "items");
    raw.push(...list);
    calendar ??= clockOf(page.timeZone);
    token = words(page.nextPageToken, 4_000);
    if (!token) break;
  }

  const point = (value: unknown) => {
    if (!isObject(value)) return;
    const { dateTime, date: wholeDay } = value;
    if (typeof dateTime === "string") {
      const at = /(?:Z|[+-]\d\d:?\d\d)$/i.test(dateTime)
        ? Date.parse(dateTime)
        : instant(dateTime, clockOf(value.timeZone) ?? calendar ?? local);
      if (Number.isNaN(at)) return;
      const { date, time } = local(at);
      return { at, allDay: false, text: `${date} ${time}`, stamp: String(at) };
    }
    if (typeof wholeDay !== "string") return;
    // Without the calendar's time zone the day starts up to 14 hours before it does in UTC. Ending early only means
    // that a late cancellation stays quiet.
    const at = calendar ? instant(`${wholeDay}T00:00`, calendar) : Date.parse(wholeDay) - 14 * 60 * minute;
    if (Number.isNaN(at)) return;
    return { at, allDay: true, text: wholeDay, stamp: wholeDay };
  };
  const entries = parsed(raw, (event): Event | Ended | undefined => {
    const id = words(event.id, 1024);
    if (!id) return;
    if (event.status === "cancelled") return { id, ended: "cancelled" };
    if (declined(event)) return { id, ended: "declined" };
    const start = point(event.start);
    const end = point(event.end);
    if (!start || !end) return;
    const name = screened(words(event.summary, 2_000)).slice(0, 120).toWellFormed() || "(untitled)";
    const where = screened(words(event.location, 2_000)).slice(0, 60).toWellFormed();
    const when = `${start.allDay ? "all day " : ""}${start.text} until ${end.text}`;
    const full = `${name} · ${when}${where ? ` · ${where}` : ""}`;
    // Title, time and place can look like a code only once they stand together.
    const safe = screened(full) === full;
    const title = safe ? name : LEFT_OUT;
    const changedAt = Date.parse(String(event.updated));
    return {
      id,
      title,
      label: safe ? full : `${title} · ${when}`,
      stamp: `${title} · ${start.stamp} ${end.stamp} · ${safe ? where : ""}`,
      start: start.at,
      until: end.at,
      busy:
        !start.allDay && event.transparency !== "transparent" && !NOT_BUSY.includes(String(event.eventType)),
      ...(Number.isNaN(changedAt) ? {} : { changedAt }),
    };
  });

  const ended = new Map<string, Ended["ended"]>();
  const events = new Map<string, Event>();
  for (const entry of entries)
    if ("ended" in entry) ended.set(entry.id, entry.ended);
    else events.set(entry.id, entry);
  const items = [...events.values()].map(({ title: _title, start, busy, ...item }): Item => {
    // One that starts as another ends does not overlap it.
    const others = [...events.values()].filter(
      (other) =>
        busy && other.busy && other.id !== item.id && other.start < item.until && start < other.until,
    );
    return {
      ...item,
      overlaps: others.map(({ id }) => id),
      ...(others.length ? { note: overlapNote(others) } : {}),
    };
  });
  // An entry that could not be read must not look like a cancelled event.
  return { items, ended, complete: !token && entries.length === raw.length };
}
