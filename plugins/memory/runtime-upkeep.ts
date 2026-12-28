/** When a standing page is worth a look by the model, and which one. Keeps hashes and times, never words. */
import { createHash } from "node:crypto";
import { defineDoc } from "@earendil-works/pi-durable";
import type { Memory, Standing } from "./claims.ts";

export const STANDING: readonly Standing[] = ["USER.md", "MEMORY.md"];

/** The least time between two looks, whichever page they are for. A burst of new facts is one look. */
export const GAP = 15 * 60_000;
/** After this long a page is looked at again although no fact changed: what it calls current may be over. */
export const REVIEW = 7 * 24 * 60 * 60_000;

/** The facts a page was last compared with, and when. */
export type Look = { seen: string; at: number };
export type Looks = { [file in Standing]?: Look };

export const Upkeep = defineDoc<{ lastCaptureAt?: number; pages?: Looks }>({
  kind: "zorro.memory.upkeep",
  version: 1,
  scope: "session",
  initial: () => ({}),
  checkpointWhen: () => true,
});

/** Stands for a set of facts and their wording. An expired, corrected or forgotten fact changes it too. */
export const fingerprint = (facts: readonly Memory[]) =>
  createHash("sha256")
    .update(JSON.stringify(facts.map(({ id, text }) => [id, text]).sort(([a], [b]) => (a! < b! ? -1 : 1))))
    .digest("hex");

/**
 * The one page to look at now, if any. A page that has not seen the present facts goes before one that is only due for
 * review, then the one that has waited longest. Without facts there is nothing to ask the model.
 */
export function choosePage(facts: readonly Memory[], looks: Looks, now: number): Standing | undefined {
  if (!facts.length) return undefined;
  const at = (file: Standing) => looks[file]?.at ?? 0;
  if (STANDING.some((file) => looks[file] && now - at(file) < GAP)) return undefined;
  const seen = fingerprint(facts);
  const changed = STANDING.filter((file) => looks[file]?.seen !== seen);
  const due = changed.length ? changed : STANDING.filter((file) => now - at(file) >= REVIEW);
  return due.toSorted((a, b) => at(a) - at(b))[0];
}
