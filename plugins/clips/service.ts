/**
 * What making clips needs from the library, besides `zorro.services.artifacts`, which reads the pictures. The library
 * plugin registers this as `zorro.services.clips`. Until it does, /clips says that clips cannot be kept and starts none.
 *
 * It is for trusted plugins only: no route and no tool may reach it, and nobody gives a path. Ids and versions are those
 * of the library. An `error` is final and its text is shown to the owner; anything thrown is a fault, which is tried
 * again and shown to nobody. tests/clips.test.ts checks this contract, also against the library once it offers it.
 */

/** Extensions of the uploads that count as narration. They have the library type "file". */
export const AUDIO = ["wav", "mp3", "m4a"] as const;
export type AudioExt = (typeof AUDIO)[number];

export type StoredAudio = { bytes: Buffer; ext: AudioExt; version: number };
export type SavedVideo = { id: string; version: number; title: string };

export interface ClipLibrary {
  /**
   * The exact bytes of a narration file, in its latest version by default. Undefined for an unknown id or version, for
   * one in the trash and for anything that is no audio upload. The bytes are not checked: the caller does that.
   */
  readAudio(id: string, version?: number): Promise<StoredAudio | undefined>;

  /**
   * Keeps a finished clip as a new artifact by Zorro, with the type "file" and the extension "mp4".
   *
   * - The same `requestId` again returns the artifact made the first time and changes nothing, whatever the title and
   *   bytes are now, and also when the owner has renamed it, given it a new version or moved it to the trash.
   *   The version returned is always 1. Request ids are at most 100 characters, and are kept apart from the owner's.
   * - The title follows the library's own rules (`cleanTitle`).
   * - An `error` for bytes that `readMp4` in mp4.ts does not accept, for more than 50 MB (`MAX_FILE`) and for a full
   *   library.
   * - Aborting `signal` before the record is committed leaves nothing behind and gives an `error`.
   */
  saveVideo(video: {
    title: string;
    bytes: Buffer;
    ext: "mp4";
    requestId: string;
    signal?: AbortSignal;
  }): Promise<SavedVideo | { error: string }>;
}

declare module "../../src/plugin.ts" {
  interface Services {
    clips: ClipLibrary;
  }
}
