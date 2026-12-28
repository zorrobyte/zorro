/**
 * Speech on the Mac that Zorro runs on, as an alternative to Friday. `say` speaks into a file, and transcribe.py listens
 * with a copy of Whisper that is already here. Nothing goes over the network, is played aloud or opens the microphone.
 *
 * As with Friday, every error from here is a fixed sentence that may be shown and logged. What the programs print about
 * a failure is dropped: it could repeat the text.
 */
import { spawn } from "node:child_process";
import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Friday, MAX_WAV, SpeechError, type Voice } from "./friday.ts";
import { HEARD_RATE, SPOKEN_RATE, soundIn } from "./wav.ts";

const SCRIPT = fileURLToPath(new URL("./transcribe.py", import.meta.url));
const MAX_ANSWER = 1024 * 1024;
const MAX_VOICES = 500;
/** Each transcription loads the model anew, about 1.6 GB, so only a few things may run at once. */
const MAX_JOBS = 2;
const CHECK_TIMEOUT = 5_000;
const STT_TIMEOUT = 3 * 60_000;
const TTS_TIMEOUT = 4 * 60_000;
/** How often the size of the growing sound file is looked at. */
const WATCH = 200;
/** Words a minute that count as a speed of 1. */
const NORMAL_RATE = 175;

/** What tells whisper-large-v3-turbo from the other sizes. */
const TURBO = { n_mels: 128, n_vocab: 51_866, n_audio_layer: 32, n_text_layer: 4 };
const WEIGHTS = ["weights.safetensors", "weights.npz"];

/** The tests replace it. It is not a setting, so that config.yaml cannot name another program. */
export type System = { platform: NodeJS.Platform; say: string };
export const THIS_SYSTEM: System = { platform: process.platform, say: "/usr/bin/say" };

export type Settings = { python: string; model: string };

/** The settings, or why there is no speech. Throws on settings that can never work. */
export function readSettings(options: Record<string, unknown>, { platform }: System): Settings | string {
  const { python, model } = options;
  for (const [name, path] of Object.entries({ python, model }))
    if (path !== undefined && (typeof path !== "string" || !isAbsolute(path) || path.includes("\0")))
      throw new Error(`speech.${name} must be an absolute path.`);
  if (platform !== "darwin") return "Speech with the engine mac needs macOS.";
  if (python === undefined || model === undefined)
    return "Speech on this Mac needs both speech.python and speech.model in config.yaml.";
  return { python: python as string, model: model as string };
}

const unready = (message: string) => new SpeechError(message, 503);
const tooLong = () => new SpeechError("The speech is too long. Use a shorter text.", 502);

/** Checked before each use, because the folder can be on a disk that comes and goes. */
function checkSettings({ python, model }: Settings) {
  try {
    accessSync(python, constants.X_OK);
    if (!statSync(python).isFile()) throw new Error("A folder");
  } catch {
    throw unready("The program in speech.python cannot be run.");
  }
  let fits = false;
  try {
    const config = JSON.parse(readFileSync(join(model, "config.json"), "utf8"));
    fits =
      Object.entries(TURBO).every(([name, value]) => config[name] === value) &&
      WEIGHTS.some((name) => (statSync(join(model, name), { throwIfNoEntry: false })?.size ?? 0) > 0);
  } catch {
    // Not there, or not a model.
  }
  if (!fits) throw unready("The folder in speech.model has no complete whisper-large-v3-turbo for MLX.");
}

/** Nothing else is inherited, because Zorro's own environment holds the keys of every connector. */
const environment = () => ({
  PATH: "/usr/bin:/bin",
  HOME: homedir(),
  TMPDIR: tmpdir(),
  LANG: "en_US.UTF-8",
  HF_HUB_OFFLINE: "1",
  HF_HUB_DISABLE_TELEMETRY: "1",
  TRANSFORMERS_OFFLINE: "1",
});

/** Runs a program without a shell and gives what it prints. When this returns or throws, the program has ended. */
async function run(
  file: string,
  args: string[],
  signal: AbortSignal,
  input: string | Uint8Array = "",
): Promise<Buffer> {
  signal.throwIfAborted();
  const child = spawn(file, args, {
    cwd: "/",
    env: environment(),
    stdio: ["pipe", "pipe", "ignore"],
    signal,
    killSignal: "SIGKILL",
  });
  const chunks: Buffer[] = [];
  let size = 0;
  const code = await new Promise<number | null>((resolve) => {
    child.once("close", resolve);
    // Without a process there is nothing to wait for. Otherwise this is the abort, and "close" follows.
    child.on("error", () => {
      if (child.pid === undefined) resolve(null);
    });
    // A program that ends early does not read its input.
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
    child.stdout?.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_ANSWER) child.kill("SIGKILL");
      else chunks.push(chunk);
    });
  });
  if (signal.aborted || code !== 0 || size > MAX_ANSWER) throw new Error("The program failed");
  return Buffer.concat(chunks);
}

/** `say` obeys commands such as [[rate 300]] in a text. With the brackets apart it reads them as text. */
const withoutCommands = (text: string) => text.replace(/\[(?=\[)/g, "[ ").replace(/\](?=\])/g, "] ");

/**
 * The voices in the output of `say -v ?`, with lines such as "Eddy (English (US)) en_US    # Hello!". A name can have
 * spaces and brackets, so the id is made from the name and the language.
 */
export function parseVoices(output: string): Voice[] {
  const voices = new Map<string, Voice>();
  for (const line of output.split("\n")) {
    const [, name, language, region] = /^(\S.*?)\s+([a-z]{2,3})[_-]([A-Za-z0-9]+)\S*\s+#/.exec(line) ?? [];
    if (!name || !language || !region) continue;
    const id = `${name}_${language}_${region}`
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_");
    // The form that parseSpeech accepts.
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(id) || voices.has(id)) continue;
    voices.set(id, { id, name, lang: `${language}-${region}` });
    if (voices.size === MAX_VOICES) break;
  }
  return [...voices.values()];
}

/** The same calls as the client of Friday. */
export function connectMac(settings: Settings, shutdown: AbortSignal, { say }: System): Friday {
  let jobs = 0;

  async function bounded<T>(
    limit: number,
    signal: AbortSignal | undefined,
    work: (stop: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const timeout = AbortSignal.timeout(limit);
    const stopped = signal ? AbortSignal.any([shutdown, signal]) : shutdown;
    try {
      return await work(AbortSignal.any([stopped, timeout]));
    } catch (error) {
      if (stopped.aborted) throw new SpeechError("Stopped.", 499);
      if (timeout.aborted) throw new SpeechError("Speech on this Mac took too long.", 504);
      if (error instanceof SpeechError) throw error;
      throw new SpeechError("Speech on this Mac failed.", 502);
    }
  }

  const job: typeof bounded = async (limit, signal, work) => {
    if (jobs >= MAX_JOBS)
      throw new SpeechError("This Mac is busy with other speech. Try again in a moment.", 429);
    jobs++;
    try {
      return await bounded(limit, signal, work);
    } finally {
      jobs--;
    }
  };

  const list = async (stop: AbortSignal) => parseVoices((await run(say, ["-v", "?"], stop)).toString());

  /** One run of transcribe.py, which answers with one JSON object. */
  async function ask(args: string[], stop: AbortSignal, pcm?: Uint8Array): Promise<Record<string, unknown>> {
    checkSettings(settings);
    const output = await run(settings.python, ["-I", "-B", SCRIPT, ...args], stop, pcm);
    const answer = JSON.parse(output.toString("utf8"));
    if (answer.error === "packages")
      throw unready("The Python in speech.python needs the packages mlx_whisper and numpy.");
    if (answer.error === "model") throw unready("The model in speech.model could not be used.");
    if (answer.error === "language") throw new SpeechError("The model does not know that language.");
    return answer;
  }

  return {
    voices: (signal) =>
      bounded(CHECK_TIMEOUT, signal, async (stop) => ({ voices: await list(stop), default: undefined })),

    /** Loads no model, so it does not show that speech works. */
    async check(signal) {
      try {
        await bounded(CHECK_TIMEOUT, signal, async (stop) => {
          const [voices, answer] = await Promise.all([list(stop), ask(["--check"], stop)]);
          if (!voices.length) throw unready("This Mac has no voices.");
          if (answer.ready !== true) throw new Error("Unexpected answer");
        });
        return { ready: true, detail: "Speech runs on this Mac only. Nothing is sent anywhere." };
      } catch (error) {
        if (!(error instanceof SpeechError)) throw error;
        return { ready: false, detail: error.message };
      }
    },

    transcribe: (pcm, language, signal) =>
      job(STT_TIMEOUT, signal, async (stop) => {
        const answer = await ask([settings.model, language ?? "auto"], stop, pcm);
        if (typeof answer.text !== "string") throw new Error("Unexpected answer");
        return {
          text: answer.text,
          language: typeof answer.language === "string" ? answer.language : undefined,
          durationMs: Math.round((pcm.length / 2 / HEARD_RATE) * 1000),
        };
      }),

    speak: ({ text, voice, speed }, signal) =>
      job(TTS_TIMEOUT, signal, async (stop) => {
        const options: string[] = [];
        if (voice !== undefined) {
          // Only a name that `say` itself listed is passed on.
          const known = (await list(stop)).find(({ id }) => id === voice);
          if (!known)
            throw new SpeechError("That voice is not on this Mac. Choose one from the list of voices.");
          options.push("-v", known.name);
        }
        if (speed !== undefined && speed !== 1) options.push("-r", String(Math.round(NORMAL_RATE * speed)));

        // `say` can only write a sound to a file. mkdtemp makes a folder that no other user can open.
        const folder = await mkdtemp(join(tmpdir(), "zorro-speech-"));
        const file = join(folder, "speech.wav");
        const full = new AbortController();
        const check = async () => {
          if ((await stat(file)).size > MAX_WAV) full.abort();
        };
        // There is no file yet at first.
        const watch = setInterval(() => check().catch(() => {}), WATCH);
        try {
          const format = ["--file-format=WAVE", `--data-format=LEI16@${SPOKEN_RATE}`];
          const args = [...options, "-o", file, ...format, "-f", "-"];
          await run(say, args, AbortSignal.any([stop, full.signal]), withoutCommands(text));
          await check();
          if (full.signal.aborted) throw tooLong();
          const wav = await readFile(file, { signal: stop });
          const sound = soundIn(wav);
          if (sound === undefined) throw new Error("Unexpected sound");
          if (!sound) throw new SpeechError("There was nothing to say in that text.", 502);
          return wav;
        } catch (error) {
          throw full.signal.aborted ? tooLong() : error;
        } finally {
          clearInterval(watch);
          await rm(folder, { recursive: true, force: true });
        }
      }),
  };
}
