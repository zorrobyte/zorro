/** Compares what an app lists now with what it listed before. No model is involved. */
import { minute } from "../proactive/policy.ts";
import { screened } from "./private.ts";

export type Item = {
  id: string;
  /** What the owner would recognize. A different label for the same id is a change. */
  label: string;
  /** Tells a change instead of the label, where that depends on more than the item, such as the time zone. */
  stamp?: string;
  note?: string;
  /** When it stops mattering. */
  until: number;
  /** Known only where the app says so: tells an edited item from one that merely came into view. */
  changedAt?: number;
  /** Ids of other items at the same time. Absent where that means nothing, as for mail. */
  overlaps?: string[];
};
export type Seen = Pick<Item, "id" | "label" | "stamp" | "until" | "overlaps">;

export type Reading = {
  items: Item[];
  /** Every current item is listed, so a missing one is gone. */
  complete: boolean;
  /** Items the app still lists although they are over for the owner. */
  ended?: ReadonlyMap<string, "cancelled" | "declined">;
};

export type Change = {
  text: string;
  /** Keys of the facts it states. Once all of them are outdated, so is the change. */
  about: string[];
  /** The overlaps its note mentions, as "id\nother id". */
  notes: string[];
  until: number;
};
/** An observation that was handed on, and what would make it wrong. */
export type Notice = Pick<Change, "about" | "notes" | "until"> & { id: string };

/** Ids hold no line breaks, so these keys are unambiguous. */
const mention = (id: string, other: string) => `${id}\n${other}`;
const pair = (id: string, other: string) => (id < other ? mention(id, other) : mention(other, id));

const describe = (item: Item) => `${item.label}${item.note ? `\n  ${item.note}` : ""}`;

function differs(old: Seen, item: Item) {
  if (old.stamp !== undefined && item.stamp !== undefined) return old.stamp !== item.stamp;
  // A label from before screening differs only because something private is now left out.
  return old.label !== item.label && screened(old.label) === old.label;
}

/**
 * What to remember now, what changed, and which earlier facts no longer hold. The first reading is remembered without
 * reporting anything. `told` has the overlaps that earlier observations mentioned.
 */
export function diff(
  previous: readonly Seen[] | undefined,
  reading: Reading,
  since: number,
  now: number,
  told: ReadonlySet<string> = new Set(),
) {
  const current = new Map(reading.items.map((item) => [item.id, item]));
  const known = new Map(previous?.map((item) => [item.id, item]));
  const changes: Change[] = [];
  const outdated = new Set<string>();
  const report = (item: Item, text: string) => {
    outdated.add(item.id);
    const notes = (item.overlaps ?? []).map((other) => mention(item.id, other));
    changes.push({ text, about: [item.id], notes, until: item.until });
  };
  // The margin covers clock differences and changes the app listed late.
  const recent = (item: Item) => (item.changedAt ?? now) >= since - 10 * minute;

  const seen: Seen[] = [...current.values()].map(({ id, label, stamp, until, overlaps }) => {
    // An overlap with an item that a cut-off list leaves out still stands.
    const kept = reading.complete
      ? []
      : (known.get(id)?.overlaps ?? []).filter((other) => !current.has(other) && !reading.ended?.has(other));
    return {
      id,
      label,
      until,
      ...(stamp === undefined ? {} : { stamp }),
      ...(overlaps ? { overlaps: [...overlaps, ...kept] } : {}),
    };
  });
  if (!previous) return { seen, changes, outdated };

  for (const old of previous) {
    const item = current.get(old.id);
    const ended = reading.ended?.get(old.id);
    const gone = (text: string) =>
      changes.push({ text: `${text}: ${screened(old.label)}`, about: [old.id], notes: [], until: old.until });
    if (item) {
      if (differs(old, item)) report(item, `Changed: ${describe(item)}\n  Before: ${old.label}`);
    } else if (old.until <= now) continue;
    // Declining was the owner's own doing. What was said about the event no longer matters.
    else if (ended === "declined") outdated.add(old.id);
    else if (ended === "cancelled") gone("Cancelled");
    else if (reading.complete) gone("Cancelled or moved out of the next seven days");
    else
      seen.push({
        ...old,
        label: screened(old.label),
        ...(old.overlaps ? { overlaps: [...old.overlaps] } : {}),
      });
  }
  for (const item of current.values())
    if (!known.has(item.id) && recent(item)) report(item, `New: ${describe(item)}`);

  const reported = new Set(changes.flatMap(({ about }) => about));
  for (const item of current.values())
    for (const id of item.overlaps ?? []) {
      const other = current.get(id);
      // Each pair once, and not when a line above already has it as a note.
      if (!other || item.id > id || reported.has(item.id) || reported.has(id)) continue;
      // An item saved before overlaps were recorded may have had this one all along.
      const had = (old: Seen | undefined, partner: string) =>
        old !== undefined && (old.overlaps?.includes(partner) ?? true);
      if (had(known.get(item.id), id) || had(known.get(id), item.id)) continue;
      if (!recent(item) && !recent(other)) continue;
      changes.push({
        text: `Overlap: ${item.label}\n  With: ${other.label}`,
        about: [pair(item.id, id)],
        notes: [],
        until: Math.min(item.until, other.until),
      });
    }
  for (const old of previous)
    for (const id of old.overlaps ?? []) {
      const item = current.get(old.id);
      const other = current.get(id);
      if (!item || !other || item.overlaps?.includes(id)) continue;
      outdated.add(pair(old.id, id));
      if (reported.has(old.id) || !told.has(mention(old.id, id))) continue;
      report(item, `No longer overlapping: ${describe(item)}\n  With: ${other.label}`);
    }
  return { seen, changes, outdated };
}

/** The same, with the changes as text only. */
export function compare(previous: readonly Seen[] | undefined, reading: Reading, since: number, now: number) {
  const { seen, changes } = diff(previous, reading, since, now);
  return { seen, changes: changes.map(({ text }) => text) };
}
