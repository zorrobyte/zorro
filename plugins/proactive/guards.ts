/** Checks in code on the text of a message, which do not depend on the model doing as it was told. */
import { type GoalView, mutedIds } from "../goals/model.ts";
import type { InitiativeEvent } from "./policy.ts";

/** A message with this many words in a row from a source passes the source on instead of telling about it. */
const COPIED_WORDS = 25;

const wordsOf = (text: string) =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? [];
/** With spaces around it, so that only whole words are found. */
const padded = (words: readonly string[]) => ` ${words.join(" ")} `;

/** Whether the message repeats a passage of what a mail, page or connector said. */
export function copiesSource(text: string, events: readonly InitiativeEvent[]): boolean {
  const words = wordsOf(text);
  const passages: string[] = [];
  for (let start = 0; start + COPIED_WORDS <= words.length; start++)
    passages.push(padded(words.slice(start, start + COPIED_WORDS)));
  if (!passages.length) return false;
  return events.some(({ title, detail }) => {
    const source = padded(wordsOf(`${title} ${detail}`));
    return passages.some((passage) => source.includes(passage));
  });
}

/**
 * Why a message must not go because of a goal it names: the owner muted the goal or the one it is a part of, or the goal
 * changed after `since`, when the review read it. A goal that is not named by its title goes unnoticed.
 */
export function goalProblem(
  text: string,
  goals: readonly GoalView[],
  since = Number.POSITIVE_INFINITY,
): "muted goal" | "goal changed" | undefined {
  const message = padded(wordsOf(text));
  const named = goals.filter(({ title }) => {
    const words = wordsOf(title);
    return words.length > 0 && message.includes(padded(words));
  });
  if (!named.length) return undefined;
  const muted = mutedIds(goals);
  if (named.some(({ id }) => muted.has(id))) return "muted goal";
  return named.some(({ updatedAt = 0 }) => updatedAt > since) ? "goal changed" : undefined;
}
