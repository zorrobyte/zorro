/**
 * The durable task behind each clip: draw the pictures, let ffmpeg make the video, check it and keep it in the library.
 *
 * One clip is made at a time. A run that Zorro's stop or a crash interrupts starts over from the same versions, and the
 * library knows the clip by its id, so a repeated run never keeps a second one.
 */
import { setTimeout as delay } from "node:timers/promises";
import { defineTask, type Tx } from "@earendil-works/pi-durable";
import type { Zorro } from "../../src/plugin.ts";
import { Problem } from "../library/images.ts";
import { faultOf } from "../render/faults.ts";
import { type Ffmpeg, FPS, MOTION_DETAIL, OUTPUT, type Plan } from "./ffmpeg.ts";
import type { Folders } from "./folders.ts";
import { drawCard, soundOf } from "./inputs.ts";
import { readMp4 } from "./mp4.ts";
import { framesOf, SHAPES } from "./request.ts";
import { type Clip, Clips, copyOf, type End, settle } from "./state.ts";

export const MAX_RUNS = 5;
/** Between attempts to reach the library after a fault. */
const PAUSES = [250, 1_000];
/** The sound ends on a whole AAC frame, a little after the pictures. */
const TOLERANCE = 250;

const checkpoint = { phase: "work" } as const;
const terminal = { status: "terminal", outcome: { status: "completed", result: null } } as const;
const failed = (error: string): End => ({ status: "failed", error });

export function createWork(options: {
  zorro: Zorro;
  folders: Folders;
  /** Absent while clips are switched off. */
  ffmpeg?: Ffmpeg;
}) {
  const { zorro, folders, ffmpeg } = options;
  let last: Promise<unknown> = Promise.resolve();
  let current: { id: string; controller: AbortController } | undefined;

  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const next = last.then(work);
    last = next.catch(() => {});
    return next;
  };

  /** Anything the library throws is a fault that may pass. */
  const persistently = async <T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> => {
    for (const pause of PAUSES)
      try {
        return await work();
      } catch (error) {
        signal.throwIfAborted();
        zorro.log("clips", `the library failed, trying again: ${faultOf(error)}`);
        await delay(pause, undefined, { signal });
      }
    return work();
  };

  const make = async (clip: Clip, signal: AbortSignal): Promise<End> => {
    const { artifacts, clips: library } = zorro.services;
    if (!ffmpeg || !artifacts || !library)
      return failed("Making clips was switched off. Restart this one when it is on again.");
    const { spec, versions } = clip;
    const { width, height } = SHAPES[spec.shape];
    const detail = spec.style === "motion" ? MOTION_DETAIL : 1;
    const folder = await folders.create(clip.id);
    try {
      const plan: Plan = { width, height, motion: spec.style === "motion", cards: [] };
      for (const [index, { image, frames }] of spec.cards.entries()) {
        const stored = await persistently(() => artifacts.readImage(image, versions[index]), signal);
        if (!stored) return failed(`Image ${index + 1} is no longer in the library.`);
        const frame = { width: width * detail, height: height * detail };
        const file = `card-${String(index).padStart(2, "0")}.png`;
        await folder.put(file, await drawCard(stored.bytes, stored.ext, frame, spec.fit));
        plan.cards.push({ file, frames });
        signal.throwIfAborted();
      }
      const { narration } = spec;
      if (narration !== undefined) {
        const stored = await persistently(() => library.readAudio(narration, clip.narrationVersion), signal);
        if (!stored) return failed("The narration is no longer in the library.");
        plan.narration = soundOf(stored.bytes);
        await folder.put(plan.narration.file, stored.bytes);
      }

      await ffmpeg.encode(folder.path, plan, signal);
      const bytes = await folder.take(OUTPUT);
      const facts = readMp4(bytes);
      const length = (framesOf(spec) / FPS) * 1000;
      if (
        facts?.width !== width ||
        facts.height !== height ||
        facts.audio !== (narration !== undefined) ||
        Math.abs(facts.durationMs - length) > TOLERANCE
      )
        return failed("What ffmpeg made is not the clip that was asked for.");
      await ffmpeg.check(folder.path, signal);

      const request = { title: spec.title, bytes, ext: "mp4", requestId: `clip:${clip.id}`, signal } as const;
      const saved = await persistently(() => library.saveVideo(request), signal);
      if ("error" in saved) {
        signal.throwIfAborted();
        return failed(`The clip was made, but the library refused it: ${saved.error}`);
      }
      const { id, version, title } = saved;
      return { status: "done", result: { id, version, title } };
    } finally {
      await folder
        .remove()
        .catch((error) => zorro.log("clips", `could not remove working files: ${faultOf(error)}`));
    }
  };

  /** The same, with every error turned into an end, except that Zorro stops. */
  const attempt = async (clip: Clip, stopping: AbortSignal, cancelled: AbortSignal): Promise<End> => {
    try {
      return await make(clip, AbortSignal.any([stopping, cancelled]));
    } catch (error) {
      stopping.throwIfAborted();
      if (cancelled.aborted) return { status: "cancelled" };
      if (error instanceof Problem) return failed(error.message);
      zorro.log("clips", `${clip.id}: ${faultOf(error)}`);
      return failed("Something went wrong on this side.");
    }
  };

  const task = defineTask<{ id: string }, typeof checkpoint, null>({
    name: "zorro.clip",
    version: 1,
    initial: () => checkpoint,
    phases: {
      work: (self, runtime, ctx) =>
        inTurn(async () => {
          runtime.signal.throwIfAborted();
          const { id } = self.input;
          const mine = async (tx: Tx) => {
            const { clips } = await tx.doc(Clips);
            const clip = Object.hasOwn(clips, id) ? clips[id] : undefined;
            return clip && clip.taskId === self.id && clip.status === "active" ? { clips, clip } : undefined;
          };
          // Before the claim: from here on, a cancel has to reach the controller.
          const controller = new AbortController();
          current = { id, controller };
          try {
            let claimed = undefined as Clip | undefined;
            await runtime.commit(async (tx) => {
              claimed = undefined;
              const found = await mine(tx);
              if (!found) return terminal;
              const { clips, clip } = found;
              if (clip.cancelAt !== undefined || clip.runs >= MAX_RUNS) {
                const end: End =
                  clip.cancelAt !== undefined
                    ? { status: "cancelled" }
                    : failed(`It was interrupted ${MAX_RUNS} times and given up.`);
                settle(clips, clip, end, runtime.now());
                return terminal;
              }
              clip.runs++;
              claimed = copyOf(clip);
              return undefined;
            }, ctx);
            if (!claimed) return;
            const end = await attempt(claimed, runtime.signal, controller.signal);
            await runtime.commit(async (tx) => {
              const found = await mine(tx);
              if (found) settle(found.clips, found.clip, end, runtime.now());
              return terminal;
            }, ctx);
          } finally {
            current = undefined;
          }
        }),
    },
    abort: (_self, runtime, ctx) =>
      runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
  });

  return {
    task,
    create: (tx: Tx, id: string) =>
      tx.createTask(
        task,
        { id },
        { conversationId: zorro.main.id, ownership: { kind: "conversation" }, background: true },
      ),
    isMaking: (id: string) => current?.id === id,
    /** Stops the run of this clip, if there is one. */
    interrupt(id: string) {
      if (current?.id === id) current.controller.abort();
    },
  };
}
