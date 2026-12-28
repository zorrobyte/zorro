/** Turns what Composio returns for Gmail into short plain-text messages. Mail is untrusted: nothing here keeps markup. */
import { decodeXml } from "../../src/documents.ts";

export interface MailMessage {
  id: string;
  from: string;
  to: string;
  subject: string;
  /** ISO 8601, or empty when Gmail gave no usable date. */
  date: string;
  snippet: string;
  body: string;
}

type Json = Record<string, unknown>;

export const MAX_MESSAGES = 25;
export const MAX_BODY = 10_000;
const MAX_LINE = 500;
const MAX_SNIPPET = 200;
/** Markup beyond this is not read at all, so a huge newsletter costs little. */
const MAX_SOURCE = 200_000;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Never ends in half of a surrogate pair. */
const cut = (text: string, max: number) =>
  text.length > max ? text.slice(0, max).replace(/[\uD800-\uDBFF]$/, "") : text;

const HTML = /<(?:!doctype|html|head|body|div|p|br|table|td|span|a|ul|ol|h[1-6]|style)[\s/>]/i;
/** An unclosed comment, style or tag runs to the end, which also keeps this linear on hostile input. */
const MARKUP =
  /<!--[\s\S]*?(?:-->|$)|<(script|style|title)\b[\s\S]*?(?:<\/\1[^>]*(?:>|$)|$)|<([/!?]?[a-z][^\s/>]*)[^>]*(?:>|$)/gi;
const BREAKS = /^\/?(?:p|div|br|tr|li|ul|ol|table|blockquote|pre|hr|section|article|header|footer|h[1-6])$/i;
/** Common in mail, but not part of XML. */
const NAMED: Record<string, string> = {
  nbsp: " ",
  zwnj: "",
  shy: "",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  bull: "•",
  middot: "·",
  copy: "©",
  reg: "®",
  trade: "™",
  euro: "€",
  pound: "£",
};

const decode = (text: string) =>
  decodeXml(
    text.replace(/&([a-z]{1,8});/g, (whole, name: string) =>
      Object.hasOwn(NAMED, name) ? NAMED[name]! : whole,
    ),
  );

/** Readable text with its line breaks. HTML loses its markup, scripts and styles. */
export function plainText(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  const source = value.slice(0, MAX_SOURCE);
  const text = HTML.test(source)
    ? decode(
        source
          .replace(/\s+/g, " ")
          .replace(MARKUP, (_tag, _hidden, name?: string) => (name && BREAKS.test(name) ? "\n" : "")),
      )
    : source;
  const lines = text
    .replace(/\r\n?/g, "\n")
    .replace(/[^\P{Cc}\n\t]/gu, "")
    .split("\n")
    .map((line) => line.trimEnd());
  return cut(
    lines
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim(),
    max,
  ).trimEnd();
}

const line = (value: unknown, max = MAX_LINE) =>
  typeof value === "string"
    ? cut(
        value
          .slice(0, MAX_SOURCE)
          .replace(/[\s\p{Cc}]+/gu, " ")
          .trim(),
        max,
      )
    : "";

/** Gmail's own date is a number of milliseconds, sometimes as text. */
function isoDate(value: unknown): string {
  const text = String(value ?? "");
  const date = new Date(/^\d{10,}$/.test(text) ? Number(text) : text);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

function parseMessage(mail: Json): MailMessage | undefined {
  const id = line(mail.messageId ?? mail.id, 200);
  if (!id) return;
  const preview = isObject(mail.preview) ? mail.preview.body : mail.snippet;
  const body = plainText(mail.messageText, MAX_BODY);
  return {
    id,
    from: line(mail.sender ?? mail.from),
    to: line(mail.to),
    subject: line(mail.subject),
    date: isoDate(mail.messageTimestamp ?? mail.internalDate ?? mail.date),
    snippet: line(plainText(preview, MAX_BODY) || body, MAX_SNIPPET),
    body,
  };
}

/** What `pick` finds in a tool result, which Composio may wrap in `data` or `response_data`. */
function unwrap<T>(result: unknown, pick: (level: Json) => T | undefined): T {
  for (let level = result; isObject(level); level = level.data ?? level.response_data) {
    // Its own text is left out: it may quote a credential or mail.
    if (level.successful === false) throw new Error("Gmail reported an error.");
    const found = pick(level);
    if (found !== undefined) return found;
  }
  throw new Error("Gmail returned an unexpected result.");
}

/** Which message a tool result is about, and the thread Gmail keeps it in. An unreadable one throws. */
export const parseSource = (result: unknown): { id: string; threadId: string } =>
  unwrap(result, (level) => {
    const id = level.messageId ?? level.id;
    const threadId = level.threadId ?? level.thread_id;
    return typeof id === "string" && typeof threadId === "string" && id && threadId
      ? { id, threadId }
      : undefined;
  });

/** The messages in a tool result. An unreadable one throws. */
export function parseInbox(result: unknown): MailMessage[] {
  const list = unwrap(result, ({ messages }) =>
    Array.isArray(messages) ? (messages as unknown[]) : undefined,
  );
  const messages = list
    .slice(0, MAX_MESSAGES)
    .filter(isObject)
    .map(parseMessage)
    .filter((message) => message !== undefined);
  // Never shown as an empty inbox.
  if (list.length && !messages.length) throw new Error("Gmail returned messages in an unexpected form.");
  return messages;
}
