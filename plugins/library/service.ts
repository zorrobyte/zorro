/**
 * How other plugins use the library: `zorro.services.artifacts` reads an image and keeps one they made, and
 * `zorro.services.recordings` keeps speech. For trusted plugins only: neither a route nor a tool reaches this, and
 * nobody gives a path. What they keep are ordinary artifacts by Zorro in the same records and files.
 */
import type { Zorro } from "../../src/plugin.ts";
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

/** The parts of a draft that a plugin chooses, checked. */
function requested(wanted: unknown, requestId: unknown): Pick<ServiceDraft, "title" | "requestId"> | Failure {
  const title = cleanTitle(wanted);
  if (typeof title !== "string") return title;
  if (typeof requestId !== "string" || !requestId || requestId.length > MAX_REQUEST_ID)
    return fail("Invalid request id.");
  return { title, requestId: `${SERVICE_REQUEST}${requestId}` };
}

const WAV = { type: "file", ext: "wav", content: "" } as const;
/** Ends a commit that was only made to see its answer. */
const TRIED = new Error("Only tried");

export function createServices(
  zorro: Zorro,
  files: ReturnType<typeof openFiles>,
  { find, persist }: Records,
): { artifacts: Artifacts; recordings: Recordings } {
  const keep = (draft: ServiceDraft, made: { bytes: Buffer; facts?: Facts }, signal?: AbortSignal) =>
    persist(draft, made, async (full) =>
      signal?.aborted
        ? fail("Stopped.", 499)
        : zorro.harness.commit((tx) => storeOnce(tx, full, "zorro", Date.now()), zorro.ctx),
    );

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
        if ("error" in saved) return { error: saved.error };
        // A request always makes the first version, also when a retry finds that the owner has added others.
        return { id: saved.item.id, version: 1, title: saved.item.title };
      },
    },

    recordings: {
      async check({ title, requestId }) {
        const request = requested(title, requestId);
        if ("error" in request) return { error: request.error };
        const index = await zorro.harness.snapshot(Index, zorro.ctx);
        const trash = await zorro.harness.snapshot(Trash, zorro.ctx);
        const items: Item[] = [...Object.values(index?.items ?? {}), ...Object.values(trash?.items ?? {})];
        const made = items.find((item) => item.requestId === request.requestId);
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
  };
}
