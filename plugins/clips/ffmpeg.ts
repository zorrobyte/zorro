/**
 * Runs the ffmpeg program on this computer, without a shell. It starts in the working folder of one clip and is given
 * only names of files that this plugin put there; it may open files but nothing on the network. What it prints can
 * quote metadata of those files, so it is neither kept nor logged.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Problem } from "../library/images.ts";
import { MAX_FILE } from "../library/records.ts";
import type { Settings } from "./settings.ts";

export const FPS = 30;
export const OUTPUT = "clip.mp4";
/** How far a motion clip zooms, and how much larger its pictures are drawn, so that the zoom stays smooth. */
const ZOOM = 0.12;
export const MOTION_DETAIL = 2;
const MAX_BITRATE = 6_000_000;
/** Above the bitrate of the sound, for what the file format adds. */
const AUDIO_BITS = 160_000;
const QUICK = 15_000;
/** How long a complaint about the program itself is believed. */
const REMEMBER = 30_000;

export type Plan = {
  width: number;
  height: number;
  motion: boolean;
  cards: { file: string; frames: number }[];
  narration?: { file: string; format: string };
};

const executeFile = promisify(execFile);
/** Inputs are read as the format they are known to have, never as a playlist that names other files. */
const input = (format: string, file: string, ...options: string[]) => [
  "-protocol_whitelist",
  "file",
  "-f",
  format,
  ...options,
  "-i",
  file,
];

function chainOf({ width, height, motion }: Plan, { frames }: Plan["cards"][number], index: number): string {
  const color = `[${index}:v]scale=out_color_matrix=bt709:out_range=tv`;
  const end = `setsar=1,settb=1/${FPS},setpts=N[c${index}]`;
  if (!motion) return `${color},format=yuv420p,loop=loop=${frames - 1}:size=1:start=0,${end}`;
  // In on one picture, out on the next.
  const step = `${ZOOM}*on/${frames - 1}`;
  const zoom = index % 2 ? `${1 + ZOOM}-${step}` : `1+${step}`;
  const place = "x=iw/2-iw/zoom/2:y=ih/2-ih/zoom/2";
  return `${color},format=yuv444p,zoompan=z=${zoom}:${place}:d=${frames}:s=${width}x${height}:fps=${FPS},format=yuv420p,${end}`;
}

/** The whole command for a clip. Everything in it is a constant, a number or one of our own file names. */
export function encodeArgs(plan: Plan): string[] {
  const { cards, narration } = plan;
  const seconds = cards.reduce((sum, { frames }) => sum + frames, 0) / FPS;
  const time = seconds.toFixed(3);
  const join = cards.length > 1 ? `concat=n=${cards.length}:v=1:a=0,` : "";
  const graph = [
    ...cards.map((card, index) => chainOf(plan, card, index)),
    `${cards.map((_, index) => `[c${index}]`).join("")}${join}settb=1/${FPS},setpts=N[v]`,
    // As long as the pictures: silence is added, or the rest is cut.
    ...(narration
      ? [
          `[${cards.length}:a:0]aformat=sample_rates=48000:channel_layouts=stereo,apad,atrim=duration=${time}[a]`,
        ]
      : []),
  ];
  // Long clips get fewer bits, so that the file stays within what the library keeps.
  const room = Math.floor((0.9 * MAX_FILE * 8) / seconds) - (narration ? AUDIO_BITS : 0);
  const bitrate = Math.min(MAX_BITRATE, room);
  return [
    ...["-v", "error", "-nostats"],
    ...cards.flatMap(({ file }) => input("image2", file, "-pattern_type", "none", "-framerate", String(FPS))),
    ...(narration ? input(narration.format, narration.file) : []),
    ...["-filter_complex", graph.join(";"), "-map", "[v]", ...(narration ? ["-map", "[a]"] : [])],
    ...["-map_metadata", "-1", "-map_chapters", "-1", "-r", String(FPS)],
    ...["-c:v", "libx264", "-preset", "medium", "-profile:v", "high", "-pix_fmt", "yuv420p"],
    ...["-crf", "20", "-maxrate", String(bitrate), "-bufsize", String(2 * bitrate), "-g", String(2 * FPS)],
    ...["-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv"],
    ...(narration ? ["-c:a", "aac", "-b:a", "128k"] : []),
    ...["-t", time, "-movflags", "+faststart", "-f", "mp4", "-n", OUTPUT],
  ];
}

export type Ffmpeg = ReturnType<typeof createFfmpeg>;

export function createFfmpeg({ program, timeout }: Settings, log: (message: string) => void) {
  /** Resolves to what it printed. Rejects with a Problem, or with the reason of the signal. */
  const run = async (
    args: string[],
    failed: string,
    options: { cwd?: string; signal?: AbortSignal; timeout: number },
  ): Promise<string> => {
    try {
      const { stdout } = await executeFile(program, ["-hide_banner", "-nostdin", ...args], {
        ...options,
        killSignal: "SIGKILL",
        maxBuffer: 1024 * 1024,
        // Zorro's own environment holds keys.
        env: { PATH: process.env.PATH },
      });
      return stdout;
    } catch (error) {
      options.signal?.throwIfAborted();
      const { code, killed } = error as { code?: unknown; killed?: boolean };
      if (typeof code === "string") {
        log(`ffmpeg: ${code}`);
        throw new Problem("ffmpeg could not be started. Check plugins.clips.ffmpeg in config.yaml.");
      }
      if (killed)
        throw new Problem(`ffmpeg took longer than ${options.timeout / 1000} seconds and was stopped.`);
      log(`ffmpeg ended with code ${String(code)}`);
      throw new Problem(failed);
    }
  };

  const inspect = async (): Promise<string | undefined> => {
    try {
      const list = await run(["-encoders"], "The ffmpeg program does not work.", { timeout: QUICK });
      return /^\s*V\S*\s+libx264\s/m.test(list) && /^\s*A\S*\s+aac\s/m.test(list)
        ? undefined
        : "This ffmpeg cannot write H.264 with libx264 and AAC. Use a build that has both.";
    } catch (error) {
      if (error instanceof Problem) return error.message;
      throw error;
    }
  };
  let answer: { at: number; problem: string | undefined } | undefined;
  let asking: Promise<string | undefined> | undefined;

  return {
    /** Why the program cannot be used; undefined when it can. */
    async problem(): Promise<string | undefined> {
      if (answer && (answer.problem === undefined || Date.now() - answer.at < REMEMBER))
        return answer.problem;
      asking ??= inspect().finally(() => {
        asking = undefined;
      });
      const problem = await asking;
      answer = { at: Date.now(), problem };
      return problem;
    },

    encode: (cwd: string, plan: Plan, signal: AbortSignal) =>
      run(encodeArgs(plan), "ffmpeg could not make this clip.", { cwd, signal, timeout }),

    /** Decodes the finished clip from start to end. */
    check: (cwd: string, signal: AbortSignal) =>
      run(
        ["-v", "error", "-nostats", "-xerror", ...input("mov", OUTPUT), "-map", "0", "-f", "null", "-"],
        "What ffmpeg made cannot be played.",
        { cwd, signal, timeout },
      ),
  };
}
