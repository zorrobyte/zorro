/** Checks in code on every claim a model proposes. Nothing a model writes gets past these, whatever it is told. */
import type { Claim, Memory } from "./claims.ts";
import { type Frame, wording } from "./extract-frame.ts";
import { OMITTED, sensitive } from "./screen.ts";

const KINDS = ["fact", "preference", "boundary", "event", "correction"] as const;
const SALIENCE = ["high", "normal", "low"] as const;
/** Claims taken from one answer. */
export const MAX_CLAIMS = 16;
const MAX_TEXT = 400;
const MAX_QUOTE = 500;
const MAX_CITED = 4;
/** A model less sure than this is guessing. */
const MIN_CONFIDENCE = 0.5;
const DAY = 86_400_000;
/** These lose their meaning once the claim is read on another day. */
const RELATIVE =
  /\b(?:today|tonight|tomorrow|yesterday|(?:next|last|this|coming)\s+(?:week(?:end)?|month|year|morning|afternoon|evening|night|(?:mon|tues|wednes|thurs|fri|satur|sun)day))\b/i;

/** Mistakes a repair can fix. They are fixed names, so that no model's free text steers another one. */
export const FIXABLE = ["shape", "citation", "overstated", "kind", "date", "link", "unreviewed"] as const;
export type Fault = (typeof FIXABLE)[number];
export type Draft = { text: string; kind?: Claim["kind"]; quote: string; evidence: string[] };
export type Faulty = { fault: Fault; draft: Draft };
type Checked = { claim: Claim } | Faulty;

export const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** The day where Zorro runs, as YYYY-MM-DD. */
export const localDay = (at: number) => new Date(at).toLocaleDateString("sv-SE");

function isDay(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const at = Date.parse(value);
  return !Number.isNaN(at) && new Date(at).toISOString().slice(0, 10) === value;
}

const absent = (value: unknown) => value === undefined || value === null || value === "";

/** Whether the memory is more recent than the message. Old conversation must not undo it. */
function newer({ mentioned_at }: Memory, at: number) {
  // A date without a time stands for any moment of that day.
  return Date.parse(mentioned_at) - (mentioned_at.length <= 10 ? DAY : 0) > at;
}

export const draftOf = ({ text, kind, quote, evidence }: Draft): Draft => ({ text, kind, quote, evidence });

/** The claim, or what is wrong with it. Nothing when it must not be kept in any form. */
export function check(raw: unknown, { citable, known }: Frame): Checked | undefined {
  if (!isObject(raw)) return undefined;
  const text = typeof raw.text === "string" ? raw.text.replace(/\s+/g, " ").trim() : "";
  const quote = typeof raw.quote === "string" ? raw.quote.trim() : "";
  if (sensitive(text) || sensitive(quote)) return undefined;
  const cited = Array.isArray(raw.evidence) ? [...new Set<unknown>(raw.evidence)] : [];
  const sources = cited.flatMap((id) => (typeof id === "string" ? (citable.get(id) ?? []) : []));
  const kind = KINDS.find((known) => known === raw.kind);
  const salience = SALIENCE.find((known) => known === raw.salience);
  const { confidence, validUntil, supersedes } = raw;

  const wrong = (fault: Fault): Faulty => ({
    fault,
    draft: {
      text: text.slice(0, MAX_TEXT),
      ...(kind ? { kind } : {}),
      quote: quote.slice(0, MAX_QUOTE),
      evidence: sources.slice(0, MAX_CITED).map(({ id }) => id),
    },
  });
  if (!text || text.length > MAX_TEXT || !kind || !salience) return wrong("shape");
  if (typeof confidence !== "number" || !(confidence >= 0 && confidence <= 1)) return wrong("shape");
  if (confidence < MIN_CONFIDENCE) return undefined;

  if (!sources.length || sources.length !== cited.length || sources.length > MAX_CITED)
    return wrong("citation");
  if (!/[\p{L}\p{N}]/u.test(quote) || /[\r\n]/.test(quote) || quote.length > MAX_QUOTE)
    return wrong("citation");
  const source = sources.find((message) => message.text.includes(quote));
  if (!source || quote.includes(OMITTED)) return wrong("citation");

  if (!absent(validUntil) && !(isDay(validUntil) && validUntil >= localDay(source.at))) return wrong("date");
  if (kind !== "preference" && kind !== "boundary" && RELATIVE.test(text)) return wrong("date");

  if (!absent(supersedes)) {
    const target = typeof supersedes === "string" ? known.get(supersedes) : undefined;
    if (kind !== "correction" || !target) return wrong("link");
    if (newer(target, source.at)) return undefined;
  }
  return {
    claim: {
      text,
      kind,
      salience: kind === "correction" ? "high" : salience,
      confidence,
      quote,
      // The quoted message comes first.
      evidence: [source.id, ...sources.map(({ id }) => id).filter((id) => id !== source.id)],
      ...(absent(validUntil) ? {} : { validUntil: validUntil as string }),
      ...(absent(supersedes) ? {} : { supersedes: supersedes as string }),
    },
  };
}

/** Checks a list, leaving out what is known already or in `kept`. One memory can only be replaced once. */
export function collect(raws: readonly unknown[], frame: Frame, kept: readonly Claim[] = []) {
  const claims: Claim[] = [];
  const faulty: Faulty[] = [];
  const seen = new Set([...frame.wordings, ...kept.map(({ text }) => wording(text))]);
  const replaced = new Set(kept.map(({ supersedes }) => supersedes));
  for (const raw of raws) {
    const checked = check(raw, frame);
    if (!checked) continue;
    if ("fault" in checked) {
      faulty.push(checked);
      continue;
    }
    const { claim } = checked;
    if (seen.has(wording(claim.text))) continue;
    if (claim.supersedes !== undefined && replaced.has(claim.supersedes)) {
      faulty.push({ fault: "link", draft: draftOf(claim) });
      continue;
    }
    seen.add(wording(claim.text));
    if (claim.supersedes !== undefined) replaced.add(claim.supersedes);
    claims.push(claim);
  }
  return { claims, faulty };
}
