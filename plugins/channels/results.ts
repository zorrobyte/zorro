/** Reads what Composio returns, which may wrap the app's own answer in `data` or `response_data`. */
export type Json = Record<string, unknown>;
export type Call = (slug: string, args: Json) => Promise<unknown>;

export const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
export const words = (value: unknown, max: number) =>
  typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max).toWellFormed() : "";

/** Throws when Composio or the app says that the call failed. */
export function check(value: unknown) {
  for (let level = value; isObject(level); level = level.data ?? level.response_data)
    if (level.successful === false || level.ok === false)
      throw new Error(`The app reported an error. ${words(level.error ?? level.description, 200)}`.trim());
}

/** The object that holds the list `key`, and the list. */
export function listing(value: unknown, key: string) {
  check(value);
  for (let level = value; isObject(level); level = level.data ?? level.response_data) {
    const list = level[key];
    if (Array.isArray(list)) return { page: level, list: list.filter(isObject) };
  }
  throw new Error("The app returned an unexpected result.");
}

/** An unreadable list is a failure, never "nothing new". */
export function parsed<T>(list: Json[], parse: (raw: Json) => T | undefined): T[] {
  const items = list.map(parse).filter((item): item is T => item !== undefined);
  if (list.length && !items.length) throw new Error("The app returned items in an unexpected form.");
  return items;
}

export async function bounded<T>(work: Promise<T>, timeout: number, signal?: AbortSignal): Promise<T> {
  const limit = AbortSignal.any([AbortSignal.timeout(timeout), ...(signal ? [signal] : [])]);
  const stopped = Promise.withResolvers<never>();
  const stop = () => stopped.reject(new Error(signal?.aborted ? "Interrupted." : "The app took too long."));
  limit.addEventListener("abort", stop, { once: true });
  if (limit.aborted) stop();
  try {
    return await Promise.race([work, stopped.promise]);
  } finally {
    limit.removeEventListener("abort", stop);
  }
}
