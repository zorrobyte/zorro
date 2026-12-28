import { readJson } from "../../src/http.ts";
import type { ActionAdapter } from "./local.ts";
import { type ActionKind, isActionKind } from "./types.ts";

const RELAY_TIMEOUT = 30_000;

/** The adapter with only the kinds listed in `actions.local`. Without the setting, this computer does nothing. */
export function optIn(native: ActionAdapter, kinds: unknown): ActionAdapter {
  const listed = kinds ?? [];
  if (!Array.isArray(listed) || !listed.every(isActionKind))
    throw new Error("actions.local must list supported action kinds.");
  const on = new Set<ActionKind>(listed);
  return {
    ...native,
    enabled: (kind) => on.has(kind),
    available: (kind) => on.has(kind) && native.available(kind),
  };
}

export function connectorAdapter(native: ActionAdapter, config: unknown): ActionAdapter {
  if (config === undefined) return native;
  if (!config || typeof config !== "object" || Array.isArray(config))
    throw new Error("Expected actions.relay settings.");
  const { url, tokenEnv, kinds } = config as Record<string, unknown>;
  if (typeof url !== "string" || !URL.canParse(url))
    throw new Error("actions.relay.url must be an HTTPS URL.");
  const endpoint = new URL(url);
  if (
    endpoint.protocol !== "https:" ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  )
    throw new Error("actions.relay.url must be an HTTPS endpoint without credentials, query, or fragment.");
  if (typeof tokenEnv !== "string" || !/^[a-z_][a-z0-9_]*$/i.test(tokenEnv))
    throw new Error("actions.relay.tokenEnv must name an environment variable.");
  if (!Array.isArray(kinds) || !kinds.length || !kinds.every(isActionKind))
    throw new Error("actions.relay.kinds must list one or more supported action kinds.");
  const delegated = new Set<ActionKind>(kinds);
  const token = () => {
    const secret = process.env[tokenEnv];
    return secret && /^[a-z0-9._~+/=-]{1,4096}$/i.test(secret) ? secret : undefined;
  };

  return {
    enabled: (kind) => delegated.has(kind) || (native.enabled?.(kind) ?? true),
    destination: (kind) => (delegated.has(kind) ? endpoint.href : (native.destination?.(kind) ?? "local")),
    available: (kind) => (delegated.has(kind) ? token() !== undefined : native.available(kind)),
    async execute(action, signal, id) {
      if (!delegated.has(action.kind)) return native.execute(action, signal, id);
      const secret = token();
      if (!secret) return { status: "failed", error: "The relay token is unavailable." };
      const result = await fetch(endpoint, {
        method: "POST",
        redirect: "error",
        headers: {
          authorization: `Bearer ${secret}`,
          "content-type": "application/json",
          accept: "application/json",
          "idempotency-key": id,
        },
        body: JSON.stringify({ id, ...action }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(RELAY_TIMEOUT)]),
      });
      if (!result.ok) {
        await result.body?.cancel();
        throw new Error("The relay did not confirm the outcome.");
      }
      const outcome = await readJson(result, 8_192);
      if (
        outcome?.status === "succeeded" &&
        typeof outcome.result === "string" &&
        outcome.result.length <= 2_048
      )
        return { status: "succeeded", result: outcome.result };
      if (
        (outcome?.status === "failed" || outcome?.status === "uncertain") &&
        typeof outcome.error === "string" &&
        outcome.error.length <= 2_048
      )
        return { status: outcome.status, error: outcome.error };
      throw new Error("The relay returned an invalid outcome.");
    },
  };
}
