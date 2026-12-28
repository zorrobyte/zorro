/**
 * The owner's private Telegram chat: takes in their messages and sends the answers. The messages live in a side chat
 * that belongs to one Composio account and one owner, and only answers from that side chat are sent.
 */
import type { SubmissionRecord } from "@earendil-works/pi-durable";
import { toMessage } from "../../src/history.ts";
import type { Zorro } from "../../src/plugin.ts";
import { channelMatches } from "../chat/channel.ts";
import { day } from "../proactive/policy.ts";
import { check, isObject, type Json, listing, parsed } from "./results.ts";
import { dropReplies, type Job, type Reply } from "./state.ts";

const SEND_ATTEMPTS = 3;
/** After a quiet week Telegram may restart its numbering anywhere, so an older offset is dropped before that. */
const OFFSET_LIFETIME = 6 * day;
const SEND_FAILED = "I couldn't finish that reply. Please try again.";
/** Says nothing of the cause, as the text of a failed call may hold the bot's token. */
const UNCERTAIN = "A Telegram reply may not have arrived. It is not sent again.";
export const NEEDS_CHAT = "Turn on the chat plugin to use Telegram.";

/** What a side chat belongs to. The chat plugin keeps only a digest of it. */
const bindingOf = (account: string, owner: string) => JSON.stringify([account, owner]);

/** Messages within Telegram's limit of 4096 UTF-16 units, split at spaces where possible. */
const split = (text: string) =>
  (text.match(/[\s\S]{1,2000}(?=\s|$)|[\s\S]{1,2000}/gu) ?? []).map((part) => part.trim()).filter(Boolean);

/** The text of an update the owner wrote in their private chat with the bot since `since`. */
function ownerText({ message }: Json, owner: string, since: number): string | undefined {
  if (!isObject(message) || !isObject(message.from) || !isObject(message.chat)) return;
  const { chat, from, date } = message;
  if (chat.type !== "private" || String(chat.id) !== owner || String(from.id) !== owner) return;
  if (typeof date !== "number" || date < Math.floor(since / 1000)) return;
  const written = message.text ?? message.caption;
  if (typeof written !== "string" || !written.trim() || written.trim() === "/start") return;
  const forwarded = message.forward_origin !== undefined || message.forward_date !== undefined;
  return `${forwarded ? "(Forwarded: someone else may have written this.)\n" : ""}${written.trim()}`;
}

const dropAll = (job: Job) => job.commit(({ telegram }) => dropReplies(telegram));

/**
 * What became of a message handed to Telegram. Only Telegram's own answer counts: `ok: false` with a 4xx code is a
 * refusal, `ok: true` or a message id a success. Anything missing, malformed or contradictory is uncertain, as the
 * message may have arrived. Composio's `successful: true` only says that the call was made.
 */
function outcomeOf(result: unknown): "sent" | "refused" | "uncertain" {
  let sent = false;
  let refused = false;
  let failed = false;
  // Every level counts, not only the first one with an answer, so that a contradiction is noticed.
  const levels = [result];
  for (const level of levels) {
    if (!isObject(level)) continue;
    const { ok, error_code: code, message_id: id } = level;
    const rejects = typeof code === "number" && Number.isInteger(code) && code >= 400 && code < 500;
    if (ok === false && rejects) refused = true;
    else if (code !== undefined || (ok !== undefined && ok !== true)) return "uncertain";
    if (ok === true || id !== undefined) sent = true;
    if (level.successful === false) failed = true;
    levels.push(level.data, level.response_data, level.result);
  }
  if (refused) return sent ? "uncertain" : "refused";
  return sent && !failed ? "sent" : "uncertain";
}

/**
 * Gives up a reply that an earlier run was sending when it was cut off, as nobody knows whether it arrived. True when
 * there was one: the job's state is then out of date.
 */
export async function settle(job: Job): Promise<boolean> {
  const cutOff = ({ sending }: Reply) => sending !== undefined;
  if (!job.state.telegram.replies.some(cutOff)) return false;
  await job.commit(({ telegram }) => dropReplies(telegram, cutOff));
  return true;
}

/**
 * The account the channel belongs to, once Composio says it is still the one in use. Otherwise it throws, and what
 * waited to be sent is dropped, so it cannot turn up after a later sign-in.
 */
async function verified(job: Job, bound: string | undefined): Promise<string> {
  const account = await job.account();
  if (account !== undefined && account === bound) return account;
  if (account !== undefined && bound === undefined) {
    // On since before accounts were kept: it belongs to the account in use at the first check.
    await job.commit(({ telegram }) => {
      telegram.account = account;
      dropReplies(telegram);
    });
    return account;
  }
  await dropAll(job);
  throw new Error(
    account === undefined
      ? "Telegram is not connected in Composio."
      : "The Telegram account in Composio changed. Switch the channel off and on to use the new one.",
  );
}

/**
 * Sends finished answers, each part at most once unless Telegram refused it. The part is stored as being sent first, so
 * a crash cannot hide that it may have arrived. `settle` must have found nothing before.
 */
export async function deliver(zorro: Zorro, job: Job) {
  const { owner, account, replies } = job.state.telegram;
  let { answered } = job.state.telegram;
  if (!replies.length) return;
  if (!owner || !account) {
    await dropAll(job);
    return;
  }
  const binding = bindingOf(account, owner);

  const textOf = async ({ chat }: Reply, record: SubmissionRecord | undefined) => {
    if (record?.status === "unanswered") return record.reason === "aborted" ? "" : SEND_FAILED;
    // Messages that arrive during a run share its answer.
    const answer = record?.answer;
    if (answer === undefined || answer === answered) return "";
    // The task runs in the main chat, so its own reads do not reach entries of a side chat.
    const entry = await zorro.harness.commit((tx) => tx.entry(answer), zorro.ctx);
    return entry && entry.conversationId === chat ? (toMessage(entry)?.text ?? "") : "";
  };
  /**
   * Changes a reply that may still be sent, and drops it if its side chat is gone or belongs to another binding. Only
   * for a reply of which no part is on its way, or once it is known what became of that part.
   */
  const edit = async (reply: Reply, change: (item: Reply) => void) => {
    let sendable = false as boolean;
    const current = await job.commit(async ({ telegram }, tx) => {
      const matches = reply.chat !== undefined && (await channelMatches(tx, reply.chat, "telegram", binding));
      const item = telegram.replies.find((entry) => entry.id === reply.id);
      sendable = matches && item !== undefined;
      if (item) delete item.sending;
      if (item && matches) change(item);
      else dropReplies(telegram, ({ id }) => id === reply.id);
    });
    return current && sendable;
  };

  for (const reply of replies) {
    const submission = await zorro.harness.submission(reply.id, zorro.ctx);
    const record = await submission?.status(zorro.ctx);
    if (record?.status === "queued" || record?.status === "placed") continue;
    const gaveUp = reply.attempts >= SEND_ATTEMPTS;
    if (gaveUp) zorro.log("channels", "gave up on sending a Telegram reply");
    const parts = gaveUp ? [] : split(await textOf(reply, record));
    for (const [index, text] of parts.entries()) {
      if (index < reply.part) continue;
      await verified(job, account);
      const claimed = await edit(reply, (item) => {
        const answer = record?.answer;
        item.attempts++;
        item.sending = {
          part: index + 1,
          parts: parts.length,
          at: Date.now(),
          ...(answer === undefined ? {} : { answer }),
        };
      });
      if (!claimed) return;
      let result: unknown;
      try {
        result = await job.call("TELEGRAM_SEND_MESSAGE", { chat_id: owner, text }, account);
      } catch {
        // The message may have left before the call failed, so this is as uncertain as no result.
      }
      const outcome = outcomeOf(result);
      if (outcome === "uncertain") {
        // The rest of the answer is not sent either: it would arrive with a gap.
        await job.commit(({ telegram }) => dropReplies(telegram, ({ id }) => id === reply.id));
        throw new Error(UNCERTAIN);
      }
      const kept = await edit(reply, (item) => {
        if (outcome === "refused") return;
        item.part = index + 1;
        item.attempts = 0;
      });
      if (outcome === "refused") {
        // The reply stays, and is tried again after the wait that follows a failure.
        check(result);
        throw new Error("Telegram refused a reply.");
      }
      if (!kept) return;
    }
    answered = record?.answer ?? answered;
    await job.commit(({ telegram }) => {
      telegram.replies = telegram.replies.filter((item) => item.id !== reply.id);
      if (answered !== undefined) telegram.answered = answered;
    });
  }
}

export async function receive(zorro: Zorro, job: Job) {
  const { owner, offset, receivedAt = 0 } = job.state.telegram;
  const { channelChat } = zorro.services;
  if (!channelChat) throw new Error(NEEDS_CHAT);
  if (!owner) throw new Error("Enter your numeric Telegram user ID.");
  const account = await verified(job, job.state.telegram.account);
  const binding = bindingOf(account, owner);
  const from = job.now - receivedAt < OFFSET_LIFETIME ? offset : undefined;
  const result = await job.call(
    "TELEGRAM_GET_UPDATES",
    { ...(from === undefined ? {} : { offset: from }), limit: 100, timeout: 0 },
    account,
  );
  const updates = parsed(listing(result, "result").list, (update) =>
    Number.isSafeInteger(update.update_id) ? { id: update.update_id as number, update } : undefined,
  ).sort((a, b) => a.id - b.id);
  // What was fetched while the account changed may come from another bot.
  if (updates.length) await verified(job, account);

  let next = from;
  for (const { id, update } of updates) {
    if (next !== undefined && id < next) continue;
    next = id + 1;
    const text = ownerText(update, owner, job.state.channels.telegram.enabledAt);
    // Asked for with each message, as the owner may have deleted the side chat since the last one.
    const chat = text ? await channelChat("telegram", binding) : undefined;
    let accepted = false as boolean;
    // The message, its pending reply and the offset are stored together, so an update counts exactly once.
    const current = await job.commit(async ({ telegram }, tx) => {
      accepted = !chat || (await channelMatches(tx, chat.id, "telegram", binding));
      if (!accepted) return;
      if (text && chat) {
        const submission = await chat.admit(tx, {
          ...zorro.message(text, "owner"),
          whenBusy: "steer",
          requestId: `telegram:${id}`,
        });
        if (![...telegram.replies, ...(telegram.uncertain ?? [])].some((item) => item.id === submission))
          telegram.replies.push({ id: submission, chat: chat.id, part: 0, attempts: 0 });
      }
      telegram.offset = id + 1;
      telegram.receivedAt = job.now;
    });
    if (!current) return;
    // The offset stayed, so the next check takes this message in again, with a side chat that is there.
    if (!accepted) throw new Error("The Telegram side chat went away while a message was taken in.");
  }
}
