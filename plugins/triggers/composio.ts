/** Checks a webhook with Composio's SDK. The only code here that knows the SDK or the shape of a delivery. */
import type { Composio } from "@composio/core";

export interface Delivery {
  id: string;
  timestamp: string;
  signature: string;
  /** Exactly as received: the signature covers these characters. */
  body: string;
}

/** Whom a genuine delivery is about. What happened there is left out on purpose. */
export interface Origin {
  userId: string;
  account: string;
  trigger: string;
}

/** Undefined for anything that is not a genuine, recent delivery. Throws only when it could not be checked. */
export type Verifier = (delivery: Delivery) => Promise<Origin | undefined>;

/** How far a delivery's signed time may be from ours, in seconds. */
const TOLERANCE = 300;
/** The only payload version accepted. The SDK would also take V1, which names no user, and V2. */
const VERSION = "V3";
/** The only event accepted. In others, such as an expired connection, `payload.id` is not a trigger's id. */
const EVENT = "composio.trigger.message";

export function composioVerifier({ apiKey, secret }: { apiKey: string; secret: string }): Verifier {
  const load = async (): Promise<Composio> => {
    const sdk = await import("@composio/core");
    return new sdk.Composio({
      apiKey,
      userApiKey: null,
      orgApiKey: null,
      allowTracking: false,
      disableVersionCheck: true,
      logLevel: "silent",
      dangerouslyAllowAutoUploadDownloadFiles: false,
    });
  };
  let client: Promise<Composio> | undefined;

  return async ({ id, timestamp, signature, body }) => {
    client ??= load();
    const { triggers } = await client;
    const checked = await triggers
      .verifyWebhook({ id, timestamp, signature, payload: body, secret, tolerance: TOLERANCE })
      // The error may quote the delivery, so it goes nowhere.
      .catch(() => undefined);
    if (checked?.version !== VERSION) return undefined;
    const { payload, rawPayload } = checked;
    if (!("type" in rawPayload) || rawPayload.type !== EVENT) return undefined;
    return {
      userId: payload.userId,
      account: payload.metadata.connectedAccount.id,
      trigger: payload.id,
    };
  };
}
