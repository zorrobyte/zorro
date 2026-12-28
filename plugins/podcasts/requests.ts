/**
 * Makes one recording for each request id of the owner's. What an id stands for is recorded before anything is spoken,
 * so it can never mean two different scripts, not even at the same moment or after a restart.
 */
import { createHash } from "node:crypto";
import { defineDocFamily } from "@earendil-works/pi-durable";
import type { Zorro } from "../../src/plugin.ts";
import type { Recording } from "../library/service.ts";
import { type Speech, SpeechError } from "../speech/friday.ts";
import type { Narration } from "./narration.ts";

export type Episode = Speech & { title: string };

/** `contents` is a digest: the script itself is not kept. `recording` is there once the status is `done`. */
type Claim = { contents: string; status: "recording" | "failed" | "done"; recording?: Recording };

/** One small record for each request id, under its digest. It is never dropped, so that an id is never used twice. */
export const Claims = defineDocFamily<Claim, Claim>({
  kind: "zorro.podcasts.claim",
  version: 1,
  scope: "session",
  family: true,
  initial: (first) => first,
  checkpointWhen: () => true,
});

/** A recording in the making. It is stopped when nobody waits for it any more. */
type Job = { work: Promise<Recording>; stop: AbortController; waiting: number };

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const stopped = () => new SpeechError("Stopped.", 499);

/** The recording a claim already has. Refuses other contents. */
function settled(claim: Readonly<Claim>, contents: string): Recording | undefined {
  if (claim.contents !== contents)
    throw new SpeechError("This request id was already used for something else. Use a new one.", 409);
  return claim.recording && { ...claim.recording };
}

/** `narration` gives the service, or throws when there is none. */
export function createRecorder(zorro: Zorro, narration: () => Narration) {
  const { ctx } = zorro;
  const shutdown = new AbortController();
  const jobs = new Map<string, Job>();

  const update = (key: string, claim: Claim) =>
    zorro.harness.commit(async (tx) => {
      Object.assign(await tx.doc(Claims, key, claim), claim);
    }, ctx);

  const make = async (
    service: Narration,
    key: string,
    contents: string,
    episode: Episode,
    signal: AbortSignal,
  ): Promise<Recording> => {
    try {
      // The library keeps this id, so a repeat after a crash finds the recording that was already saved.
      const made = await service.record({ ...episode, requestId: `podcast:${key}` }, signal);
      const { id, title, mimeType, durationMs } = made;
      const recording: Recording = {
        id,
        title,
        mimeType,
        ...(durationMs === undefined ? {} : { durationMs }),
      };
      await update(key, { contents, status: "done", recording: { ...recording } });
      return recording;
    } catch (error) {
      // The first error counts. A claim still marked as recording can be tried again just the same.
      await update(key, { contents, status: "failed" }).catch(() => {});
      throw signal.aborted ? stopped() : error;
    }
  };

  const wait = async (job: Job, signal: AbortSignal) => {
    const leave = () => {
      job.waiting--;
      if (!job.waiting) job.stop.abort();
    };
    job.waiting++;
    signal.addEventListener("abort", leave, { once: true });
    try {
      return await job.work;
    } finally {
      signal.removeEventListener("abort", leave);
    }
  };

  /** The recording for a request id: the one it has, the one being made, or a new one. */
  const record = async (requestId: string, episode: Episode, signal: AbortSignal): Promise<Recording> => {
    const key = digest(requestId);
    const { title, text, voice = null, speed = null } = episode;
    const contents = digest([title, text, voice, speed]);

    // First of all, so that a lost answer can be asked for again while speech is off.
    const before = await zorro.harness.snapshot(Claims, key, ctx);
    const known = before && settled(before, contents);
    if (known) return known;

    const service = narration();
    const done = await zorro.harness.commit(async (tx) => {
      const claim = await tx.doc(Claims, key, { contents, status: "recording" });
      const recording = settled(claim, contents);
      if (!recording) claim.status = "recording";
      return recording;
    }, ctx);
    if (done) return done;

    // From here to the wait nothing is awaited, so two requests cannot both start one.
    if (signal.aborted || shutdown.signal.aborted) throw stopped();
    let job = jobs.get(key);
    if (job?.stop.signal.aborted) {
      // Given up by those who asked before. It may still have been saved, so look again once it has ended.
      await job.work.catch(() => {});
      return record(requestId, episode, signal);
    }
    if (!job) {
      const stop = new AbortController();
      const work = make(
        service,
        key,
        contents,
        episode,
        AbortSignal.any([shutdown.signal, stop.signal]),
      ).finally(() => jobs.delete(key));
      job = { work, stop, waiting: 0 };
      jobs.set(key, job);
    }
    return wait(job, signal);
  };

  return {
    record,
    /** Stops what is being recorded, and waits until that is written down. */
    async close() {
      shutdown.abort();
      await Promise.allSettled(Array.from(jobs.values(), ({ work }) => work));
    },
  };
}
