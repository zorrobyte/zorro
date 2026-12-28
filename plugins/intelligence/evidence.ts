import { createHash } from "node:crypto";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { ownWords, sensitive } from "../memory/screen.ts";

/** Facts and people are not among these: they live in Hindsight only. */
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
};

export type Candidate = {
  kind: Kind;
  title: string;
  text: string;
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

export function itemId({ kind, title }: Pick<Candidate, "kind" | "title">) {
  return fingerprint(
    `${kind}:${title
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim()}`,
  ).slice(0, 24);
}

export const isItemId = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{24}$/.test(value);

export function sourceId(source: Pick<Source, "kind" | "id">) {
  return `${source.kind}:${source.id}`;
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

/** Details are optional extras: a missing or malformed one is left out, and the idea itself stays. */
function ideaDetail(value: Record<string, unknown>): IdeaDetail {
  const short = (text: unknown, limit: number) => {
    const trimmed = typeof text === "string" ? text.trim() : "";
    return trimmed.length <= limit ? trimmed : "";
  };
  const category = ideaCategories.find((known) => known === value.category) ?? "other";
  const includes = (Array.isArray(value.includes) ? (value.includes as unknown[]) : [])
    .map((entry) => short(entry, 160))
    .filter(Boolean)
    .slice(0, 6);
  return { category, includes, how: short(value.how, 600) };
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
    const written = [title, text, ...(idea ? [...idea.includes, idea.how] : [])].join("\n");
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
