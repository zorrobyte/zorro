/** Sends what the outbox holds, one request at a time and in order. */
import type { Zorro } from "../../src/plugin.ts";
import { change, claim, INTERRUPTED, type Kind, type Outcome, settle } from "./outbox.ts";

/** Longer than fetch takes to give up on connecting (10 seconds), which is safe to retry; a timeout here is not. */
const SEND_TIMEOUT = 15_000;
/** Pause after the outbox itself could not be read or saved. */
const STORAGE_DELAY = 60_000;
/** Answers that say the server did not take the message but may do so later. */
const TRANSIENT = new Set([408, 425, 429, 500, 502, 503]);

/** The wait a Retry-After header asks for, in milliseconds. It holds seconds or a date. */
export function retryAfter(header: string | null, now: number): number | undefined {
  if (!header) return undefined;
  const text = header.trim();
  const wait = /^\d+$/.test(text) ? Number(text) * 1000 : Date.parse(text) - now;
  return Number.isNaN(wait) ? undefined : Math.max(0, wait);
}

/** Whether fetch failed before there was a connection, so that nothing can have arrived. */
function neverConnected(cause: unknown): boolean {
  if (typeof cause !== "object" || cause === null) return false;
  const { code, syscall, errors } = cause as { code?: unknown; syscall?: unknown; errors?: unknown };
  if (code === "UND_ERR_CONNECT_TIMEOUT" || syscall === "connect" || syscall === "getaddrinfo") return true;
  // One error for each address that was tried.
  return Array.isArray(errors) && errors.length > 0 && errors.every(neverConnected);
}

export function createWorker(
  zorro: Zorro,
  options: { url: URL; tokenEnv?: string; texts: Record<Kind, string>; retryDelay: number },
) {
  const { url, tokenEnv, texts, retryDelay } = options;
  const log = (text: string) => zorro.log("notify", text);
  let stopped = false;
  let again = false;
  let working: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let request: AbortController | undefined;

  /** One attempt. Errors are in our own words: those of fetch can quote the token or the URL. */
  const send = async (body: string): Promise<Outcome> => {
    if (stopped) return { status: "unsent" };
    const headers: Record<string, string> = { "content-type": "text/plain; charset=utf-8" };
    if (tokenEnv !== undefined) {
      const token = process.env[tokenEnv]?.trim();
      if (!token || !/^[\x21-\x7e]+$/.test(token))
        return { status: "failed", error: "The access token is missing or invalid." };
      headers.authorization = `Bearer ${token}`;
    }
    const controller = new AbortController();
    request = controller;
    const timeout = setTimeout(() => controller.abort(), SEND_TIMEOUT);
    try {
      // A redirect counts as a failure, so the token only ever goes to the configured address.
      const response = await fetch(url, {
        method: "POST",
        headers,
        body,
        redirect: "manual",
        signal: controller.signal,
      });
      await response.body?.cancel().catch(() => {});
      const httpStatus = response.status;
      if (response.ok) return { status: "sent", httpStatus };
      const error = `The server answered HTTP ${httpStatus}.`;
      if (TRANSIENT.has(httpStatus)) {
        const wait = retryAfter(response.headers.get("retry-after"), Date.now());
        return { status: "retry", error, httpStatus, retryAfter: wait };
      }
      // A gateway that got no answer in time cannot tell whether the server behind it took the message.
      if (httpStatus === 504)
        return { status: "unknown", error: `${error} It may or may not have arrived.`, httpStatus };
      return { status: "failed", error, httpStatus };
    } catch (error) {
      if (stopped) return { status: "unknown", error: INTERRUPTED };
      if (controller.signal.aborted)
        return { status: "unknown", error: "The server took too long; it may or may not have arrived." };
      if (neverConnected((error as Error | undefined)?.cause))
        return { status: "retry", error: "The server could not be reached." };
      return { status: "unknown", error: "The connection failed; it may or may not have arrived." };
    } finally {
      clearTimeout(timeout);
      request = undefined;
    }
  };

  /** Handles the next alert. Returns how long to wait before the following step, or undefined with nothing left. */
  const step = async (): Promise<number | undefined> => {
    // Saved before sending: after a crash the alert counts as unknown instead of going out twice.
    const claimed = await change(zorro, (box, state) => claim(box, state, Date.now()));
    if (!claimed) return undefined;
    if ("wait" in claimed) return claimed.wait;
    const outcome = await send(texts[claimed.before.kind]);
    if ("error" in outcome) log(outcome.error);
    await change(zorro, (box, state) => settle(box, state, claimed.before, outcome, retryDelay, Date.now()));
    return 0;
  };

  const work = async () => {
    let wait: number | undefined;
    do {
      again = false;
      try {
        wait = await step();
      } catch {
        log("could not read or save the delivery status");
        wait = STORAGE_DELAY;
      }
    } while (!stopped && (again || wait === 0));
    // No await from the check above to here, so a wake() cannot fall in between.
    working = undefined;
    if (!stopped && wait !== undefined) timer = setTimeout(wake, wait);
  };

  /** Looks at the outbox now. Call it after each change to it. */
  const wake = () => {
    if (stopped) return;
    clearTimeout(timer);
    if (working) again = true;
    else working = work();
  };

  return {
    wake,
    /** Aborts a running request and resolves when its outcome is saved. */
    async stop() {
      stopped = true;
      clearTimeout(timer);
      request?.abort();
      await working;
    },
  };
}
