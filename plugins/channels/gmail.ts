/** Reads unread important mail. Only the sender, subject and a short preview are kept, without codes or links. */
import { day } from "../proactive/policy.ts";
import type { Item, Reading } from "./compare.ts";
import { holdsCode, isSignIn, LEFT_OUT, screened } from "./private.ts";
import { type Call, isObject, listing, parsed, words } from "./results.ts";

/** How much of a text is screened. Far more than is kept, so that shortening cannot hide the start of a code. */
const SCREENED = 2_000;

export async function readGmail(call: Call, now: number): Promise<Reading> {
  const result = await call("GMAIL_FETCH_EMAILS", {
    query: "in:inbox is:unread is:important newer_than:2d",
    max_results: 25,
    include_payload: false,
  });
  const mails = parsed(listing(result, "messages").list, (mail): { item?: Item } | undefined => {
    const id = words(mail.messageId ?? mail.id, 200);
    if (!id) return;
    const subject = words(mail.subject, SCREENED);
    const preview = words(
      isObject(mail.preview) ? mail.preview.body : (mail.snippet ?? mail.messageText),
      SCREENED,
    );
    const whole = `${subject} ${preview}`;
    // Nothing to follow up on, and all of it is private.
    if (isSignIn(whole)) return {};
    const sender = screened(words(mail.sender ?? mail.from, SCREENED)).slice(0, 120) || "Unknown sender";
    const label = `${sender}: ${screened(subject).slice(0, 160) || "(no subject)"}`;
    // The subject may name the code that the preview then shows.
    const note = holdsCode(whole) ? "" : screened(preview).slice(0, 160).toWellFormed();
    return {
      item: {
        id,
        label: (screened(label) === label ? label : `${sender}: ${LEFT_OUT}`).toWellFormed(),
        until: now + 7 * day,
        ...(note ? { note } : {}),
      },
    };
  });
  return { items: mails.flatMap(({ item }) => (item ? [item] : [])), complete: false };
}
