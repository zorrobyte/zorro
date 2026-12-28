/** Checks a draft from the owner's page, and turns it into the one Gmail call it stands for. */

export interface Draft {
  key: string;
  kind: "reply" | "forward";
  /** The message it answers or passes on, and the account that message was read from. */
  messageId: string;
  account: string;
  to: string[];
  cc: string[];
  bcc: string[];
  body: string;
}

export const MAX_RECIPIENTS = 20;
export const MAX_TEXT = 10_000;

const KEY = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const MESSAGE_ID = /^[\w-]{1,200}$/;
/** A plain ASCII address. Names, comments, quotes and look-alike letters have no place in it. */
const ADDRESS =
  /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

export const isKey = (value: unknown): value is string => typeof value === "string" && KEY.test(value);
const isAddress = (text: string) => text.length <= 254 && text.indexOf("@") <= 64 && ADDRESS.test(text);
const isTexts = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string");

/** The draft, or what is wrong with it. Nothing is corrected: what was typed is what the owner confirms. */
export function readDraft(input: Record<string, unknown> | undefined): Draft | string {
  const { key, kind, messageId, account, to, cc, bcc, body, ...unknown } = input ?? {};
  if (
    Object.keys(unknown).length ||
    !isKey(key) ||
    (kind !== "reply" && kind !== "forward") ||
    typeof messageId !== "string" ||
    !MESSAGE_ID.test(messageId) ||
    typeof account !== "string" ||
    !account ||
    account.length > 200 ||
    !isTexts(to) ||
    !isTexts(cc) ||
    !isTexts(bcc) ||
    typeof body !== "string"
  )
    return "This draft could not be read. Reload the page and try again.";

  const everyone = [...to, ...cc, ...bcc];
  if (!to.length) return "Enter at least one address under To.";
  if (everyone.length > MAX_RECIPIENTS) return `Use at most ${MAX_RECIPIENTS} addresses.`;
  const wrong = everyone.find((address) => !isAddress(address));
  if (wrong !== undefined)
    return `“${wrong.slice(0, 100)}” is not a plain email address. Enter addresses like name@example.com.`;
  const seen = new Set<string>();
  for (const address of everyone) {
    const same = address.toLowerCase();
    if (seen.has(same)) return `${address} is entered twice.`;
    seen.add(same);
  }
  // Gmail's forward takes one recipient. Sending several forwards would need an approval for each.
  if (kind === "forward" && everyone.length > 1) return "A forward goes to one address, under To.";
  if (kind === "reply" && !body.trim()) return "Write a message first.";
  if (body.length > MAX_TEXT) return `Use at most ${MAX_TEXT} characters.`;
  if (/[^\P{Cc}\n\t]/u.test(body)) return "The message contains characters that cannot be sent.";
  return { key, kind, messageId, account, to, cc, bcc, body };
}

/** The argument of each call that says what it answers or passes on. An edit must leave it as it was. */
export const TARGET: Record<Draft["kind"], string> = { reply: "thread_id", forward: "message_id" };

/**
 * The exact Gmail call. `threadId` comes from Gmail and never from the page. No text of the original message is in it:
 * Gmail adds that to a forward itself. So neither the request nor its record holds mail others wrote.
 */
export function actionOf(draft: Draft, threadId: string): { slug: string; args: Record<string, unknown> } {
  const { kind, messageId, to, cc, bcc, body } = draft;
  const [first, ...others] = to;
  if (kind === "forward")
    return {
      slug: "GMAIL_FORWARD_MESSAGE",
      args: {
        message_id: messageId,
        recipient_email: first,
        ...(body.trim() ? { additional_text: body } : {}),
      },
    };
  return {
    slug: "GMAIL_REPLY_TO_THREAD",
    args: {
      thread_id: threadId,
      recipient_email: first,
      ...(others.length ? { extra_recipients: others } : {}),
      ...(cc.length ? { cc } : {}),
      ...(bcc.length ? { bcc } : {}),
      message_body: body,
      is_html: false,
    },
  };
}
