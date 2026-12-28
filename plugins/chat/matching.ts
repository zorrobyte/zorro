/** Which messages a chat search finds, and the part of them it shows. */

/** A hit. The offsets count in `text`: the message on one line, in composed (NFC) characters. */
export interface Match {
  text: string;
  start: number;
  end: number;
}
/** Words between double quotes are one term. A prefix may end inside a word. */
type Term = { text: string; prefix: boolean };

const LEAD = 50; // most characters shown before the hit
const LENGTH = 180; // most characters shown of the message, besides the ellipsis before them

/** A character of a word, in the scripts that set words apart. In the others a word can start and end anywhere. */
const SPACED =
  /^[[\p{L}\p{M}\p{N}]--[\p{scx=Han}\p{scx=Hira}\p{scx=Kana}\p{scx=Bopo}\p{scx=Hang}\p{scx=Thai}\p{scx=Laoo}\p{scx=Khmr}\p{scx=Mymr}]]$/v;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim().normalize("NFC");

/** Evens out case and curly quotes. Keeps the length, so offsets hold for the original too: only İ would grow. */
const fold = (line: string) =>
  line.replaceAll("İ", "I").toLowerCase().replaceAll("ς", "σ").replace(/[‘’]/g, "'").replace(/[“”]/g, '"');

function termsOf(query: string): Term[] {
  // A page may send İ in lower case, which is an i with a dot of its own.
  const line = fold(oneLine(query)).replaceAll("i\u0307", "i");
  const found = Array.from(line.matchAll(/"([^"]*)("?)|\S+/g), ([all, quoted, closed]) => ({
    // An emoji is the same with and without the mark that asks for its colours.
    text: (quoted ?? all).trim().replace(/\uFE0F$/, ""),
    closed: closed === '"',
  }));
  const terms = found.filter(({ text }) => text);
  return terms.map(({ text, closed }, i) => ({ text, prefix: i === terms.length - 1 && !closed }));
}

/** Whether a word goes on from before this offset to after it. */
function insideWord(line: string, at: number): boolean {
  const before = [...line.slice(Math.max(0, at - 2), at)].at(-1) ?? "";
  const after = [...line.slice(at, at + 2)][0] ?? "";
  return SPACED.test(before) && SPACED.test(after);
}

function find(line: string, { text, prefix }: Term): { start: number; end: number } | undefined {
  for (let start = line.indexOf(text); start >= 0; start = line.indexOf(text, start + 1)) {
    const end = start + text.length;
    if (!insideWord(line, start) && (prefix || !insideWord(line, end))) return { start, end };
  }
  return undefined;
}

/**
 * Matches texts that hold every term of the query, in any order. Terms are whole words, except that the last one may
 * still be half typed. The offsets are those of the terms side by side if the text has them so, or else of the first.
 */
export function matcher(query: string): (text: string) => Match | undefined {
  const terms = termsOf(query);
  const [first] = terms;
  if (!first) return () => undefined;
  const phrase: Term = { text: terms.map(({ text }) => text).join(" "), prefix: terms.at(-1)!.prefix };
  return (message) => {
    const text = oneLine(message);
    const line = fold(text);
    if (!terms.every((term) => find(line, term))) return undefined;
    return { text, ...(find(line, phrase) ?? find(line, first)!) };
  };
}

/** The text around a hit, never cut inside a character or emoji. */
export function snippet({ text, start }: Match): string {
  const segments = graphemes.segment(text);
  const cut = (at: number) => segments.containing(at)?.index ?? text.length;
  const from = cut(Math.max(0, start - LEAD));
  const to = from + LENGTH >= text.length ? text.length : cut(from + LENGTH - 1);
  return `${from ? "…" : ""}${text.slice(from, to).trim()}${to < text.length ? "…" : ""}`;
}
