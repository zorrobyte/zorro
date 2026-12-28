/** Tells the chat that asked how a request ended, once the owner approved it. Never what the app answered. */
import type { Conversation, Tx } from "@earendil-works/pi-durable";
import type { Zorro } from "../../src/plugin.ts";
import { deliveryChat, hasChat, ownerChat } from "../chat/owner.ts";
import type { AppRequest, Status } from "./requests.ts";
import type { Trace } from "./trace.ts";

/** Who asked, and where. */
export type RequestOrigin = {
  conversation: number;
  /** The owner's own message in one of their chats led to it. */
  attended: boolean;
  /** The host called the tool itself, so there is nobody to tell. */
  direct?: true;
};

export const originFrom = ({ conversation, principal, direct }: Trace): RequestOrigin | undefined =>
  conversation === undefined
    ? undefined
    : { conversation, attended: principal === "owner", ...(direct ? { direct } : {}) };

/** An unknown origin, as on requests from before it was kept, is never the same as another. */
export const sameAsker = (one: Readonly<RequestOrigin> | undefined, other: RequestOrigin | undefined) =>
  one !== undefined &&
  other !== undefined &&
  one.conversation === other.conversation &&
  one.attended === other.attended &&
  one.direct === other.direct;

/** Brings the report, in the commit that stores the outcome, so that neither happens twice. */
export type Tell = (tx: Tx, status: Status) => Promise<void>;

/** Finds out whom to tell. A commit cannot look up conversations, so this comes before it. */
export function createFollowUps(options: {
  zorro: Zorro;
  signal: AbortSignal;
  safe: (error: unknown) => string;
}) {
  const { zorro, signal, safe } = options;

  /** Carries on what the request was traced to, as that outlives the request itself. */
  const report = ({ id, tasks = [], untraced = false }: AppRequest, status: Status) => {
    const text = `The owner approved a request to a connected app, and it was handled. Request ${id} status: ${status}. (Not written by ${zorro.config.owner}.) Use connection_status for details. Do not make the same request again. Continue the task if a step is left, otherwise tell them the outcome in a sentence.`;
    const data = { text, source: "connections", at: Date.now(), request: id, tasks: [...tasks], untraced };
    return {
      ...zorro.message(text, "connections"),
      entry: { kind: "zorro.message", data },
      whenBusy: "followUp" as const,
      requestId: `connection:${id}`,
      // The request has run, so stopping other work must not lose the news of it.
      onAbort: "keep" as const,
    };
  };

  return async (request: AppRequest): Promise<Tell | undefined> => {
    const { origin, key, grantId } = request;
    // The model never learns of what the owner asked for on a page, and a permission is not a decision to report.
    if (!origin || origin.direct || key !== undefined || grantId !== undefined) return undefined;
    let chat: Conversation | undefined;
    try {
      chat = await ownerChat(zorro, origin.conversation);
    } catch (error) {
      // This does not mean that the chat is gone, so no other chat may hear of it instead.
      zorro.log("connections", `could not find the chat that asked: ${safe(error)}`);
      return undefined;
    }
    return async (tx, status) => {
      if (signal.aborted) return;
      try {
        // As for local actions: main takes over for a deleted chat only when the owner asked there. Other work gets no
        // message without its chat, which may have been deleted since it was found.
        const reachable =
          origin.attended || (chat !== undefined && (await hasChat(tx, zorro.main.id, chat.id)));
        if (!reachable) return;
        const target = await deliveryChat(zorro, tx, chat);
        await target.admit(tx, report(request, status));
      } catch (error) {
        // The outcome matters more than telling the conversation about it.
        zorro.log("connections", `could not continue the conversation: ${safe(error)}`);
      }
    };
  };
}
