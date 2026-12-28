/** Checks that run in code on what the owner wrote, before any memory store or background model sees it. */

/** Look-alike characters and invisible ones must not hide a secret from the patterns below. */
export const plain = (text: string) =>
  text
    .normalize("NFKC")
    .replace(/\p{Cf}/gu, "")
    .replace(/[\u2018\u2019]/g, "'");

const CREDENTIAL = [
  "pass(?:word|code|phrase|wd)s?",
  "pin(?: (?:code|number))?",
  "(?:api|access|secret|private|encryption|licen[cs]e)[ _-]?keys?",
  "(?:access|auth|api|refresh|bearer|session)[ _-]?tokens?",
  "client[ _-]?secret",
  "(?:security|verification|login|one[ -.]?time|otp|2fa|mfa|backup|recovery|door|gate|alarm|safe|lock)[ _-]?codes?",
  "otp",
  "cvv2?",
  "cvc",
  "(?:seed|recovery) (?:phrase|words)",
  "account number",
  "routing number",
  "sort code",
  "(?:credit |debit )?card number",
  "social security number",
  "ssn",
].join("|");
const IDENTITY = "passport|driver'?s? licen[cs]e|national id|tax id|medicare|insurance (?:number|id)";

const SECRETS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/i,
  /\b(?:sk|rk|gh[opsur]|github_pat|glpat|xox[abeoprs])[-_][\w-]{10,}/i,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bAIza[\w-]{30,}|\bya29\.[\w-]{10,}|\b(?:npm|hf)_[A-Za-z0-9]{20,}/,
  /\beyJ[\w-]{8,}\.[\w-]{8,}/,
  /\b\d{3}-\d{2}-\d{4}\b/,
  // Card and bank numbers, with or without separators.
  /\b\d(?:[ -]?\d){12,18}\b/,
  /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){3,7}(?: ?[A-Z0-9]{1,3})?\b/,
  /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s/:@]{1,200}:[^\s/@]{1,200}@/i,
  /\b[A-Z0-9_]{0,60}(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD)\s*[:=]\s*\S/,
  // Long random strings are keys far more often than anything worth remembering.
  /\b(?=\w{0,99}\d)(?=\w{0,99}[a-z])(?=\w{0,99}[A-Z])\w{32,}/,
  /\b[0-9a-f]{32,}\b/i,
  // A message that is nothing but a short number is a code someone asked for.
  /^\s*\d{4,8}\s*$/,
  /(?<!\b(?:zip|postal|post|area|country|error|status|exit)\s)\bcode\b\s*(?:[:=]|is|was)?\s*\d{4,8}\b/i,
  // "password is x", "PIN for the door: x"
  new RegExp(
    String.raw`\b(?:${CREDENTIAL})\b(?:\s+(?:for|to|on|of|at)\s+[^.\n]{1,60}?)?\s*(?:[:=]|\bis\b|\bwas\b|\bare\b)\s*\S`,
    "i",
  ),
  // "password hunter22", "pin 4821"
  new RegExp(String.raw`\b(?:${CREDENTIAL})\s+(?=[^\s,.;]{0,99}\d)[^\s,.;]{4,}`, "i"),
  // "4821 is my pin"
  new RegExp(
    String.raw`\S\s+(?:is|was)\s+(?:my|our|the)\s+(?:\w+\s+){0,2}(?:${CREDENTIAL})\b(?!\s+(?:manager|app|reset|policy))`,
    "i",
  ),
  // An identity document next to its number; a date is not one.
  new RegExp(
    String.raw`\b(?:${IDENTITY})\b[^.\n]{0,40}?\b(?!\d{4}-\d{2}-\d{2}\b)(?=[\w-]{0,40}\d{3})[\w-]{6,}\b`,
    "i",
  ),
];

/** Passwords, keys, codes, and card, bank or identity numbers. Errs on the side of finding one. */
export function hasSecret(text: string): boolean {
  const value = plain(text);
  return SECRETS.some((pattern) => pattern.test(value));
}

const NAMES_SECRET = new RegExp(String.raw`\b(?:${CREDENTIAL}|${IDENTITY}|code)\b`, "i");

/** Whether a short reply is likely the secret that was just asked for: "What is the PIN?" "4821". */
export function answersWithSecret(question: string, reply: string): boolean {
  return NAMES_SECRET.test(plain(question)) && (/\d/.test(reply) || !/\s/.test(reply.trim()));
}

const START = String.raw`(?:^|[.!?;:,\n]\s*|\b(?:please|so|and|but|also|just)\s+)`;
const OPT_OUT = [
  new RegExp(
    String.raw`${START}(?:do not|don't|never)\s+(?:ever\s+)?(?:save|store|remember|retain|record|memori[sz]e)\b`,
    "i",
  ),
  /\b(?:must|should) (?:not|never) (?:save|store|remember|retain|record|memori[sz]e)\b/i,
  // "Don't forget that ..." asks for the opposite and does not match.
  new RegExp(
    String.raw`(?:${START}|\b(?:can you|could you|should|to)\s+)forget\s+(?:that|this|it|about|my|what|everything)\b`,
    "i",
  ),
  /\boff the record\b/i,
];

/** The owner asks for this message, or something in it, not to be kept. */
export function optsOut(text: string): boolean {
  const value = plain(text);
  return OPT_OUT.some((pattern) => pattern.test(value));
}

/** The owner asks not to keep the message before this one: "forget that", "don't save what I just said". */
export function retracts(text: string): boolean {
  const value = plain(text).trim();
  return (
    value.length < 160 &&
    optsOut(value) &&
    /\b(?:that|it)\b\s*(?:[.!,?]|please|$)|\bwhat i(?:'ve)? (?:just )?(?:said|told|wrote|sent)\b|\b(?:last|previous) message\b/i.test(
      value,
    )
  );
}

/** Must not reach a memory store, whoever would write it. */
export const sensitive = (text: string) => hasSecret(text) || optsOut(text);

export const OMITTED = "[quoted text left out]";

/**
 * What the owner said themselves. Mail, pages, code and long quotations they pasted are other people's words: they stay
 * in the chat, but never count as evidence of what the owner thinks or wants.
 */
export function ownWords(text: string): string {
  const own = text
    .replace(/```[\s\S]*?(?:```|$)/g, OMITTED)
    .replace(/<(blockquote|email|document|quote|pasted[\w-]*)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi, OMITTED)
    .replace(/(?:^[ \t]*>.*(?:\n|$))+/gm, `${OMITTED}\n`)
    .replace(
      /^[ \t]*(?:-{2,}\s*(?:forwarded|original) message\b.*|begin forwarded message:.*|on .{5,120} wrote:[ \t]*)$[\s\S]*/im,
      OMITTED,
    )
    .replace(/^from:.*\n(?:.*\n){0,4}?(?:subject|to|date|sent):[\s\S]*/im, OMITTED)
    .replace(
      /^([^\n]{0,160}\b(?:e-?mail|article|message|page|post|letter|transcript|document|review|text)\b[^\n]{0,80}:[ \t]*\n)[\s\S]+/im,
      `$1${OMITTED}`,
    )
    .replace(/[“"][^”"\n]{80,}[”"]/g, OMITTED);
  if (own === text) return text;
  return own.replaceAll(OMITTED, "").trim() ? own.trim() : "";
}
