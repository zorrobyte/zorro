/** Matching by meaning, with vectors of a real embedding model. Without a working one, everything here scores 0. */
import { createHash } from "node:crypto";
import { hasSecret } from "./screen.ts";

export type Embed = (texts: string[]) => Promise<number[][]>;

const DIMENSIONS = 384;
const BATCH = 64;
/** New texts per recall. After a large import the rest follows with the next recalls, newest first. */
const MAX_NEW = 512;
const TIMEOUT = 4_000;
/** Cosine that unrelated texts can reach. Models that score everything high are measured against their own median. */
const UNRELATED = 0.3;
const MIN_ROWS_FOR_MEDIAN = 8;
const MIN_CLOSENESS = 0.15;

/** Vectors by digest of their text, in memory only. They go with the embedding function they came from. */
const caches = new WeakMap<Embed, Map<string, Float32Array>>();

/** Drops the vectors of texts that changed or are gone, and returns the keys of those that are left to use. */
export function keepVectors(texts: readonly string[], embed: Embed): string[] {
  const keys = texts.map((text) => createHash("sha256").update(text.toWellFormed()).digest("base64"));
  const live = new Set(keys);
  const cache = caches.get(embed);
  for (const key of cache?.keys() ?? []) if (!live.has(key)) cache!.delete(key);
  return keys;
}

/** Unit vectors, or an error when the answer is not exactly one usable vector per text. */
async function vectorsOf(texts: string[], embed: Embed): Promise<Float32Array[]> {
  const answer: unknown = await embed(texts);
  if (!Array.isArray(answer) || answer.length !== texts.length) throw new Error("Unexpected embeddings");
  return answer.map((vector: unknown) => {
    if (!Array.isArray(vector) || vector.length !== DIMENSIONS) throw new Error("Unexpected embedding size");
    let squares = 0;
    for (const value of vector) squares += typeof value === "number" ? value * value : Number.NaN;
    if (!Number.isFinite(squares) || squares <= 0) throw new Error("Unusable embedding");
    const length = Math.sqrt(squares);
    return Float32Array.from(vector as number[], (value) => value / length);
  });
}

function dot(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let at = 0; at < a.length; at++) sum += a[at]! * b[at]!;
  return sum;
}

function closeness(query: Float32Array, vectors: readonly (Float32Array | undefined)[]): Float64Array {
  const cosines = vectors.map((vector) => (vector ? dot(query, vector) : undefined));
  const known = cosines.filter((cosine) => cosine !== undefined).sort((a, b) => a - b);
  const median = known.length >= MIN_ROWS_FOR_MEDIAN ? known[Math.floor(known.length / 2)]! : 0;
  const floor = Math.min(0.95, Math.max(UNRELATED, median));
  return Float64Array.from(cosines, (cosine) => {
    const close = cosine === undefined ? 0 : (cosine - floor) / (1 - floor);
    return close < MIN_CLOSENESS ? 0 : close;
  });
}

/**
 * How close each text is to each query, from 0 to 1. `keys` are those of `keepVectors` for the same texts. A model that
 * fails, stalls or answers nonsense costs at most the timeout: what it gave before still counts, the rest scores 0.
 */
export async function compareMeaning(
  texts: readonly string[],
  keys: readonly string[],
  queries: string[],
  embed: Embed,
): Promise<Float64Array[]> {
  const vectors = caches.get(embed) ?? new Map<string, Float32Array>();
  caches.set(embed, vectors);
  let asked: Float32Array[] = [];
  let open = true;
  const work = async () => {
    asked = await vectorsOf(queries, embed);
    const missing = new Map<string, string>();
    for (const [at, key] of keys.entries()) {
      if (missing.size >= MAX_NEW) break;
      if (!vectors.has(key) && !hasSecret(texts[at]!)) missing.set(key, texts[at]!);
    }
    const waiting = [...missing];
    for (let at = 0; at < waiting.length; at += BATCH) {
      const batch = waiting.slice(at, at + BATCH);
      const made = await vectorsOf(
        batch.map(([, text]) => text),
        embed,
      );
      // Too late: another recall may have dropped these texts by now.
      if (!open) return;
      for (const [index, [key]] of batch.entries()) vectors.set(key, made[index]!);
    }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, TIMEOUT);
  });
  try {
    await Promise.race([work(), timeout]);
  } catch {
    // Recall goes on by words, and with the vectors there are.
  } finally {
    open = false;
    clearTimeout(timer);
  }
  const rows = keys.map((key) => vectors.get(key));
  return asked.map((query) => closeness(query, rows));
}
