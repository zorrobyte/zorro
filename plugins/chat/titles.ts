/**
 * Names for side chats, made on this computer from the words of the owner's first message. The same words always give
 * the same name. Nothing here asks a model, and attachments never get here.
 */
import { answersWithSecret, hasSecret, OMITTED, ownWords, plain } from "../memory/screen.ts";

const MAX_LENGTH = 48;
const MAX_WORDS = 7;
/** Characters of a message that are looked at. What someone wants is nearly always said by then. */
const MAX_INPUT = 4_000;

export const excerpt = (text: string, length: number) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > length ? `${line.slice(0, length - 1)}…` : line;
};

/** The start of the message, without a word that was cut in two. */
const head = (text: string) =>
  text.length > MAX_INPUT ? text.slice(0, MAX_INPUT).replace(/\S*$/, "") : text;

/** Stricter than the memory screen: naming a secret next to any digit is enough. */
const exposes = (text: string) => hasSecret(text) || answersWithSecret(text, text);
/** Whether the text names a secret without giving it, so that what follows is likely the secret itself. */
const announces = (text: string) =>
  answersWithSecret(text, "x") && !hasSecret(text.replace(/^.*?\b(?:here|this|that|it) (?:is|are)\s+/i, ""));
/** Stands where an address, path or number was taken out. A thought ends there. */
const GAP = " ¦ ";

const GREETING =
  /^(?:hi|hiya|hello|hey|yo|greetings|good (?:morning|afternoon|evening))(?:\s+(?:there|again|all|zorro))*(?=$|[\s,.!:])[\s,.!:]*/i;
const FILLER =
  /^(?:(?:ok|okay|so|um+|also|anyway|actually|basically|sorry|thanks(?: a lot| in advance)?|thank you|(?:a )?quick question)(?=$|[\s,.!:])|(?:well|right|now|alright)(?=,))[\s,.!:]*/i;
const REQUEST = new RegExp(
  `^(?:${[
    "please|kindly",
    "(?:can|could|would|will) you(?: please| kindly)?",
    "i(?:'d| would) (?:like|love)(?: for)?(?: you)? to",
    "i (?:need|want|wanted)(?: you)? to",
    "i need (?:some |your )?help (?:with|to)",
    "i was wondering (?:if|whether) you (?:can|could|would)",
    "i was hoping (?:that )?you (?:can|could|would)",
    "i(?:'m| am) (?:trying|looking|hoping|planning) to",
    "help me(?: to| with)?",
    "let's|let us",
  ].join("|")})(?=$|[\\s,])[\\s,]*`,
  "i",
);
const SMALL_TALK =
  /^(?:(?:i )?hope (?:you|this|all|everything)|how are you|let me know|feel free|no rush|take your time)\b/i;
const ACTION =
  /^(?:add|analy[sz]e|book|build|calculate|check|compare|create|design|draft|explain|find|fix|list|make|organi[sz]e|plan|prepare|research|review|schedule|show|sort|suggest|summari[sz]e|translate|update|write)\b/i;
/** Where the first thought of a sentence ends. */
const CLAUSE_END =
  /,\s|\s[-–—¦]\s|\s\(|\s(?:because|since|so that|although|though|while|whereas|which|who|but|when|please|thanks|thank you|and (?:then|also|please|i|we|it)|if you|as (?:i|we|it))\b/i;
const ARTICLES = "a an the my our your his her their its this that these those some any";
const LINKS = "of for to from in on at by with about into through and or but as is are was were be";
const SMALL_WORDS = new Set(`${ARTICLES} ${LINKS} i we you it me us`.split(" "));

const wordsOf = (text: string) => text.split(/\s+/).filter(Boolean);
const isSmall = (word: string) =>
  !/[\p{L}\p{N}]/u.test(word) || SMALL_WORDS.has(word.toLowerCase().replace(/[^\p{L}\p{N}]/gu, ""));
const saysEnough = (text: string) => wordsOf(text).filter((word) => !isSmall(word)).length >= 2;

/** Takes greetings, filler and the way of asking off the front. */
function clip(sentence: string): { rest: string; asked: boolean } {
  let rest = sentence;
  let asked = false;
  for (let before = ""; before !== rest; ) {
    before = rest;
    rest = rest.replace(GREETING, "").replace(FILLER, "");
    const request = rest.replace(REQUEST, "");
    asked ||= request !== rest;
    rest = request;
  }
  return { rest, asked };
}

/** The first thought of a clipped sentence, in a few words. */
function shorten(text: string): string {
  const [clause = ""] = text.split(CLAUSE_END, 1);
  const words = wordsOf(saysEnough(clause) ? clause : text.replaceAll(GAP, " ")).slice(0, MAX_WORDS);
  while (words.join(" ").length > MAX_LENGTH) words.pop();
  while (words.length && isSmall(words.at(-1)!)) words.pop();
  const title = words.join(" ").replace(/^["'“(]+|["'”).,:;!?-]+$/g, "");
  // Not "iPhone", which has a capital of its own.
  return title.replace(/^\p{Ll}(?=\p{Ll}*(?:\P{L}|$))/u, (letter) => letter.toUpperCase());
}

/** A few words that say what a long message asks for; undefined when none can be taken from it safely. */
export function shortTitle(text: string): string | undefined {
  const sentences = ownWords(plain(head(text)))
    .replaceAll(OMITTED, "\n")
    .replace(/\b[a-z][a-z\d+.-]{1,20}:\/\/\S+|\bwww\.\S+|\S+@\S+\.\S+/gi, GAP)
    // Paths, then telephone and other long numbers.
    .replace(/(?<!\S)(?:~|[a-z]:)?(?:[\\/][^\s\\/]+){2,}/gi, GAP)
    .replace(/\+?\d(?:[ ().-]{0,2}\d){6,}/g, GAP)
    .replace(/[*`#|]+/g, " ")
    .split(/(?<=[.!?;:])\s+|\n+/);

  let best: { title: string; score: number } | undefined;
  let announced = false;
  for (const line of sentences) {
    const sentence = line.trim().replace(/^(?:[-+•]|\d+[.)])\s+/, "");
    const bare = sentence.replace(/[\s.:!?;,=-]+$/, "");
    if (!bare) continue;
    const unsafe = announced || exposes(sentence);
    announced = announces(bare);
    if (unsafe) continue;
    const { rest, asked } = clip(sentence);
    if (SMALL_TALK.test(rest) || !saysEnough(rest)) continue;
    const title = shorten(rest);
    if (!saysEnough(title) || exposes(title)) continue;
    // What was asked for says more than the story around it. Of equals, the first counts.
    const score = asked ? 2 : ACTION.test(rest) || sentence.endsWith("?") ? 1 : 0;
    if (!best || score > best.score) best = { title, score };
  }
  return best?.title;
}

/**
 * What a chat is called as soon as its first message is sent, and whether a shorter name should follow the reply. A
 * message that fits is the name as it is, for good. One with a secret in it gives other words of it, or none.
 */
export function firstTitle(text: string): { title: string; provisional: boolean } {
  const line = excerpt(text, MAX_LENGTH);
  if (line === excerpt(text, Number.POSITIVE_INFINITY)) {
    // "The password is …" with one plain word after it is still shown: see README.md.
    const secret = hasSecret(line) && /[\d_:=]|[\w-]{16,}/.test(line);
    return { title: secret ? "" : line, provisional: false };
  }
  if (hasSecret(head(text)) || exposes(line)) return { title: shortTitle(text) ?? "", provisional: false };
  return { title: line, provisional: true };
}
