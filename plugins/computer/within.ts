import { setTimeout as delay } from "node:timers/promises";

/** The result, or an error with this message when it takes longer. The work itself goes on. */
export async function within<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  const timer = new AbortController();
  promise.catch(() => {});
  try {
    return await Promise.race([
      promise,
      delay(ms, undefined, { signal: timer.signal }).then(() => {
        throw new Error(message);
      }),
    ]);
  } finally {
    timer.abort();
  }
}
