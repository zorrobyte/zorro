/**
 * Which lines say what a forgotten fact said. A standing file words facts anew, so its lines are also matched by the
 * telling words they share with the fact: those that no fact in use has. When in doubt, the line goes.
 */
import { formatLine, keyOf } from "./archive-format.ts";
import type { Source } from "./archive-state.ts";
import type { Memory } from "./claims.ts";

/** Share of the telling words, of the line or of the fact, that a line needs to have in common. */
const ENOUGH = 0.5;
/** A shorter phrase, such as the quote "yes", has to be the whole line. */
const MIN_PHRASE = 8;

const segmenter = new Intl.Segmenter(undefined, { granularity: "word" });
const LETTERS = /^[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}'’]+$/u;
const YEAR = /^(?:19|20)\d\d$/;
const COMMON = new Set(
  (
    "about after also always because been before does doing each every from have having into just know known likes " +
    "like lives live loves love more most much never only other owner over prefers prefer said says some than that " +
    "their them then there these they this user very wants want were what when where which while will with would " +
    "works work your"
  ).split(" "),
);

const plain = (text: string) => keyOf(text).toLowerCase();

/** Words cut short, so that "allergic" and "allergy" are alike. */
function wordsOf(text: string): Set<string> {
  const words = new Set<string>();
  for (const { segment, isWordLike } of segmenter.segment(plain(text)))
    if (
      isWordLike &&
      !COMMON.has(segment) &&
      !YEAR.test(segment) &&
      (segment.length > 3 || !LETTERS.test(segment))
    )
      words.add(segment.slice(0, 5));
  return words;
}

export function matcher(targets: readonly Memory[], remaining: readonly Memory[]): (line: string) => boolean {
  const kept = new Set(remaining.map(({ text }) => plain(text)));
  const shared = new Set(remaining.flatMap(({ text }) => [...wordsOf(text)]));
  const phrases = targets.flatMap(({ text, quote }) => [plain(text), plain(quote)]).filter(Boolean);
  const telling = targets.map(({ text }) => wordsOf(text).difference(shared)).filter(({ size }) => size);
  return (line) => {
    const words = plain(line);
    if (!words || kept.has(words)) return false;
    if (phrases.some((phrase) => (phrase.length < MIN_PHRASE ? words === phrase : words.includes(phrase))))
      return true;
    const own = wordsOf(line);
    return telling.some((fact) => {
      const common = own.intersection(fact).size;
      return common > 0 && common / Math.min(own.size, fact.size) >= ENOUGH;
    });
  };
}

/**
 * A source without what repeats the forgotten facts: earlier lines of the standing files, quotes of other facts, and
 * free text. The facts themselves stay for `bury`, because their words are what the rest is found by.
 */
export function withoutTraces(
  { day, text, entries }: Source,
  ids: ReadonlySet<string>,
  says: (line: string) => boolean,
) {
  const at = new Map(entries.map((entry) => [entry.line, entry]));
  return text
    .split("\n")
    .flatMap((line, index) => {
      const entry = at.get(index + 1);
      // The heading is a date, which a fact with a number in it could seem to share.
      if (!entry) return line.trim() !== `# ${day}` && says(line) ? [] : [line];
      if ("note" in entry) return [line];
      const { meta } = entry;
      if (meta.op === "demoted") return says(entry.text) ? [] : [line];
      if (meta.op !== "claim" || ids.has(meta.id) || !meta.quote || !says(meta.quote)) return [line];
      return [formatLine({ ...meta, quote: "" }, entry.text)];
    })
    .join("\n");
}

/** A source with only a block in place of each forgotten fact. */
export function bury({ day, text, entries }: Source, ids: ReadonlySet<string>, gone: number, block: BlockOf) {
  const at = new Map(entries.map((entry) => [entry.line, entry]));
  return text
    .split("\n")
    .map((line, index) => {
      const entry = at.get(index + 1);
      if (!entry) return line;
      if ("note" in entry) {
        if (!ids.has(entry.note)) return line;
        const told = { id: entry.note, doc: `note-${day}`, at: Date.parse(`${day}T00:00:00Z`) };
        return formatLine({ op: "forgotten", ...told, gone, block: block(entry.text) });
      }
      const { meta } = entry;
      if (meta.op !== "claim" || !ids.has(meta.id)) return line;
      const { id, doc, at: said } = meta;
      return formatLine({ op: "forgotten", id, doc, at: said, gone, block: block(entry.text) });
    })
    .join("\n");
}

type BlockOf = (text: string) => string;
