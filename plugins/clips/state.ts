/** What is kept across restarts: each clip that was asked for, and how it ended. */
import { defineDoc, type TaskId } from "@earendil-works/pi-durable";
import { FPS } from "./ffmpeg.ts";
import { framesOf, type Spec } from "./request.ts";
import type { SavedVideo } from "./service.ts";

export type Clip = {
  id: string;
  spec: Spec;
  /** The versions the images and the narration had when this was asked for, so that it is made from exactly those. */
  versions: number[];
  narrationVersion?: number;
  /** Lets the owner's page retry a create without making a second clip. */
  requestId?: string;
  at: number;
  taskId: TaskId<null>;
  /** How often it was begun. One that is interrupted every time is given up. */
  runs: number;
  cancelAt?: number;

  status: "active" | "done" | "failed" | "cancelled";
  endedAt?: number;
  error?: string;
  result?: SavedVideo;
};

export type End =
  { status: "done"; result: SavedVideo } | { status: "failed"; error: string } | { status: "cancelled" };

export const Clips = defineDoc<{ clips: Record<string, Clip> }>({
  kind: "zorro.clips",
  version: 1,
  scope: "session",
  initial: () => ({ clips: {} }),
  checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 64,
});

/** A copy that shares nothing with the stored document, so it can outlive the commit. */
export const copyOf = (clip: Clip): Clip => JSON.parse(JSON.stringify(clip));

const KEEP_ENDED = 100;
/** Records how a clip ended, and forgets the oldest ones that have. The videos stay in the library. */
export function settle(clips: Record<string, Clip>, clip: Clip, end: End, now: number) {
  Object.assign(clip, end, { endedAt: now });
  const ended = Object.values(clips)
    .filter(({ status }) => status !== "active")
    .sort((a, b) => (b.endedAt ?? b.at) - (a.endedAt ?? a.at));
  for (const { id } of ended.slice(KEEP_ENDED)) delete clips[id];
}

/** What the page may see. */
export function viewOf(clip: Clip, making: boolean) {
  const { spec, result } = clip;
  return {
    id: clip.id,
    title: spec.title,
    style: spec.style,
    shape: spec.shape,
    fit: spec.fit,
    images: spec.cards.map(({ image }) => image),
    seconds: spec.cards.map(({ frames }) => frames / FPS),
    length: framesOf(spec) / FPS,
    narration: spec.narration,
    status:
      clip.status !== "active"
        ? clip.status
        : clip.cancelAt !== undefined
          ? "cancelling"
          : making
            ? "making"
            : "waiting",
    error: clip.error,
    at: clip.at,
    endedAt: clip.endedAt,
    result: result && { ...result, href: `/gallery?view=videos&id=${result.id}` },
  };
}
