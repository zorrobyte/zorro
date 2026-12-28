/**
 * The owner's Gmail inbox, through the account they connected in Composio: reading it, and asking for a reply or a
 * forward to be sent.
 *
 * Off until config.yaml says `plugins: { mail: { enabled: true } }`. Each request reads Gmail anew. This plugin
 * stores, caches and logs nothing, gives the model nothing and has no tools. The only calls it can make are fixed
 * here. It never sends: a draft the owner confirmed becomes a request at /connections, where they approve that exact
 * call. Until they do, an edited draft can take its place, as a new request to approve. See requests.ts for what that
 * relies on. Signing in to Zorro is the gateway's job, and signing in to Gmail belongs to the connections plugin.
 */
import { readJson, sendJson } from "../../src/http.ts";
import type { Plugin } from "../../src/plugin.ts";
import { actionOf, isKey, readDraft, TARGET } from "./compose.ts";
import { MAX_MESSAGES, parseInbox, parseSource } from "./message.ts";
import type { Recorded, Refusal, RequestStatus } from "./requests.ts";

const OFF = "Mail is off. Set plugins.mail.enabled to true in config.yaml and restart Zorro.";
const FAILED = "Gmail could not be read. Try again, or check the connection at /connections.";
const NO_SENDING = "Zorro cannot ask for mail to be sent. Turn on the connections plugin.";
const NO_EDITING = "Zorro cannot edit a request here. Decline it at /connections and write a new one.";
const STALE =
  "Gmail is now connected with another account, or not at all. Refresh the inbox and start again.";
const UNKNOWN = "It is not known whether the request was made. Nothing is sent without your approval.";
const MAX_REQUEST = 64 * 1024;

const REFUSALS: Record<Refusal["refused"], string> = {
  stale: STALE,
  conflict: "This draft was already submitted with other contents. Look for it at /connections.",
  schema: "Composio changed how Gmail is used, so this cannot be submitted. Zorro needs an update.",
  denied: "Your permissions at /connections do not allow this.",
  settled: "This request no longer waits for approval, so it cannot be edited. Look for it at /connections.",
  other: "The request to edit was not found, or it is about something else. Nothing was changed.",
};

/** What the owner is told. Approved is not sent, and only Gmail's own confirmation counts as sent. */
const SHOWN: Record<RequestStatus, string> = {
  pending: "pending",
  approved: "accepted",
  running: "accepted",
  succeeded: "sent",
  failed: "failed",
  uncertain: "uncertain",
  denied: "denied",
  expired: "expired",
  revoked: "withdrawn",
};
const submissionOf = ({ id, status }: Recorded) => ({
  // A status this version does not know must not look like a safe one.
  status: Object.hasOwn(SHOWN, status) ? SHOWN[status] : "uncertain",
  href: `/connections#request-${encodeURIComponent(id)}`,
});

const plugin: Plugin = (zorro, options) => {
  const { enabled = false } = options;
  if (typeof enabled !== "boolean") throw new Error("mail.enabled must be true or false.");

  /** `disabled` tells a missing setup, which the owner can change, from a read that failed. */
  const refuse = (error: string, disabled: boolean) =>
    sendJson({ messages: [], error, disabled }, disabled ? 503 : 502);
  const deny = (error: string, status: number) => sendJson({ error }, status);

  /** A draft as the page sent it and the call it stands for, checked against Gmail as it is now. Or why not. */
  const prepare = async (input: Record<string, unknown> | undefined) => {
    if (!enabled) return deny(OFF, 503);
    const { composio, ownerRequests } = zorro.services;
    if (!composio || !ownerRequests) return deny(NO_SENDING, 503);
    const draft = readDraft(input);
    if (typeof draft === "string") return deny(draft, 400);
    try {
      if ((await ownerRequests.account("gmail")) !== draft.account) return deny(STALE, 409);
      const source = parseSource(
        await composio.execute("GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", {
          message_id: draft.messageId,
          format: "metadata",
        }),
      );
      if (source.id !== draft.messageId)
        return deny("Gmail no longer has the original message. Refresh the inbox.", 409);
      return { draft, ownerRequests, action: actionOf(draft, source.threadId) };
    } catch {
      return deny(FAILED, 502);
    }
  };

  /** What became of asking for approval. */
  const answerOf = async (asked: Promise<Recorded | Refusal>) => {
    try {
      const answer = await asked;
      return "refused" in answer ? deny(REFUSALS[answer.refused], 409) : sendJson(submissionOf(answer));
    } catch {
      return deny(UNKNOWN, 502);
    }
  };

  return {
    routes: {
      "GET /mail/inbox": async () => {
        if (!enabled) return refuse(OFF, true);
        const { composio, ownerRequests } = zorro.services;
        if (!composio) return refuse("Turn on the connections plugin to read Gmail.", true);
        try {
          if (!(await composio.connected("gmail")))
            return refuse("Gmail is not connected. Connect it at /connections.", true);
          const account = await ownerRequests?.account("gmail");
          const result = await composio.execute("GMAIL_FETCH_EMAILS", {
            query: "in:inbox",
            max_results: MAX_MESSAGES,
            include_payload: true,
          });
          const messages = parseInbox(result);
          // The mail must be that of the account it is shown with, since a draft is tied to both.
          if (account !== (await ownerRequests?.account("gmail"))) return refuse(FAILED, false);
          return sendJson({ messages, ...(account ? { account } : {}) });
        } catch {
          // What was thrown may quote a credential, an address or mail, so none of it is passed on.
          return refuse(FAILED, false);
        }
      },

      /** Checks a draft and returns it as it would be submitted. Records nothing. */
      "POST /mail/review": async (request) => {
        const ready = await prepare(await readJson(request, MAX_REQUEST));
        return ready instanceof Response ? ready : sendJson({ draft: ready.draft });
      },

      /** Asks for the owner's approval of one confirmed draft. The same draft again returns the same request. */
      "POST /mail/submit": async (request) => {
        const ready = await prepare(await readJson(request, MAX_REQUEST));
        if (ready instanceof Response) return ready;
        const { draft, ownerRequests, action } = ready;
        const { key, account } = draft;
        return answerOf(ownerRequests.submit({ key, toolkit: "gmail", account, ...action }));
      },

      /**
       * Puts an edited draft in place of the request made with the key `replaces`, while that still waits for approval.
       * The edited draft has a new key, and needs an approval of its own. The same edit again returns the same request.
       */
      "POST /mail/revise": async (request) => {
        const { replaces, ...input } = (await readJson(request, MAX_REQUEST)) ?? {};
        const ready = await prepare(input);
        if (ready instanceof Response) return ready;
        const { draft, ownerRequests, action } = ready;
        const { key, kind, account } = draft;
        if (!isKey(replaces) || replaces === key)
          return deny("Expected the key of the request to edit, and a new key for the edited draft.", 400);
        if (!ownerRequests.revise) return deny(NO_EDITING, 503);
        return answerOf(
          ownerRequests.revise({
            key,
            replaces,
            keep: [TARGET[kind]],
            toolkit: "gmail",
            account,
            ...action,
          }),
        );
      },

      "GET /mail/submission": async (request) => {
        const key = new URL(request.url).searchParams.get("key");
        if (!isKey(key)) return deny("Expected the key of a draft.", 400);
        if (!enabled) return deny(OFF, 503);
        const { ownerRequests } = zorro.services;
        if (!ownerRequests) return deny(NO_SENDING, 503);
        try {
          const found = await ownerRequests.find(key);
          return sendJson(found ? submissionOf(found) : { status: "none" });
        } catch {
          return deny("The request could not be looked up. Try again.", 502);
        }
      },
    },
  };
};
export default plugin;
