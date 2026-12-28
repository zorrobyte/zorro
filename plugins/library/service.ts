/**
 * How other plugins use the library: `zorro.services.artifacts` reads an image and keeps one they made,
 * `zorro.services.recordings` keeps speech, and `zorro.services.clips` reads narration and keeps videos. For trusted
 * plugins only: neither a route nor a tool reaches this, and nobody gives a path. What they keep are ordinary artifacts
 * by Zorro in the same records and files.
 */
import type { Zorro } from "../../src/plugin.ts";
import { readMp4 } from "../clips/mp4.ts";
import { AUDIO, type ClipLibrary } from "../clips/service.ts";
import type { Artifacts } from "../render/artifacts.ts";
import { SPOKEN_RATE, soundIn } from "../speech/wav.ts";
import type { openFiles } from "./files.ts";
import { checkPng, Problem } from "./images.ts";
import type { Facts } from "./inspect.ts";
import {
  cleanTitle,
  type Draft,
  type Failure,
  fail,
  Index,
  type Item,
  MAX_FILE,
  type Records,
  storeOnce,
  Trash,
  tooBig,
} from "./records.ts";

/** Marks the request ids of plugins. The owner's may not start with it, so the two can never mean the same artifact. */
export const SERVICE_REQUEST = "service:";
const MAX_REQUEST_ID = 100;

export type Recording = {
  id: string;
  title: string;
  mimeType: "audio/wav";
  /** Of the sound as it was saved. Absent once that version is in the trash or no longer kept. */
  durationMs?: number;
};
type RecordingRequest = { title: string; requestId: string };

export interface Recordings {
  /**
   * To ask before making the sound, which is the expensive part: the recording this request already made, or the
   * reason it could not be saved now. Undefined when the way is clear. Changes nothing.
   */
  check(request: RecordingRequest): Promise<Recording | { error: string } | undefined>;
  /**
   * Keeps a WAV file (PCM16, mono, 24 kHz) as a new artifact by Zorro. The same `requestId` again returns the one made
   * the first time. An `error` is final; anything thrown is a fault and may be tried again. Aborting `signal` before
   * the record is committed leaves nothing behind.
   */
  save(
    recording: RecordingRequest & { bytes: Buffer; signal?: AbortSignal },
  ): Promise<Recording | { error: string }>;
}

declare module "../../src/plugin.ts" {
  interface Services {
    recordings: Recordings;
  }
}

type ServiceDraft = Draft & { requestId: string };

/** A plugin's request id as the records keep it. */
const storedId = (requestId: unknown): string | Failure =>
  typeof requestId !== "string" || !requestId || requestId.length > MAX_REQUEST_ID
    ? fail("Invalid request id.")
    : `${SERVICE_REQUEST}${requestId}`;

/** The parts of a draft that a plugin chooses, checked. */
function requested(wanted: unknown, given: unknown): Pick<ServiceDraft, "title" | "requestId"> | Failure {
  const title = cleanTitle(wanted);
  if (typeof title !== "string") return title;
  const requestId = storedId(given);
  return typeof requestId === "string" ? { title, requestId } : requestId;
}

const WAV = { type: "file", ext: "wav", content: "" } as const;
const MP4 = { type: "file", ext: "mp4", content: "" } as const;
/** Ends a commit that was only made to see its answer. */
const TRIED = new Error("Only tried");
/** Ends a commit whose caller has given up. */
const STOPPED = new Error("Stopped");
/** A request always makes the first version, also when a retry finds that the owner has added others. */
const firstOf = ({ id, title }: Item) => ({ id, version: 1, title });

export function createServices(
  zorro: Zorro,
  files: ReturnType<typeof openFiles>,
  { find, persist }: Records,
): { artifacts: Artifacts; recordings: Recordings; clips: ClipLibrary } {
  const keep = (draft: ServiceDraft, made: { bytes: Buffer; facts?: Facts }, signal?: AbortSignal) =>
    persist(draft, made, (full) =>
      zorro.harness
        .commit(async (tx) => {
          const saved = await storeOnce(tx, full, "zorro", Date.now());
          // Last, so that stopping while the commit waits or runs still undoes it.
          if (signal?.aborted) throw STOPPED;
          return saved;
        }, zorro.ctx)
        .catch((thrown: unknown) => {
          if (thrown !== STOPPED) throw thrown;
          return fail("Stopped.", 499);
        }),
    );

  /** What a request has already made, wherever the owner has put it since. */
  const madeBy = async (requestId: string): Promise<Item | undefined> => {
    const index = await zorro.harness.snapshot(Index, zorro.ctx);
    const trash = await zorro.harness.snapshot(Trash, zorro.ctx);
    const items: Item[] = [...Object.values(index?.items ?? {}), ...Object.values(trash?.items ?? {})];
    return items.find((item) => item.requestId === requestId);
  };

  /** Why the library would refuse this draft now, by its own rules: the commit is rolled back. */
  const refusal = async (draft: ServiceDraft): Promise<string | undefined> => {
    let error = undefined as string | undefined;
    await zorro.harness
      .commit(async (tx) => {
        const result = await storeOnce(tx, draft, "zorro", Date.now());
        error = "error" in result ? result.error : undefined;
        throw TRIED;
      }, zorro.ctx)
      .catch((thrown: unknown) => {
        if (thrown !== TRIED) throw thrown;
      });
    return error;
  };

  /** Measured from the file as first saved, so a retry says the same as the first time. */
  const recordingOf = async ({ id, title }: Item): Promise<Recording> => {
    const file = (await find(id, "1"))?.chosen?.file;
    const sound = file && soundIn(await files.read(file.blob));
    // Two bytes for each sample.
    const durationMs = sound && Math.round((sound / 2 / SPOKEN_RATE) * 1000);
    return { id, title, mimeType: "audio/wav", ...(durationMs === undefined ? {} : { durationMs }) };
  };

  return {
    artifacts: {
      async readImage(id, version) {
        const chosen = (await find(id, version === undefined ? undefined : String(version)))?.chosen;
        if (chosen?.type !== "image" || !chosen.file) return undefined;
        return {
          bytes: await files.read(chosen.file.blob),
          ext: chosen.ext ?? "png",
          version: chosen.version,
        };
      },

      async saveImage({ title, bytes, ext, requestId }) {
        const request = requested(title, requestId);
        if ("error" in request) return { error: request.error };
        if (ext !== "png") return { error: "Only PNG images can be kept." };
        if (bytes.length > MAX_FILE) return { error: tooBig.error };
        let facts: { width: number; height: number };
        try {
          facts = await checkPng(bytes);
        } catch (error) {
          if (error instanceof Problem) return { error: error.message };
          throw error;
        }
        const saved = await keep({ ...request, type: "image", ext, content: "" }, { bytes, facts });
        return "error" in saved ? { error: saved.error } : firstOf(saved.item);
      },
    },

    recordings: {
      async check({ title, requestId }) {
        const request = requested(title, requestId);
        if ("error" in request) return { error: request.error };
        const made = await madeBy(request.requestId);
        if (made) return recordingOf(made);
        const error = await refusal({ ...request, ...WAV });
        return error === undefined ? undefined : { error };
      },

      async save({ title, bytes, requestId, signal }) {
        const request = requested(title, requestId);
        if ("error" in request) return { error: request.error };
        if (bytes.length > MAX_FILE) return { error: tooBig.error };
        if (!soundIn(bytes)) return { error: "Only complete WAV recordings of speech can be kept." };
        const saved = await keep({ ...request, ...WAV }, { bytes }, signal);
        return "error" in saved ? { error: saved.error } : recordingOf(saved.item);
      },
    },

    clips: {
      async readAudio(id, version) {
        const chosen = (await find(id, version === undefined ? undefined : String(version)))?.chosen;
        const ext = AUDIO.find((known) => known === chosen?.ext);
        if (chosen?.type !== "file" || !chosen.file || !ext) return undefined;
        return { bytes: await files.read(chosen.file.blob), ext, version: chosen.version };
      },

      async saveVideo({ title, bytes, ext, requestId, signal }) {
        const known = storedId(requestId);
        if (typeof known !== "string") return { error: known.error };
        // First of all: a repeated request is answered whatever it brings now.
        const made = await madeBy(known);
        if (made) return firstOf(made);
        const request = requested(title, requestId);
        if ("error" in request) return { error: request.error };
        if (bytes.length > MAX_FILE) return { error: tooBig.error };
        if (ext !== "mp4" || !readMp4(bytes)) return { error: "Only complete MP4 clips can be kept." };
        const saved = await keep({ ...request, ...MP4 }, { bytes }, signal);
        return "error" in saved ? { error: saved.error } : firstOf(saved.item);
      },
    },
  };
}
