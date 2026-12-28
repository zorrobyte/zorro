/** Keeps codes, passwords and links that sign someone in out of stored state and out of what a model reads. */
import { hasSecret } from "../memory/screen.ts";

export const LEFT_OUT = "(left out: private)";

/** Any address with a path can carry a token, so only its host is kept. */
const LINK = /\b(?:[a-z][a-z0-9+.-]{1,20}:\/\/|www\.)\S+|\b(?:[a-z0-9-]{1,63}\.){1,8}[a-z]{2,24}\/\S+/gi;

const CODES = [
  // "code: AB12-CD", "code is 482 913". An error or postal code is not one.
  /(?<!\b(?:zip|postal|post|area|country|error|status|exit)\s)\bcodes?\b\s*(?:[:=#-]|is\b|was\b)?\s*(?:\d{3}[ -]\d{3}\b|(?=[a-z-]{0,11}\d)[a-z0-9][a-z0-9-]{3,11}\b)/i,
  // "G-482913 is your Google code"
  /\b(?=[a-z-]{0,11}\d)[a-z0-9][a-z0-9-]{3,11}\s+(?:is|as)\s+your\b/i,
  // "Use 482913 to sign in"
  /\b\d{3}[ -]?\d{1,5}\b[^.\n]{0,30}\bto\s+(?:sign|log|verify|confirm|complete|finish|access|continue)\b/i,
];

const SIGN_IN = [
  /\b(?:verification|security|authentication|log[ -]?in|sign[ -]?[io]n|one[ -]?time|single[ -]?use|two[ -]?(?:factor|step)|2fa|mfa)[ -]?(?:code|passcode|password|pin|link|token)s?\b/i,
  /\b(?:reset|recover|change|forgot(?:ten)?|set|create)\b[^.\n]{0,30}\b(?:password|passcode|passphrase|pin)\b/i,
  /\b(?:password|passcode|account) (?:reset|recovery)\b|\bmagic link\b|\botp\b/i,
  /\b(?:verify|confirm|activate)\s+your\s+(?:new\s+)?(?:e-?mail|account|identity|device|sign|log)/i,
];

const hostOf = (link: string) => {
  const address = /^[a-z][a-z0-9+.-]*:\/\//i.test(link) ? link : `https://${link}`;
  return URL.canParse(address) ? new URL(address).hostname.slice(0, 80) : "";
};
const withoutLinks = (text: string) =>
  text.replace(LINK, (link) => {
    const host = hostOf(link);
    return host ? `(link to ${host})` : "(link)";
  });

/** Text that may be stored and shown to a model. Screen all of it before shortening it. Doing so twice is harmless. */
export function screened(text: string): string {
  const safe = withoutLinks(text);
  return holdsCode(safe) ? LEFT_OUT : safe;
}

export const holdsCode = (text: string) => hasSecret(text) || CODES.some((pattern) => pattern.test(text));

/** Mail that exists only to sign someone in, or to reset or confirm an account. */
export const isSignIn = (text: string) => SIGN_IN.some((pattern) => pattern.test(text));
