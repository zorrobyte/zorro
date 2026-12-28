/**
 * How the parts are asked: the inference server for its list of models, and the memory plugin for its own state. The
 * address comes from the loaded configuration, never from a request, and nothing here makes the model write anything.
 *
 * What comes back is reduced to a state and a fixed sentence. Error messages and answers can hold keys, addresses or
 * content, so none of them is passed on.
 */
import type { Config } from "../../src/config.ts";
import type { Zorro } from "../../src/plugin.ts";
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

/** Where the memory plugin tells its state. It runs inside the backend and has no port of its own. */
const MEMORY_STATUS = "/memory/status";

/** What that answer means. `lastError` can quote what the owner wrote, so only its presence counts. */
function judgeMemory({ ready, enabled, lastError }: Record<string, unknown>): Finding {
  if (typeof ready !== "boolean" || typeof enabled !== "boolean") return MALFORMED;
  if (!enabled) return { state: "disabled", detail: "Memory is switched off." };
  if (!ready) return unhealthy("Memory is not ready.");
  return lastError
    ? { state: "degraded", detail: "Memory is ready, but reports an error. See the log of the backend." }
    : { state: "healthy", detail: "Memory is ready." };
}

/** The same state for a program outside the backend. */
export const memoryTarget = (port: number): Target => ({
  url: `http://127.0.0.1:${port}${MEMORY_STATUS}`,
  judge: judgeMemory,
});

/** Asks the memory plugin within this process. Always settles with a finding, within the time limit. */
export async function memoryHealth(get: Zorro["get"], timeout: number): Promise<Finding> {
  const late = Promise.withResolvers<Finding>();
  const timer = setTimeout(late.resolve, timeout, SLOW);
  const answer = async () => {
    const response = await get?.(MEMORY_STATUS);
    return response ? read(response, judgeMemory) : unhealthy("Memory does not tell its state.");
  };
  try {
    return await Promise.race([answer(), late.promise]);
  } catch {
    return unhealthy("Memory could not tell its state.");
  } finally {
    clearTimeout(timer);
  }
}

function refusal(status: number): string | undefined {
  if (status >= 200 && status < 300) return undefined;
  if (status >= 300 && status < 400) return "It redirects elsewhere, which is not followed.";
  if (status === 401 || status === 403) return `It refused the key (HTTP ${status}).`;
  return `It answered with an error (HTTP ${status}).`;
}

async function read(response: Response, judge: Target["judge"]): Promise<Finding> {
  const refused = refusal(response.status);
  if (refused) return unhealthy(refused);
  const body = await readJson(response, MAX_ANSWER);
  return body ? judge(body) : MALFORMED;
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
    const finding = await read(response, judge);
    // An answer that was cut off by the time limit looks malformed.
    return finding === MALFORMED ? failed(finding) : finding;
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
