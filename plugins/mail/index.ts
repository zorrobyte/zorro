/**
 * A read-only look at the owner's Gmail inbox, through the account they connected in Composio.
 *
 * Off until config.yaml says `plugins: { mail: { enabled: true } }`. Each request reads Gmail once. Nothing is
 * stored, cached, logged or given to the model, and the one tool it can call is fixed here. Signing in to Zorro is
 * the gateway's job, and signing in to Gmail belongs to the connections plugin.
 */
import type { Plugin } from "../../src/plugin.ts";
import { sendJson } from "../actions/json.ts";
import { MAX_MESSAGES, parseInbox } from "./message.ts";

const OFF = "Mail is off. Set plugins.mail.enabled to true in config.yaml and restart Zorro.";
const FAILED = "Gmail could not be read. Try again, or check the connection at /connections.";

const plugin: Plugin = (zorro, options) => {
  const { enabled = false } = options;
  if (typeof enabled !== "boolean") throw new Error("mail.enabled must be true or false.");

  /** `disabled` tells a missing setup, which the owner can change, from a read that failed. */
  const refuse = (error: string, disabled: boolean) =>
    sendJson({ messages: [], error, disabled }, disabled ? 503 : 502);

  return {
    routes: {
      "GET /mail/inbox": async () => {
        if (!enabled) return refuse(OFF, true);
        const { composio } = zorro.services;
        if (!composio) return refuse("Turn on the connections plugin to read Gmail.", true);
        try {
          if (!(await composio.connected("gmail")))
            return refuse("Gmail is not connected. Connect it at /connections.", true);
          const result = await composio.execute("GMAIL_FETCH_EMAILS", {
            query: "in:inbox",
            max_results: MAX_MESSAGES,
            include_payload: true,
          });
          return sendJson({ messages: parseInbox(result) });
        } catch {
          // What was thrown may quote a credential, an address or mail, so none of it is passed on.
          return refuse(FAILED, false);
        }
      },
    },
  };
};
export default plugin;
