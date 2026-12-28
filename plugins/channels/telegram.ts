/** The owner's private Telegram chat: takes in their messages and sends the answers. */
import type { SubmissionRecord } from "@earendil-works/pi-durable";
import { toMessage } from "../../src/history.ts";
import type { Zorro } from "../../src/plugin.ts";
import { day } from "../proactive/policy.ts";
import { check, isObject, type Json, listing, parsed } from "./results.ts";
import type { Job, Reply } from "./state.ts";

const SEND_ATTEMPTS = 3;
/** After a quiet week Telegram may restart its numbering anywhere, so an older offset is dropped before that. */
const OFFSET_LIFETIME = 6 * day;
const SEND_FAILED = "I couldn't finish that reply. Please try again.";

/** Messages within Telegram's limit of 4096 UTF-16 units, split at spaces where possible. */
const split = (text: string) =>
  (text.match(/[\s\S]{1,2000}(?=\s|$)|[\s\S]{1,2000}/gu) ?? []).map((part) => part.trim()).filter(Boolean);

/** The text of an update the owner wrote in their private chat with the bot since `since`. */
function ownerText({ message }: Json, owner: string | undefined, since: number): string | undefined {
  if (!owner || !isObject(message) || !isObject(message.from) || !isObject(message.chat)) return;
  const { chat, from, date } = message;
  if (chat.type !== "private" || String(chat.id) !== owner || String(from.id) !== owner) return;
  if (typeof date !== "number" || date < Math.floor(since / 1000)) return;
  const written = message.text ?? message.caption;
  if (typeof written !== "string" || !written.trim() || written.trim() === "/start") return;
  const forwarded = message.forward_origin !== undefined || message.forward_date !== undefined;
  return `${forwarded ? "(Forwarded: someone else may have written this.)\n" : ""}${written.trim()}`;
}

/** Sends finished answers. An attempt is recorded first, so an answer is never sent without end. */
export async function deliver(zorro: Zorro, job: Job) {
  const owner = job.state.telegram.owner!;
  let { answered } = job.state.telegram;
  const textOf = async (record: SubmissionRecord | undefined) => {
    if (record?.status === "unanswered") return record.reason === "aborted" ? "" : SEND_FAILED;
    // Messages that arrive during a run share its answer.
    if (record?.answer === undefined || record.answer === answered) return "";
    const entry = await job.entry(record.answer);
    return (entry && toMessage(entry)?.text) ?? "";
  };
  for (const reply of job.state.telegram.replies) {
    const edit = (change: (item: Reply) => void) =>
      job.commit((state) => {
        const item = state.telegram.replies.find((entry) => entry.id === reply.id);
        if (item) change(item);
      });
    const submission = await zorro.harness.submission(reply.id, zorro.ctx);
    const record = await submission?.status(zorro.ctx);
    if (record?.status === "queued" || record?.status === "placed") continue;
    const gaveUp = reply.attempts >= SEND_ATTEMPTS;
    if (gaveUp) zorro.log("channels", "gave up on sending a Telegram reply");
    const parts = gaveUp ? [] : split(await textOf(record));
    for (const [index, text] of parts.entries()) {
      if (index < reply.part) continue;
      const claimed = await edit((item) => {
        item.attempts++;
      });
      if (!claimed) return;
      check(await job.call("TELEGRAM_SEND_MESSAGE", { chat_id: owner, text }));
      await edit((item) => {
        item.part = index + 1;
        item.attempts = 0;
      });
    }
    answered = record?.answer ?? answered;
    await job.commit(({ telegram }) => {
      telegram.replies = telegram.replies.filter((item) => item.id !== reply.id);
      if (answered !== undefined) telegram.answered = answered;
    });
  }
}

export async function receive(zorro: Zorro, job: Job) {
  const { offset, receivedAt = 0 } = job.state.telegram;
  const from = job.now - receivedAt < OFFSET_LIFETIME ? offset : undefined;
  const result = await job.call("TELEGRAM_GET_UPDATES", {
    ...(from === undefined ? {} : { offset: from }),
    limit: 100,
    timeout: 0,
  });
  const updates = parsed(listing(result, "result").list, (update) =>
    Number.isSafeInteger(update.update_id) ? { id: update.update_id as number, update } : undefined,
  ).sort((a, b) => a.id - b.id);
  let next = from;
  for (const { id, update } of updates) {
    if (next !== undefined && id < next) continue;
    next = id + 1;
    // The message, its pending reply and the offset are stored together, so an update counts exactly once.
    const current = await job.commit(async ({ channels, telegram }, tx) => {
      const text = ownerText(update, telegram.owner, channels.telegram.enabledAt);
      if (text) {
        const submission = await zorro.main.admit(tx, {
          ...zorro.message(text, "owner"),
          whenBusy: "steer",
          requestId: `telegram:${id}`,
        });
        if (!telegram.replies.some((item) => item.id === submission))
          telegram.replies.push({ id: submission, part: 0, attempts: 0 });
      }
      telegram.offset = id + 1;
      telegram.receivedAt = job.now;
    });
    if (!current) return;
  }
}
