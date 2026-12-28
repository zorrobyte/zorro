/** Reading bodies up to a limit and answering with JSON, for the routes and clients of every plugin. */

/** For answers only the owner may see: not stored, not guessed at, and of no use to another site. */
export const PRIVATE_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
};

export const sendJson = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { "cache-control": "no-store" } });

export const sendPrivateJson = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: PRIVATE_HEADERS });

/** Why there are no bytes: no body at all, more than the limit, stopped by the signal, or a stream that failed. */
export type ReadProblem = "missing" | "too-large" | "aborted" | "broken";
export type JsonProblem = ReadProblem | "wrong-type" | "invalid";

export type ReadOptions = {
  /** Stops the reading and cancels the body. */
  signal?: AbortSignal;
};
export type JsonOptions = ReadOptions & {
  /** Takes any content type, not only application/json. */
  anyType?: boolean;
  /** Refuses bytes that are not UTF-8 instead of replacing them. */
  strict?: boolean;
};

/**
 * The whole body, or why not. It counts what arrives, as a declared length is not trusted, and cancels the rest as
 * soon as the limit is passed. The body is unlocked afterwards.
 */
export async function readBytes(
  source: Request | Response,
  maxBytes: number,
  { signal }: ReadOptions = {},
): Promise<{ bytes: Buffer } | { problem: ReadProblem }> {
  const reader = source.body?.getReader();
  if (!reader) return { problem: "missing" };
  // Not waited for: a source that is slow to stop must not hold up the answer.
  const stop = () => {
    reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", stop, { once: true });
  if (signal?.aborted) stop();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      // Cancelling ends the stream as if it were complete.
      if (signal?.aborted) return { problem: "aborted" };
      if (done) return { bytes: Buffer.concat(chunks) };
      length += value.byteLength;
      if (length > maxBytes) {
        stop();
        return { problem: "too-large" };
      }
      chunks.push(value);
    }
  } catch {
    return { problem: signal?.aborted ? "aborted" : "broken" };
  } finally {
    signal?.removeEventListener("abort", stop);
    reader.releaseLock();
  }
}

/** The JSON object in a body, or why there is none. */
export async function readJsonObject(
  source: Request | Response,
  maxBytes: number,
  { anyType = false, strict = false, signal }: JsonOptions = {},
): Promise<{ body: Record<string, unknown> } | { problem: JsonProblem }> {
  const type = source.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (!anyType && type !== "application/json") return { problem: "wrong-type" };
  const read = await readBytes(source, maxBytes, { signal });
  if ("problem" in read) return read;
  try {
    const body: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: strict }).decode(read.bytes));
    if (body && typeof body === "object" && !Array.isArray(body))
      return { body: body as Record<string, unknown> };
  } catch {
    // Reported below: not UTF-8 or not JSON.
  }
  return { problem: "invalid" };
}

/** The JSON object in a body sent as application/json, for callers that treat every problem alike. */
export async function readJson(
  source: Request | Response,
  maxBytes: number,
): Promise<Record<string, unknown> | undefined> {
  const read = await readJsonObject(source, maxBytes);
  return "body" in read ? read.body : undefined;
}
