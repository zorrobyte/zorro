/**
 * Takes private things out of a line of diagnostics. Such lines are fixed sentences of Zorro's own today, so this is a
 * second lock: a plugin that starts to quote an address or a path must not get it into a report. It rather takes out
 * too much than too little.
 */
import { hasSecret, plain } from "../memory/screen.ts";

export const LEFT_OUT = "[left out, it may hold a secret]";

// Longer lines are cut, before the patterns run and again after them.
const MAX_INPUT = 2_000;
const MAX_OUTPUT = 300;

/** In this order: what comes first may contain what comes later. */
const RULES: readonly (readonly [RegExp, string])[] = [
  [/\b(?:bearer|basic)\s+\S+/gi, "[secret]"],
  // To the end of the line, because a password can have spaces.
  [/[\w-]*(?:key|token|secret|passw(?:or)?d|cookie|authorization)["']?\s*[:=]\s*[^\n]+/gi, "[secret]"],
  [/\b[a-z][a-z\d+.-]{1,20}:\/\/[^\s"'<>]+/gi, "[address]"],
  [/[^\s@<>"']+@[^\s@<>"']+/g, "[email]"],
  // Also to the end of the line: folders can have spaces in their names.
  [/(?<![\w.-])(?:~|[a-z]:)?[\\/](?=\S)[^\n]*/gi, "[path]"],
  [/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, "[address]"],
  [/(?<![\w:])\[?(?:[\da-f]{0,4}:){2,7}[\da-f]{0,4}\]?(?::\d+)?/gi, "[address]"],
  // Every host name, but not the two files that Zorro's own advice names.
  [
    /\b(?:localhost|(?!(?:config\.yaml|secrets\.env)\b)[a-z\d-]+(?:\.[a-z\d-]+)*\.[a-z]{2,})(?::\d+)?\b/gi,
    "[address]",
  ],
  // Names of variables, which the owner chooses.
  [/\b[A-Z][A-Z\d]*_[A-Z\d_]+\b/g, "[name]"],
  [/\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b/gi, "[id]"],
  [/\b(?=[\w-]*\d)[\w-]{12,}\b/g, "[id]"],
  [/\+?\d(?:[\s().-]?\d){4,}/g, "[id]"],
];

const literal = (text: string) => text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");

/** `names` are words that identify the owner. Each of them is taken out as a whole and word by word. */
export function redactor(names: readonly string[]): (text: string) => string {
  const words = [...new Set(names.flatMap((name) => [name.trim(), ...name.trim().split(/\s+/)]))]
    .filter((word) => word.length > 1)
    .sort((a, b) => b.length - a.length)
    .map((word) => new RegExp(`(?<![\\p{L}\\p{N}])${literal(word)}(?![\\p{L}\\p{N}])`, "giu"));
  return (text) => {
    let line = plain(text).slice(0, MAX_INPUT);
    for (const word of words) line = line.replace(word, "[name]");
    for (const [pattern, label] of RULES) line = line.replace(pattern, label);
    return hasSecret(line) ? LEFT_OUT : line.slice(0, MAX_OUTPUT);
  };
}
