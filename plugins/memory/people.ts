/**
 * People and groups, by the labels the owner puts on facts. A label stands in the comment of its fact and goes wherever
 * the fact goes. The view of them is worked out from the facts in use each time, and stored nowhere.
 */
import { formatLine, labelKey, MAX_QUOTE, tidyLabels } from "./archive-format.ts";
import type { Source } from "./archive-state.ts";
import type { Label, Memory } from "./claims.ts";
import type { Labelled, People } from "./types.ts";

/** Whether this source has the line of a fact. */
export const holds = ({ entries }: Source, id: string): boolean =>
  entries.some((entry) =>
    "note" in entry ? entry.note === id : entry.meta.op === "claim" && entry.meta.id === id,
  );

/**
 * A source with these labels on a fact in place of the ones it had. A note gets the comment of a claim, under the id it
 * has already, and its words stay as typed. Undefined for a note with a comment of the owner's own: next to the
 * archive's, that would count as words.
 */
export function relabel({ day, text, entries }: Source, id: string, labels: Label[]): string | undefined {
  const lines = text.split("\n");
  let claimed = false;
  for (const entry of entries) {
    if (!("meta" in entry) || entry.meta.op !== "claim" || entry.meta.id !== id) continue;
    claimed = true;
    const { about: _, ...meta } = entry.meta;
    lines[entry.line - 1] = formatLine({ ...meta, ...(labels.length ? { about: labels } : {}) }, entry.text);
  }
  // The same words can be noted twice in a day. One comment is enough, as the archive counts them once.
  const note = claimed ? undefined : entries.find((entry) => "note" in entry && entry.note === id);
  if (!note || !labels.length) return lines.join("\n");

  const line = lines[note.line - 1]!;
  if (line.includes("<!--")) return undefined;
  const comment = formatLine({
    op: "claim",
    id,
    doc: `note-${day}`,
    at: Date.parse(`${day}T00:00:00Z`),
    kind: "fact",
    salience: "normal",
    confidence: 1,
    quote: note.text.length > MAX_QUOTE ? "" : note.text,
    evidence: [],
    about: labels,
  });
  lines[note.line - 1] = `${line.trimEnd()} ${comment}`;
  return lines.join("\n");
}

/** Everyone the facts are labelled with, by name. The facts come oldest first, so the newest spelling is shown. */
export function peopleIn(facts: readonly Memory[]): People {
  const found = new Map<string, Label & Labelled>();
  for (const { about = [] } of facts)
    for (const label of tidyLabels(about)) {
      const key = labelKey(label);
      found.set(key, { ...label, facts: (found.get(key)?.facts ?? 0) + 1 });
    }
  const all = [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
  const of = (wanted: Label["type"]) =>
    all.flatMap(({ type, name, facts }) => (type === wanted ? [{ name, facts }] : []));
  return { people: of("person"), groups: of("group") };
}
