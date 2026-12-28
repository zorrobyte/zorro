/** Finds facts in the owner's messages with memory's own extraction, which checks every quote. Saves nothing. */

import { expired, localDay } from "../memory/archive-format.ts";
import type { Ask, Claim, Evidence } from "../memory/claims.ts";
import { extract, WINDOW } from "../memory/extract.ts";
import { isObject } from "../memory/extract-check.ts";
import { MAX_TITLE } from "./chats.ts";
import type { Found } from "./parse.ts";
import { type Excerpt, MAX_MESSAGE, MAX_MESSAGES } from "./select.ts";

const DAY = 86_400_000;

export interface Summary {
  found: Found[];
  /** Facts left out in code: they no longer hold, or name a date the owner's message does not. */
  dropped: number;
}

/** One part of a selection as the page sends it back, or undefined when it is anything else. */
export function readPart(value: unknown): Excerpt[] | undefined {
  if (!Array.isArray(value) || !value.length || value.length > MAX_MESSAGES) return undefined;
  const part: Excerpt[] = [];
  let size = 0;
  for (const entry of value) {
    if (!isObject(entry)) return undefined;
    const { text, chat, at } = entry;
    if (typeof text !== "string" || !text.trim() || text.length > MAX_MESSAGE) return undefined;
    if (typeof chat !== "string" || chat.length > MAX_TITLE) return undefined;
    if (at !== undefined && !(typeof at === "number" && at > 0 && at < Date.now() + DAY)) return undefined;
    size += text.length;
    part.push({ text, chat, ...(at === undefined ? {} : { at }) });
  }
  return size > WINDOW ? undefined : part;
}

const DATES =
  /\b(?:(?:19|20)\d{2}|(?:mon|tues|wednes|thurs|fri|satur|sun)day|january|february|march|april|may(?=\s+\d)|june|july|august|september|october|november|december)\b/g;

/** Without knowing when a message was sent, a date can only come from its words. */
function inventsDate({ text, validUntil }: Claim, cited: readonly Excerpt[]): boolean {
  if (cited.every(({ at }) => at !== undefined)) return false;
  const said = cited.map((excerpt) => excerpt.text.toLowerCase()).join("\n");
  return (
    validUntil !== undefined || (text.toLowerCase().match(DATES) ?? []).some((date) => !said.includes(date))
  );
}

export async function summarize(
  part: readonly Excerpt[],
  ask: Ask,
  signal: AbortSignal,
  timeZone?: string,
): Promise<Summary> {
  const now = Date.now();
  const today = localDay(now, timeZone);
  // The numbers only live as long as this request.
  const evidence = part.map(
    ({ text, at }, index): Evidence => ({ id: String(index + 1), text, at: at ?? now, speaker: "owner" }),
  );
  const claims = await extract(evidence, [], ask, signal, timeZone);
  const found = claims.flatMap((claim): Found[] => {
    const cited = claim.evidence.flatMap((id) => part[Number(id) - 1] ?? []);
    const [source] = cited;
    const over = expired(claim.validUntil, now, today);
    if (!source || over || inventsDate(claim, cited)) return [];
    const { chat, at } = source;
    return [{ text: claim.text, source: { quote: claim.quote, chat, ...(at === undefined ? {} : { at }) } }];
  });
  return { found, dropped: claims.length - found.length };
}
