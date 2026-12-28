/** Comparing statements by their words, and making stored text safe to show to the model. Pure. */
import type { Memory } from "./claims.ts";

const SELF = new Set(["i", "me", "my", "mine", "myself", "user", "owner"]);
const ARTICLES = new Set(["the", "a", "an"]);
const VARIANTS = new Map([
  ["am", "be"],
  ["is", "be"],
  ["are", "be"],
  ["has", "have"],
  ["does", "do"],
  ["doesn't", "don't"],
]);
/** Share of words two statements have in common before the owner is asked whether they are the same. */
const SIMILAR = 0.7;
/** Share of a fact's words on a line of a standing page before that line counts as saying the fact. */
const COVERED = 0.8;

const tokens = (text: string) =>
  text
    .normalize("NFKC")
    .replace(/[\u2018\u2019]/g, "'")
    .toLowerCase()
    .replace(/\(noted [\d-]+\)/g, " ")
    .replace(/\bi'm\b/g, "i am")
    // "C++" and "C#" are not the same thing.
    .match(/[\p{L}\p{M}\p{N}+#]+(?:'\p{L}+)?/gu)
    ?.map((word) => word.replace(/'s$/, "")) ?? [];

/**
 * A statement's words in order, alike whether the owner says it ("I live in Lyon") or it is worded about them
 * ("Owner lives in Lyon"). Empty when there are no words.
 */
export function statementKey(text: string, owner: string): string {
  const names = new Set(tokens(owner));
  return tokens(text)
    .filter((word) => !ARTICLES.has(word))
    .map((word) => {
      if (SELF.has(word) || names.has(word)) return "me";
      return VARIANTS.get(word) ?? (/[^s]s$/.test(word) && word.length > 3 ? word.slice(0, -1) : word);
    })
    .filter((word, i, all) => word !== "me" || all[i - 1] !== "me")
    .join(" ");
}

/** Whether two keys share most of their words. */
export function similar(a: string, b: string): boolean {
  const [left, right] = [new Set(a.split(" ")), new Set(b.split(" "))];
  const common = left.intersection(right).size;
  return common / (left.size + right.size - common) >= SIMILAR;
}

/** Whether a line names exactly this id or URI, not a longer one that starts the same. */
function names(line: string, reference: string): boolean {
  for (let at = line.indexOf(reference); at !== -1; at = line.indexOf(reference, at + 1))
    if (!/[\w-]/.test(line[at + reference.length] ?? "")) return true;
  return false;
}

/**
 * A standing page without the lines that cite or restate a fact that is `gone`. A line that a `live` fact covers at
 * least as well stays, so a correction does not take its own replacement away.
 */
export function withoutGone(
  text: string,
  gone: readonly Memory[],
  live: readonly Memory[],
  owner: string,
): string {
  if (!gone.length || !text.trim()) return text;
  const words = (value: string) => new Set(statementKey(value, owner).split(" ").filter(Boolean));
  const prepare = (facts: readonly Memory[]) => facts.map((fact) => words(fact.text));
  const [lost, kept] = [prepare(gone), prepare(live)];
  const best = (line: Set<string>, facts: Set<string>[]) =>
    facts.reduce((most, fact) => Math.max(most, fact.size ? fact.intersection(line).size / fact.size : 0), 0);
  return text
    .split("\n")
    .filter((line) => {
      if (gone.some(({ id, uri }) => names(line, uri) || names(line, id))) return false;
      const said = words(line);
      const covered = said.size ? best(said, lost) : 0;
      return covered < COVERED || best(said, kept) >= covered;
    })
    .join("\n");
}

/** Stored text as data: comments go, and nothing in it can pass for the tag that ends its block. */
export const asData = (text: string) =>
  text.replace(/<!--[\s\S]*?-->/g, "").replace(/<(?=\/?[a-z][\w-]*[\s/>])/gi, "‹");
