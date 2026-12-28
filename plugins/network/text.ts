/** Checks on what the owner types and on what a package from someone else contains. */

/** A refusal in words for the owner. It never quotes a package. */
export class Refusal extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

/** Characters that change the reading direction can make a name or text look like another one. */
const DIRECTION = /[\u202a-\u202e\u2066-\u2069]/;

const clean = (value: unknown, what: string, max: number) => {
  if (typeof value !== "string") throw new Refusal(`Enter ${what}.`);
  const text = value.replace(/\r\n?/g, "\n").toWellFormed().normalize("NFC").trim();
  if (text.length > max) throw new Refusal(`Keep ${what} under ${max.toLocaleString("en-US")} characters.`);
  return text;
};

/** One line of text, which may be empty only if `optional`. */
export function line(value: unknown, what: string, max: number, optional = false): string {
  const text = clean(optional ? (value ?? "") : value, what, max);
  if (!text && !optional) throw new Refusal(`Enter ${what}.`);
  if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(text) || DIRECTION.test(text))
    throw new Refusal(`Keep ${what} on one line, without control characters.`);
  return text;
}

/** Text of several lines. */
export function block(value: unknown, what: string, max: number): string {
  const text = clean(value, what, max);
  if (!text) throw new Refusal(`Enter ${what}.`);
  if (/[^\P{Cc}\n\t]/u.test(text) || DIRECTION.test(text))
    throw new Refusal(`Remove the control characters from ${what}.`);
  return text;
}

/** One of a fixed list. */
export function choice<T extends string | number>(value: unknown, choices: readonly T[], what: string): T {
  const found = choices.find((each) => each === value);
  if (found === undefined) throw new Refusal(`Choose ${what}.`);
  return found;
}
