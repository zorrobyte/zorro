/** What this plugin needs from the speech plugin, which provides `zorro.services.narration`. */
import type { Recording } from "../library/service.ts";

export interface Narration {
  /** Whether a recording can be made now, and otherwise why not. Makes nothing. */
  ready(signal: AbortSignal): Promise<{ ready: boolean; reason?: string }>;
  /**
   * Speaks the text into the library, as `speech_narrate` does. The same `requestId` again returns the recording made
   * the first time. A `SpeechError` has a message that may be shown.
   */
  record(
    input: { title: string; text: string; voice?: string; speed?: number; requestId: string },
    signal: AbortSignal,
  ): Promise<Recording>;
}

declare module "../../src/plugin.ts" {
  interface Services {
    narration: Narration;
  }
}
