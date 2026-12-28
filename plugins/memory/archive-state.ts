/** What the dated sources add up to. It is worked out from them on every use and stored nowhere. */
import { ArchiveError, type Entry, keyOf } from "./archive-format.ts";
import type { Memory } from "./claims.ts";

export type Source = { day: string; text: string; entries: Entry[] };

export type State = {
  sources: ReadonlyMap<string, Source>;
  records: Map<string, Memory>;
  /** The facts of each document that is done. */
  documents: Map<string, Set<string>>;
  /** When each fact that was replaced ended. */
  ended: Map<string, number>;
  /** When each fact was last said. */
  said: Map<string, number>;
  /** Hashes of forgotten words, with the time from which they may be learned anew. */
  blocks: Map<string, number>;
  demotions: Set<string>;
};

const latest = (times: Map<string, number>, key: string, at: number) =>
  times.set(key, Math.max(at, times.get(key) ?? 0));

const iso = (at: number) => new Date(at).toISOString();

export function fold(
  sources: ReadonlyMap<string, Source>,
  { now, dayOf }: { now: number; dayOf: (at: number) => string },
): State {
  const state: State = {
    sources,
    records: new Map(),
    documents: new Map(),
    ended: new Map(),
    said: new Map(),
    blocks: new Map(),
    demotions: new Set(),
  };
  const { records, documents, ended, said, blocks, demotions } = state;
  const all = [...sources].flatMap(([path, { day, entries }]) =>
    entries.map((entry) => ({ path, day, entry })),
  );
  const belongs = (document: string, ids: readonly string[]) =>
    documents.set(document, new Set([...(documents.get(document) ?? []), ...ids]));
  const place = (path: string, day: string, line: number, id: string) => ({
    path,
    line,
    uri: `memory://${day}/${id}`,
  });

  // Forgetting wins over any other line, such as one that an editor or a sync tool brought back.
  for (const { path, day, entry } of all) {
    if (!("meta" in entry) || entry.meta.op !== "forgotten") continue;
    const { id, doc, at, gone, block } = entry.meta;
    latest(blocks, block, gone);
    belongs(doc, [id]);
    records.set(id, {
      text: "",
      kind: "fact",
      salience: "normal",
      confidence: 0,
      quote: "",
      evidence: [],
      id,
      type: "world",
      document_id: doc,
      mentioned_at: iso(at),
      ...place(path, day, entry.line, id),
      status: "forgotten",
    });
  }

  const written = new Map<string, string>();
  for (const { path, day, entry } of all) {
    const { line, text } = entry;
    if ("note" in entry) {
      const id = entry.note;
      if (records.has(id)) continue;
      const at = Date.parse(`${day}T00:00:00Z`);
      latest(said, id, at);
      records.set(id, {
        text,
        kind: "fact",
        salience: "normal",
        confidence: 1,
        quote: text,
        evidence: [],
        id,
        type: "world",
        document_id: `note-${day}`,
        mentioned_at: iso(at),
        ...place(path, day, line, id),
        status: "active",
      });
      continue;
    }
    const { meta } = entry;
    switch (meta.op) {
      case "claim": {
        const { op: _, id, doc, at, ...claim } = meta;
        belongs(doc, [id]);
        if (records.get(id)?.status === "forgotten") break;
        const content = JSON.stringify([text, meta]);
        if (written.has(id)) {
          if (written.get(id) !== content) throw new ArchiveError(`${path}:${line} repeats an id`);
          break;
        }
        written.set(id, content);
        latest(said, id, at);
        if (claim.supersedes !== undefined) latest(ended, claim.supersedes, at);
        records.set(id, {
          ...claim,
          text,
          evidence: [...claim.evidence],
          id,
          type: claim.kind === "event" ? "experience" : "world",
          document_id: doc,
          mentioned_at: iso(at),
          ...place(path, day, line, id),
          status: "active",
        });
        break;
      }
      case "seen":
        latest(said, meta.id, meta.at);
        break;
      case "done":
        belongs(meta.doc, meta.ids);
        // Also kept apart from the new fact, so that the old one stays ended if the owner removes the new one's line.
        for (const id of meta.ended) latest(ended, id, meta.at);
        break;
      case "demoted":
        demotions.add(meta.id);
        break;
    }
  }

  const today = dayOf(now);
  for (const record of records.values()) {
    if (record.status === "forgotten") continue;
    const { id, validUntil } = record;
    const last = said.get(id) ?? 0;
    if (last > Date.parse(record.mentioned_at)) record.reinforcedAt = iso(last);
    if (ended.has(id)) record.status = "superseded";
    // A date counts to its end where the owner lives, a time to the moment itself.
    else if (validUntil && (validUntil.length === 10 ? today > validUntil : Date.parse(validUntil) <= now))
      record.status = "expired";
  }
  return state;
}

/** The fact with each text. When there are several, the one that is in use, or else the one said last. */
export function byText({ records, said }: State): Map<string, Memory> {
  const found = new Map<string, Memory>();
  for (const record of records.values()) {
    if (record.status === "forgotten") continue;
    const key = keyOf(record.text);
    const other = found.get(key);
    const newer = other && (said.get(record.id) ?? 0) >= (said.get(other.id) ?? 0);
    if (!other || record.status === "active" || (other.status !== "active" && newer)) found.set(key, record);
  }
  return found;
}
