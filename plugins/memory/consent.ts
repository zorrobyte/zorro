/**
 * Whether the owner agreed to forget exactly the facts they were asked about. Offers belong to one chat, live in this
 * process only, and are used up by the first attempt to act on them. In doubt the owner is asked again.
 */
import { ownWords, plain } from "./screen.ts";

/** How long an offer stands. */
export const OFFER_LIMIT = 10 * 60_000;
const MAX_CHATS = 32;
const MAX_SEEN = 200;
const MAX_REPLY = 160;

export type Answer = "yes" | "no" | "unclear";

export type Offer = {
  ids: ReadonlySet<string>;
  /** The wording of those facts. */
  facts: readonly string[];
  /** The chat's newest entry when the offer was made. */
  after: number;
  at: number;
};

const NO =
  /\b(?:no|nope|nah|not|dont|\w+n't|never|cancel|stop|wait|hold (?:on|off)|keep|leave|except|undo|nevermind|changed my mind)\b/;
// "Forget it" by itself can mean "never mind", so it does not count as a yes.
const YES =
  /^(?:yes|yep|yeah|yup|sure|confirmed|i confirm|i agree|agreed|i'm sure|i am sure|absolutely|definitely|of course|go ahead|go for it|please do|do it|do that|(?:delete|remove|erase)(?= )|forget(?= (?:them|those|these|both|all|the)\b))(?= |$)/;
const TARGET =
  /^(?:the|that|this|those|these)(?<name>(?: (?!(?:ones?|facts?|memory|memories)(?: |$))\S+){0,4}) (?<noun>ones?|facts?|memory|memories)(?= |$)/;
const FILLER =
  /^(?:ok|okay|please|thanks|thank you|now|and|then|zorro|forget|it|that|this|them|those|these|both|all(?: of)?)(?= |$)/;

const wordsOf = (text: string) =>
  plain(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}'?]+/gu, " ")
    .trim();

/** Reads a reply to "Shall I forget these facts?". A yes has to be nothing but a yes, and for all of the facts. */
export function answerTo(facts: readonly string[], reply: string): Answer {
  let rest = wordsOf(ownWords(reply));
  if (NO.test(rest)) return "no";
  if (rest.length > MAX_REPLY || rest.includes("?")) return "unclear";
  /** "The golf one" has to be the only fact there is, and about golf. "That one" does not say which of several. */
  const meansAll = (name: string, noun: string) => {
    const named = name.split(" ").filter(Boolean);
    if (facts.length !== 1) return !named.length && /s$/.test(noun);
    const known = new Set(wordsOf(facts[0]!).split(" "));
    return named.every((word) => known.has(word));
  };
  let agreed = false;
  while (rest) {
    const yes = YES.exec(rest);
    const target = yes ? null : TARGET.exec(rest);
    const part = yes ?? target ?? FILLER.exec(rest);
    if (!part) return "unclear";
    if (target && !meansAll(target.groups!.name!, target.groups!.noun!)) return "unclear";
    if (yes) agreed = true;
    rest = rest.slice(part[0].length).trimStart();
  }
  return agreed ? "yes" : "unclear";
}

/** What the owner's replies since an offer mean for forgetting these ids. Later words can take back a yes. */
export function settle(
  offer: Offer,
  ids: readonly string[],
  replies: readonly string[],
  now = Date.now(),
): Answer {
  const answers = replies.map((reply) => answerTo(offer.facts, reply));
  if (answers.includes("no")) return "no";
  const exact = ids.length === offer.ids.size && ids.every((id) => offer.ids.has(id));
  const inTime = now - offer.at <= OFFER_LIMIT;
  return exact && inTime && answers.length && answers.every((answer) => answer === "yes") ? "yes" : "unclear";
}

/** Keeps the entries used last. */
function remember<K, V>(map: Map<K, V>, key: K, value: V, max: number) {
  map.delete(key);
  map.set(key, value);
  if (map.size > max) map.delete(map.keys().next().value!);
}

export function createConsent() {
  const seen = new Map<number, Map<string, string>>();
  const offers = new Map<number, Offer>();
  return {
    /** Facts a search showed in this chat. Only these can be offered. */
    saw(chat: number, facts: readonly { id: string; text: string }[]) {
      const known = seen.get(chat) ?? new Map<string, string>();
      for (const { id, text } of facts) remember(known, id, text, MAX_SEEN);
      remember(seen, chat, known, MAX_CHATS);
    },
    /** The wording of these facts, or undefined when one of them was never shown in this chat. */
    wording(chat: number, ids: readonly string[]): string[] | undefined {
      const texts = ids.flatMap((id) => seen.get(chat)?.get(id) ?? []);
      return texts.length === ids.length ? texts : undefined;
    },
    /** Takes the place of the chat's earlier offer. */
    offer(chat: number, ids: readonly string[], facts: readonly string[], after: number) {
      remember(offers, chat, { ids: new Set(ids), facts, after, at: Date.now() }, MAX_CHATS);
    },
    /** The chat's offer, which is gone afterwards, so that calls side by side cannot both use it. */
    take(chat: number): Offer | undefined {
      const offer = offers.get(chat);
      offers.delete(chat);
      return offer;
    },
  };
}
