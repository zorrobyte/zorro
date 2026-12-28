import { createHash } from "node:crypto";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { ownerMessage, toLearn } from "../memory/learn.ts";
import { ownWords, sensitive } from "../memory/screen.ts";

/** Facts and people are not among these: they live in long-term memory only. */
export const kinds = ["reflection", "briefing", "skill", "feed", "idea"] as const;
export type Kind = (typeof kinds)[number];

export type Source = {
  kind: "chat" | "goal" | "web";
  id: string;
  at?: number;
  speaker: "owner" | "assistant" | "goal" | "public";
  url?: string;
  quote: string;
};

export type Evidence = Omit<Source, "quote"> & {
  text: string;
  version?: string;
  title?: string;
  goalId?: string;
};

export const ideaCategories = [
  "productivity",
  "learning",
  "creative",
  "wellbeing",
  "home",
  "money",
  "people",
  "other",
] as const;
export type IdeaCategory = (typeof ideaCategories)[number];

/** What an idea offers. It only describes help: nothing in it is ever run. */
export type IdeaDetail = {
  category: IdeaCategory;
  /** What the owner would get, one entry each. */
  includes: string[];
  how: string;
  /** After this the idea is pointless, for example because the event is over. */
  until?: number;
};

export type Candidate = {
  kind: Kind;
  title: string;
  text: string;
  /** Why the owner gets to see this. Entries from earlier versions do not have it. */
  reason?: string;
  sources: Source[];
  goalVersion?: string;
  /** Only on ideas. Ideas from earlier versions do not have it. */
  idea?: IdeaDetail;
};

export type Item = Candidate & {
  id: string;
  at: number;
  source: Source;
  previous?: { text: string; at: number; sources: Source[] }[];
};

export function fingerprint(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

const plainTitle = (title: string) =>
  title
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

export function itemId({ kind, title }: Pick<Candidate, "kind" | "title">) {
  return fingerprint(`${kind}:${plainTitle(title)}`).slice(0, 24);
}

const ARTICLES = new Set(["a", "an", "the", "my", "your"]);

/** The same for titles with the same words in another order, or with other articles. */
function subject({ kind, title }: Pick<Candidate, "kind" | "title">) {
  const words = [...new Set(plainTitle(title).split(" "))].sort();
  const telling = words.filter((word) => !ARTICLES.has(word));
  return `${kind}:${(telling.length ? telling : words).join(" ")}`;
}

/**
 * Gives a feed entry or idea the title its subject already has. A model rewords titles, and the id comes from the title,
 * so without this a dismissed or finished idea would return under a new one.
 */
export function withKnownTitles(
  candidates: readonly Candidate[],
  items: readonly Pick<Candidate, "kind" | "title">[],
): Candidate[] {
  const known = new Set(items.map(itemId));
  const titles = new Map<string, string>();
  for (const item of items) if (!titles.has(subject(item))) titles.set(subject(item), item.title);
  const taken = new Set<string>();
  return candidates.flatMap((candidate) => {
    const { kind } = candidate;
    const free = (kind === "feed" || kind === "idea") && !known.has(itemId(candidate));
    const title = (free && titles.get(subject(candidate))) || candidate.title;
    const id = itemId({ kind, title });
    if (taken.has(id)) return [];
    taken.add(id);
    if (free) titles.set(subject(candidate), title);
    return [{ ...candidate, title }];
  });
}

export const isItemId = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{24}$/.test(value);

export function sourceId(source: Pick<Source, "kind" | "id">) {
  return `${source.kind}:${source.id}`;
}

/** Whether any of these sources is a chat message the owner deleted or hid from Zorro. */
export const restsOn = (sources: readonly Source[], removed: ReadonlySet<number>) =>
  sources.some(({ kind, id }) => kind === "chat" && removed.has(Number(id)));

/** The items, and their earlier versions, that rest on nothing the owner deleted or hid. Nothing stored changes. */
export function withoutRemoved(items: readonly Item[], removed: ReadonlySet<number>): Item[] {
  return items
    .filter((item) => !restsOn(item.sources, removed))
    .map((item) =>
      item.previous?.some((old) => restsOn(old.sources, removed))
        ? { ...item, previous: item.previous.filter((old) => !restsOn(old.sources, removed)) }
        : item,
    );
}

/**
 * The ids of the entries a review may quote. The owner's messages count by the rules of long-term memory, so not those
 * they took back. An answer of Zorro's can repeat what the owner said, so it only counts after a message that does. One
 * whose message is not among the entries is left out too.
 */
export function quotable(entries: readonly EntryRecord[], removed: ReadonlySet<number>): Set<number> {
  const there = entries.filter(({ id }) => !removed.has(id));
  const said = new Set(toLearn(there).map(({ id }) => Number(id)));
  const usable = new Set<number>();
  let open = false;
  for (const entry of entries) {
    if (ownerMessage(entry)) open = said.has(entry.id);
    if (open && !removed.has(entry.id)) usable.add(entry.id);
  }
  return usable;
}

export function chatEvidence(entry: EntryRecord, includeAssistant: boolean): Evidence | undefined {
  const message = entry.model?.[0];
  const data = entry.data as { source?: string; text?: string; at?: number } | undefined;
  const id = String(entry.id);
  if (
    entry.kind === "zorro.message" &&
    message?.role === "user" &&
    data?.source === "owner" &&
    typeof data.text === "string" &&
    typeof data.at === "number"
  ) {
    const text = ownWords(data.text);
    if (!text || sensitive(text)) return;
    return { kind: "chat", id, at: data.at, text: text.slice(0, 2500), speaker: "owner" };
  }
  if (!includeAssistant || message?.role !== "assistant" || message.stopReason !== "stop") return;
  const text = message.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("")
    .trim();
  if (text && !sensitive(text))
    return { kind: "chat", id, at: message.timestamp, text: text.slice(0, 2500), speaker: "assistant" };
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function readJson(answer: string): unknown {
  return JSON.parse(answer.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ""));
}

/** The trimmed text, or nothing when it is no text or too long. */
const short = (text: unknown, limit: number) => {
  const trimmed = typeof text === "string" ? text.trim() : "";
  return trimmed.length <= limit ? trimmed : "";
};

/** The end of an ISO day. Anything else, including a day that does not exist, is no deadline. */
function deadline(value: unknown): number | undefined {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
  const end = Date.parse(`${value}T23:59:59.999Z`);
  return Number.isNaN(end) || new Date(end).toISOString().slice(0, 10) !== value ? undefined : end;
}

/** Details are optional extras: a missing or malformed one is left out, and the idea itself stays. */
function ideaDetail(value: Record<string, unknown>): IdeaDetail {
  const until = deadline(value.deadline);
  const category = ideaCategories.find((known) => known === value.category) ?? "other";
  const includes = (Array.isArray(value.includes) ? (value.includes as unknown[]) : [])
    .map((entry) => short(entry, 160))
    .filter(Boolean)
    .slice(0, 6);
  return { category, includes, how: short(value.how, 600), ...(until === undefined ? {} : { until }) };
}

export function parseCandidates(raw: unknown, allowed: readonly Kind[], evidence: readonly Evidence[]) {
  if (!Array.isArray(raw) || raw.length > 12) throw new Error("Invalid proposal list.");
  const indexed = new Map(evidence.map((entry) => [sourceId(entry), entry]));
  const result: Candidate[] = [];
  const keys = new Set<string>();
  for (const value of raw) {
    if (
      !object(value) ||
      !allowed.includes(value.kind as Kind) ||
      typeof value.title !== "string" ||
      typeof value.text !== "string" ||
      !Array.isArray(value.sources) ||
      value.sources.length > 4
    )
      continue;
    const kind = value.kind as Kind;
    const title = value.title.trim();
    const text = value.text.trim();
    const idea = kind === "idea" ? ideaDetail(value) : undefined;
    const reason = short(value.reason, 240);
    const written = [title, text, reason, ...(idea ? [...idea.includes, idea.how] : [])].join("\n");
    if (!title || !text || title.length > 100 || text.length > 1200 || sensitive(written)) continue;
    const sources: Source[] = [];
    const seen = new Set<string>();
    let goalVersion: string | undefined;
    let goalId: string | undefined;
    const webGoals: string[] = [];
    for (const input of value.sources as unknown[]) {
      if (!object(input) || typeof input.ref !== "string" || typeof input.quote !== "string") continue;
      const entry = indexed.get(input.ref);
      const quote = input.quote.trim();
      if (!entry || !quote || quote.length > 320 || seen.has(input.ref) || !entry.text.includes(quote))
        continue;
      if (entry.kind === "goal") {
        if (kind !== "briefing" || title !== entry.title) continue;
        goalVersion = entry.version;
        goalId = entry.id;
      }
      if (entry.kind === "web") {
        if (kind !== "briefing" || !entry.goalId) continue;
        webGoals.push(entry.goalId);
      }
      seen.add(input.ref);
      sources.push({
        id: entry.id,
        kind: entry.kind,
        speaker: entry.speaker,
        ...(entry.at === undefined ? {} : { at: entry.at }),
        ...(entry.url === undefined ? {} : { url: entry.url }),
        quote,
      });
    }
    if (
      sources.length !== value.sources.length ||
      sources.length === 0 ||
      (kind === "skill" && sources.filter((source) => source.kind === "chat").length < 2) ||
      (kind === "briefing" &&
        (sources.filter((source) => source.kind === "goal").length !== 1 ||
          webGoals.some((id) => id !== goalId)))
    )
      continue;
    const candidate: Candidate = {
      kind,
      title,
      text,
      ...(reason ? { reason } : {}),
      sources,
      ...(goalVersion === undefined ? {} : { goalVersion }),
      ...(idea ? { idea } : {}),
    };
    const key = itemId(candidate);
    if (keys.has(key)) continue;
    keys.add(key);
    result.push(candidate);
  }
  return result;
}
