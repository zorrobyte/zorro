/**
 * What rendering needs from the library: reading a picture to edit and keeping a finished one. The library plugin
 * registers it as `zorro.services.artifacts`; README.md has the code. It is for trusted plugins only: no route and no
 * tool hands it a path or bytes of its own.
 */

export type StoredImage = { bytes: Buffer; ext: string; version: number };
export type SavedImage = { id: string; version: number; title: string };

export interface Artifacts {
  /** An image of the library, its latest version by default. Undefined when there is no such image. */
  readImage(id: string, version?: number): Promise<StoredImage | undefined>;
  /**
   * Keeps an image as a new artifact by Zorro. The same `requestId` again returns the artifact made the first time.
   * An `error` is final, such as a full library; anything thrown is a fault and may be tried again.
   */
  saveImage(image: {
    title: string;
    bytes: Buffer;
    ext: "png";
    requestId: string;
  }): Promise<SavedImage | { error: string }>;
}

declare module "../../src/plugin.ts" {
  interface Services {
    artifacts: Artifacts;
  }
}
