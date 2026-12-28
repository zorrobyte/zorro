/** What is kept across restarts: each render, from the request to its report. */
import { type Conversation, defineDoc, defineSignal, type TaskId } from "@earendil-works/pi-durable";
import { lit } from "@earendil-works/pi-schema";
import type { Origin } from "../actions/origin.ts";
import type { SavedImage } from "./artifacts.ts";
import type { JobKind, JobStatus } from "./friday.ts";

export type ConversationId = Conversation["id"];

export type Render = {
  id: string;
  kind: JobKind;
  title: string;
  prompt: string;
  width: number;
  height: number;
  seed: number;
  /** The library image to edit, at the version it had when this was asked for. */
  image?: { id: string; version: number };
  by: "owner" | "zorro";
  /** Who the request traces back to, and the chat that gets the outcome. */
  origin: Origin;
  from: ConversationId;
  /** Lets the owner's page retry a create without making a second image. */
  requestId?: string;
  at: number;
  /** When it is given up. */
  deadline: number;
  taskId: TaskId<null>;
  /** Wakes the sleeping task. Absent while it runs. */
  wakeKey?: string;

  /**
   * Written before the job is sent, and taken back only when it surely was not. With no `jobId` it means that Friday
   * may or may not have the job, so it is never sent again.
   */
  sentAt?: number;
  jobId?: string;
  stage?: JobStatus;
  /** The job was looked for in vain for a while, and the chat was told that a person has to decide. */
  uncertain?: true;
  /** Attempts in a row that got no useful answer, and the last reason. */
  tries: number;
  trouble?: string;
  cancelAt?: number;

  status: "active" | "done" | "failed" | "cancelled";
  endedAt?: number;
  error?: string;
  result?: SavedImage;
  /** Whether the chat knows how it ended. */
  reported: boolean;
  /** It has ended here, but Friday may still have its job. Until this time that is looked for and stopped. */
  cleanUntil?: number;
};

/** Whether its task still has something to do. */
export const isOpen = (render: Render) => !render.reported || render.cleanUntil !== undefined;

export const Renders = defineDoc<{ renders: Record<string, Render> }>({
  kind: "zorro.render",
  version: 1,
  scope: "session",
  initial: () => ({ renders: {} }),
  checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 64,
});

// A replayed tool call finds the render it made before.
export const RenderReceipt = defineDoc<{ id?: string }>({
  kind: "zorro.render-receipt",
  version: 1,
  scope: "task",
  initial: () => ({}),
  checkpointWhen: () => true,
});

export const Wake = defineSignal({ name: "zorro.render-wake", version: 1, schema: lit(true) });

/** A copy that shares nothing with the stored document, so it can outlive the commit. */
export const copyOf = (render: Render): Render => JSON.parse(JSON.stringify(render));

const KEEP_ENDED = 100;
/** Forgets the oldest renders that have ended and been reported. The images stay in the library. */
export function prune(renders: Record<string, Render>) {
  const ended = Object.values(renders)
    .filter((render) => !isOpen(render))
    .sort((a, b) => (b.endedAt ?? b.at) - (a.endedAt ?? a.at));
  for (const { id } of ended.slice(KEEP_ENDED)) delete renders[id];
}

/** What the page and the model may see. The prompt stays here. */
export function viewOf(render: Render) {
  const { origin, result } = render;
  return {
    id: render.id,
    kind: render.kind === "image.edit" ? "edit" : "generate",
    title: render.title,
    width: render.width,
    height: render.height,
    seed: render.seed,
    image: render.image,
    by: render.by,
    origin: { attended: origin.attended, source: origin.source },
    status:
      render.status !== "active"
        ? render.status
        : render.cancelAt !== undefined
          ? "cancelling"
          : render.uncertain
            ? "uncertain"
            : (render.stage ?? "waiting"),
    trouble: render.trouble,
    error: render.error,
    at: render.at,
    endedAt: render.endedAt,
    result: result && { ...result, href: `/gallery?view=images&id=${result.id}` },
  };
}
