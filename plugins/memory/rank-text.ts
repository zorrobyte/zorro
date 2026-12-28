/** Word matching for recall: exact identifiers, rare words over common ones, and small spelling mistakes. */
import { plain } from "./screen.ts";

/** Words that say nothing about the topic, without apostrophes. A query of these alone finds nothing. */
const STOP = new Set(
  `a about after again all also am an and any are as at be because been before being but by can cant could did didnt do
  does doesnt doing done dont for from get give go going got had has have having he hello her here hers hey hi him his
  how i id if ill im in into is isnt it its ive just know let like make many may me might mine more most much my need no
  not now of off ok okay on once one only or other our out over please really remember remind said say says she should
  so some something tell than thank thanks that the their them then there these they thing things think this those to
  too up us use very want was we were what whats when where which while who whom whose why will with wont would yes yet
  you your`.split(/\s+/),
);

/** Scripts written without spaces. Their runs are matched by pairs of characters. */
const UNSPACED = String.raw`(?=[\p{L}\p{N}])[\p{scx=Han}\p{scx=Hira}\p{scx=Kana}]`;
const UNSPACED_START = new RegExp(`^${UNSPACED}`, "u");
const WORD = new RegExp(String.raw`(?:${UNSPACED})+|(?:(?!${UNSPACED})[\p{L}\p{N}\p{M}])+`, "gu");
/** Invoice numbers, versions, dates and addresses: INV-2231, 1.12.0, 2026-05-03, ana@example.com */
const IDENTIFIER = /[\p{L}\p{N}]+(?:[-._/@:+#][\p{L}\p{N}]+)+/gu;

const MAX_INDEXED = 4_000;
const MAX_TERMS = 64;
/** A long message is about a few things, so a memory is measured against this many of its rarest words. */
const TOPIC = 4;
/** Share of the topic that a memory has to cover. One rare word is enough, one common word is not. */
const MIN_SHARE = 0.2;
const QUOTE_WEIGHT = 0.6;
const MISSPELLED_WEIGHT = 0.7;
const PHRASE_BONUS = 0.1;

const fold = (text: string) =>
  plain(text)
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .normalize("NFC")
    .replace(/'s\b/g, "")
    .replaceAll("'", "");

function singular(word: string): string {
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 4 && /(?:ss|x|zz|ch|sh)es$/.test(word)) return word.slice(0, -2);
  return word.length > 3 && /[^sui]s$/.test(word) ? word.slice(0, -1) : word;
}

/** The words that carry meaning. With `whole`, an identifier counts only as itself, not also by its parts. */
function terms(text: string, whole: boolean): string[] {
  const found: string[] = [];
  const rest = fold(text).replace(IDENTIFIER, (id) => {
    if (!/[\d@]/.test(id)) return id;
    found.push(id);
    return whole ? " " : id;
  });
  for (const word of rest.match(WORD) ?? []) {
    if (UNSPACED_START.test(word)) {
      const letters = [...word];
      if (letters.length === 1) found.push(word);
      for (let at = 1; at < letters.length; at++) found.push(`${letters[at - 1]}${letters[at]}`);
    } else if (!STOP.has(word)) found.push(singular(word));
  }
  return found;
}

/** Insertions, deletions, substitutions and swaps of neighbours that turn one word into the other. */
function distance(a: string, b: string): number {
  let before: number[] = [];
  let last = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      let edits = Math.min(row[j - 1]! + 1, last[j]! + 1, last[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        edits = Math.min(edits, before[j - 2]! + 1);
      row.push(edits);
    }
    before = last;
    last = row;
  }
  return last[b.length]!;
}

const letters = (word: string) => [...word].sort().join("");

/** Whether an unknown word is likely a typo of a known one. Short words differ by one letter too often to guess. */
function misspells(word: string, known: string): boolean {
  const allowed = word.length < 8 ? 1 : 2;
  if (word[0] !== known[0] || Math.abs(word.length - known.length) > allowed) return false;
  // "house" is not a typo of "horse", "dentsit" is one of "dentist".
  if (word.length < 7 && word.length === known.length && letters(word) !== letters(known)) return false;
  return distance(word, known) <= allowed;
}

export interface TextIndex {
  /** How well each text covers the query: 0 for no match, about 1 when it covers the whole topic. */
  score(query: string): Float64Array;
}

export function indexTexts(rows: readonly { text: string; quote: string }[]): TextIndex {
  /** For each term, the rows that have it and how much it counts there. */
  const postings = new Map<string, Map<number, number>>();
  const add = (term: string, row: number, weight: number) => {
    const rowsWith = postings.get(term) ?? new Map<number, number>();
    postings.set(term, rowsWith);
    rowsWith.set(row, Math.max(weight, rowsWith.get(row) ?? 0));
  };
  const sequences = rows.map(({ text, quote }, row) => {
    const own = terms(text.slice(0, MAX_INDEXED), false);
    for (const term of own) add(term, row, 1);
    for (const term of terms(quote.slice(0, MAX_INDEXED), false)) add(term, row, QUOTE_WEIGHT);
    return ` ${own.join(" ")} `;
  });

  const rowsFor = (term: string): Map<number, number> => {
    const exact = postings.get(term);
    if (exact) return exact;
    const guessed = new Map<number, number>();
    if (term.length < 5 || !/^\p{L}+$/u.test(term)) return guessed;
    for (const [known, rowsWith] of postings)
      if (misspells(term, known))
        for (const [row, weight] of rowsWith)
          guessed.set(row, Math.max(weight * MISSPELLED_WEIGHT, guessed.get(row) ?? 0));
    return guessed;
  };
  const rarity = (count: number) => Math.log(1 + (rows.length - count + 0.5) / (count + 0.5));
  const rarest = rarity(1);

  return {
    score(query) {
      const scores = new Float64Array(rows.length);
      const sequence = terms(query, true).slice(0, MAX_TERMS);
      const weights: number[] = [];
      for (const term of new Set(sequence)) {
        const found = rowsFor(term);
        // In a small memory every word is common, so a word never loses all its weight.
        const weight = Math.max(rarity(Math.max(1, found.size)), rarest * 0.35);
        weights.push(weight);
        for (const [row, strength] of found) scores[row]! += weight * strength;
      }
      const topic = weights
        .sort((a, b) => b - a)
        .slice(0, TOPIC)
        .reduce((sum, weight) => sum + weight, 0);
      const phrase = sequence.length > 1 ? ` ${sequence.join(" ")} ` : undefined;
      for (let row = 0; row < scores.length; row++) {
        const share = topic ? scores[row]! / topic : 0;
        // Covering more than the topic still counts, but only to order the best ones.
        const covered = share > 1 ? 1 + (share - 1) / 10 : share;
        const bonus = phrase && sequences[row]!.includes(phrase) ? PHRASE_BONUS : 0;
        scores[row] = share < MIN_SHARE ? 0 : covered + bonus;
      }
      return scores;
    },
  };
}
