/** The owner's settings. Anything missing or wrong leaves clips off, with the reason. */
import { isAbsolute } from "node:path";

export type Settings = { program: string; timeout: number };

export function readSettings(options: Record<string, unknown>): Settings | { problem: string } {
  if (options.enabled !== true)
    return { problem: "Making clips is switched off. Set plugins.clips.enabled to true in config.yaml." };
  const { ffmpeg, timeoutSeconds = 600 } = options;
  if (typeof ffmpeg !== "string" || !isAbsolute(ffmpeg) || ffmpeg.includes("\0"))
    return { problem: "plugins.clips.ffmpeg must be the absolute path of the ffmpeg program." };
  if (
    typeof timeoutSeconds !== "number" ||
    !Number.isInteger(timeoutSeconds) ||
    timeoutSeconds < 1 ||
    timeoutSeconds > 3600
  )
    return { problem: "plugins.clips.timeoutSeconds must be a whole number from 1 to 3600." };
  return { program: ffmpeg, timeout: timeoutSeconds * 1000 };
}
