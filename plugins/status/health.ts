/**
 * The two requests a check makes: the list of models on the inference server, and Hindsight's own health. Both go to
 * an address from the loaded configuration, never to one from a request, and neither makes the model write anything.
 *
 * What comes back is reduced to a state and a fixed sentence. Error messages and answers can hold keys, addresses or
 * content, so none of them is passed on.
 */
import type { Config } from "../../src/config.ts";
import { readJson } from "../actions/json.ts";

export type State = "healthy" | "degraded" | "unhealthy" | "unchecked" | "unconfigured" | "disabled";
export type Finding = { state: State; detail: string };
export type Checked = Finding & { checkedAt: string; latencyMs: number };

/** A server to ask, and what its answer means. */
export interface Target {
  url: string;
  /** Sent as a bearer token. */
  key?: string;
  judge(body: Record<string, unknown>): Finding;
}

// A server with thousands of models still fits.
const MAX_ANSWER = 1024 * 1024;
const LOOPBACK = ["localhost", "127.0.0.1", "[::1]"];

const unhealthy = (detail: string): Finding => ({ state: "unhealthy", detail });
const MALFORMED = unhealthy("It answered, but not in the expected form.");
const SLOW = unhealthy("It did not answer in time.");

/** The server of the model in use, or why it cannot be asked. */
export function modelServer({ model, providers }: Config): (Target & { separate: boolean }) | string {
  const slash = model.indexOf("/");
  const provider = providers[model.slice(0, slash)];
  const id = model.slice(slash + 1);
  if (!provider) return "The model has no server in config.yaml.";
  const key = process.env[provider.key];
  if (!key) return `There is no key for it. Set ${provider.key} in secrets.env and restart Zorro.`;
  // fetch would refuse such a key with an error that quotes it.
  if (!/^[\x21-\x7e]+$/.test(key)) return `The key in ${provider.key} has characters that cannot be sent.`;
  const url = new URL(provider.baseUrl);
  if (url.username || url.password) return "The baseUrl in config.yaml must not contain a name or password.";
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/models`;
  url.search = "";
  url.hash = "";
  return {
    url: url.href,
    key,
    separate: !LOOPBACK.includes(url.hostname),
    judge: ({ data }) => {
      if (!Array.isArray(data) || data.some((entry) => typeof entry?.id !== "string")) return MALFORMED;
      return data.some((entry) => entry.id === id)
        ? { state: "healthy", detail: "The server answers and lists the model." }
        : { state: "degraded", detail: "The server answers, but does not list the model under this name." };
    },
  };
}

export const memoryServer = (port: number): Target => ({
  url: `http://127.0.0.1:${port}/health`,
  judge: ({ status }) =>
    status === "unhealthy"
      ? unhealthy("Hindsight says that it is unhealthy.")
      : { state: "healthy", detail: "Hindsight answers." },
});

function refusal(status: number): string | undefined {
  if (status >= 200 && status < 300) return undefined;
  if (status >= 300 && status < 400) return "It redirects elsewhere, which is not followed.";
  if (status === 401 || status === 403) return `It refused the key (HTTP ${status}).`;
  return `It answered with an error (HTTP ${status}).`;
}

async function ask({ url, key, judge }: Target, timeout: AbortSignal, stop: AbortSignal): Promise<Finding> {
  const failed = (otherwise: Finding) => (timeout.aborted ? SLOW : otherwise);
  let response: Response | undefined;
  try {
    response = await fetch(url, {
      headers: { accept: "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
      // A redirect could carry the key to another server.
      redirect: "manual",
      signal: AbortSignal.any([timeout, stop]),
    });
    const refused = refusal(response.status);
    if (refused) return unhealthy(refused);
    const body = await readJson(response, MAX_ANSWER);
    return body ? judge(body) : failed(MALFORMED);
  } catch {
    return failed(unhealthy("It could not be reached."));
  } finally {
    await response?.body?.cancel().catch(() => {});
  }
}

/** Asks once. Always settles with a finding, within the time limit. */
export async function probe(
  target: Target,
  { timeout, stop, now }: { timeout: number; stop: AbortSignal; now: () => number },
): Promise<Checked> {
  const started = performance.now();
  const finding = await ask(target, AbortSignal.timeout(timeout), stop);
  return {
    ...finding,
    checkedAt: new Date(now()).toISOString(),
    latencyMs: Math.round(performance.now() - started),
  };
}
