/**
 * The client of the owner's Friday voice service. It only asks fixed paths on the one configured server.
 *
 * What the service says about a failure is dropped: it could repeat the text or the token. Every error from here is a
 * fixed sentence that may be shown and logged.
 */
import { readJson } from "../actions/json.ts";
import { MAX_PCM, soundIn, toWav } from "./wav.ts";

/** What Friday accepts in one request. */
export const MAX_TEXT = 8_000;
/** As much as the library stores in one file, and about 17 minutes of speech. */
export const MAX_WAV = 50 * 1024 * 1024;
const MAX_ANSWER = 1024 * 1024;
const MAX_VOICES = 500;
const CHECK_TIMEOUT = 5_000;
/** The first request loads a model, and without a free GPU the work runs on the CPU. */
const STT_TIMEOUT = 3 * 60_000;
const TTS_TIMEOUT = 4 * 60_000;

export class SpeechError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export type Service = { url: string; token: string };
export type Voice = { id: string; name: string; lang?: string; gender?: string };
export type Speech = { text: string; voice?: string; speed?: number };
export type Transcript = { text: string; language?: string; durationMs?: number };

const LOOPBACK = ["localhost", "127.0.0.1", "[::1]"];

/** The configured service, or why there is none. Throws on settings that can never work. */
export function readService(options: Record<string, unknown>): Service | string {
  const { url, tokenEnv } = options;
  if (url === undefined && tokenEnv === undefined) return "Speech is not set up.";
  if (url === undefined || tokenEnv === undefined)
    return "Speech needs both speech.url and speech.tokenEnv in config.yaml.";
  const server = typeof url === "string" && URL.canParse(url) ? new URL(url) : undefined;
  if (!server || !["http:", "https:"].includes(server.protocol) || server.username || server.password)
    throw new Error("speech.url must be an HTTP or HTTPS URL without credentials.");
  if (server.pathname !== "/" || server.search || server.hash)
    throw new Error("speech.url must name only the server, such as http://127.0.0.1:7740.");
  if (server.protocol === "http:" && !LOOPBACK.includes(server.hostname))
    throw new Error("speech.url must use HTTPS unless the service is on this machine.");
  if (typeof tokenEnv !== "string" || !/^[A-Za-z_]\w*$/.test(tokenEnv))
    throw new Error("speech.tokenEnv must be the name of an environment variable.");
  const token = process.env[tokenEnv]?.trim();
  if (!token) return `Set ${tokenEnv} in secrets.env and restart Zorro.`;
  // fetch would refuse such a token with an error that quotes it.
  if (!/^[\x21-\x7e]+$/.test(token)) return `The token in ${tokenEnv} has characters that cannot be sent.`;
  return { url: server.origin, token };
}

/** The whole body, or undefined as soon as it passes the limit: a declared length is not trusted. */
export async function readBytes(source: Request | Response, limit: number): Promise<Buffer | undefined> {
  if (Number(source.headers.get("content-length") ?? 0) > limit) return undefined;
  const reader = source.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

const malformed = () => new SpeechError("The voice service answered in an unexpected form.", 502);
const textOf = (value: unknown) => (typeof value === "string" ? value : undefined);

async function answerOf(response: Response) {
  const body = await readJson(response, MAX_ANSWER);
  if (!body) throw malformed();
  return body;
}

type Ask = {
  /** How long to wait for the whole answer, in milliseconds. */
  limit: number;
  signal?: AbortSignal;
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array<ArrayBuffer>;
};
export type Friday = ReturnType<typeof connect>;

export function connect({ url, token }: Service, shutdown: AbortSignal) {
  async function ask<T>(
    path: string,
    { limit, signal, ...init }: Ask,
    read: (response: Response) => Promise<T>,
  ): Promise<T> {
    const timeout = AbortSignal.timeout(limit);
    const stopped = signal ? AbortSignal.any([shutdown, signal]) : shutdown;
    let response: Response | undefined;
    try {
      response = await fetch(url + path, {
        ...init,
        headers: { ...init.headers, authorization: `Bearer ${token}`, "accept-encoding": "identity" },
        // A redirect could carry the token or the sound to another server.
        redirect: "manual",
        signal: AbortSignal.any([stopped, timeout]),
      });
      if (response.status === 401 || response.status === 403)
        throw new SpeechError("The voice service refused the token.", 502);
      if (!response.ok)
        throw new SpeechError(`The voice service answered with an error (HTTP ${response.status}).`, 502);
      return await read(response);
    } catch (error) {
      if (stopped.aborted) throw new SpeechError("Stopped.", 499);
      if (timeout.aborted) throw new SpeechError("The voice service did not answer in time.", 504);
      if (error instanceof SpeechError) throw error;
      throw new SpeechError("The voice service could not be reached.", 502);
    } finally {
      await response?.body?.cancel().catch(() => {});
    }
  }

  const voices = (signal?: AbortSignal) =>
    ask("/v1/voices", { limit: CHECK_TIMEOUT, signal }, async (response) => {
      const body = await answerOf(response);
      if (!Array.isArray(body.voices)) throw malformed();
      const list = body.voices.slice(0, MAX_VOICES).flatMap((entry: unknown): Voice[] => {
        const { id, name, lang, gender } = (entry ?? {}) as Record<string, unknown>;
        if (typeof id !== "string" || !VOICE.test(id)) return [];
        return [{ id, name: textOf(name) ?? id, lang: textOf(lang), gender: textOf(gender) }];
      });
      return { voices: list, default: textOf(body.default) };
    });

  return {
    voices,

    /** Whether it can be used now: it answers, takes the token and has real voices. Loads no model. */
    async check(signal?: AbortSignal): Promise<{ ready: boolean; detail: string }> {
      try {
        const engines = await ask("/health", { limit: CHECK_TIMEOUT, signal }, async (response) => {
          const body = await answerOf(response);
          if (body.ok !== true) throw malformed();
          return body.engines;
        });
        // Health needs no token, so the list of voices is what shows that the token is right.
        await voices(signal);
        return engines === "real"
          ? { ready: true, detail: "The voice service is ready." }
          : {
              ready: false,
              detail: "The voice service runs with test engines, which do not speak or listen.",
            };
      } catch (error) {
        if (!(error instanceof SpeechError)) throw error;
        return { ready: false, detail: error.message };
      }
    },

    transcribe: (pcm: Uint8Array, language: string | undefined, signal?: AbortSignal): Promise<Transcript> =>
      ask(
        `/v1/stt${language ? `?language=${encodeURIComponent(language)}` : ""}`,
        {
          method: "POST",
          headers: { "content-type": "audio/wav" },
          body: toWav(pcm),
          limit: STT_TIMEOUT,
          signal,
        },
        async (response) => {
          const { text, language: heard, duration_ms: duration } = await answerOf(response);
          if (typeof text !== "string") throw malformed();
          return {
            text,
            language: textOf(heard),
            durationMs: typeof duration === "number" ? duration : undefined,
          };
        },
      ),

    speak: (speech: Speech, signal?: AbortSignal): Promise<Buffer> =>
      ask(
        "/v1/tts",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...speech, format: "wav" }),
          limit: TTS_TIMEOUT,
          signal,
        },
        async (response) => {
          const wav = await readBytes(response, MAX_WAV);
          if (!wav) throw new SpeechError("The speech is too long. Use a shorter text.", 502);
          const sound = soundIn(wav);
          if (sound === undefined) throw malformed();
          if (!sound) throw new SpeechError("The voice service found nothing to say in that text.", 502);
          return wav;
        },
      ),
  };
}

// ---- What a caller may ask for ----

/** Never a path: Kokoro also takes the name of a file as a voice. */
const VOICE = /^[a-z][a-z0-9_]{0,63}$/i;

export function parseSpeech({ text, voice, speed }: Record<string, unknown>): Speech {
  if (typeof text !== "string" || !text.trim()) throw new SpeechError("Give the text to speak.");
  if (text.length > MAX_TEXT) throw new SpeechError(`The text can be at most ${MAX_TEXT} characters.`, 413);
  if (/[^\P{Cc}\t\n\r]/u.test(text)) throw new SpeechError("The text must be plain text.");
  if (voice !== undefined && (typeof voice !== "string" || !VOICE.test(voice)))
    throw new SpeechError("Choose a voice id from the list of voices.");
  if (speed !== undefined && (typeof speed !== "number" || !(speed >= 0.5 && speed <= 2)))
    throw new SpeechError("The speed must be a number from 0.5 to 2.");
  return {
    text: text.toWellFormed(),
    ...(voice === undefined ? {} : { voice }),
    ...(speed === undefined ? {} : { speed }),
  };
}

/** Browsers say "en-US" where Whisper knows only "en". */
export function parseLanguage(value: string | null): string | undefined {
  if (value === null) return undefined;
  const language = /^([a-z]{2,3})(-[a-z0-9]{2,8})*$/i.exec(value)?.[1];
  if (!language) throw new SpeechError("The language must be a code such as en or en-US.");
  return language.toLowerCase();
}

export function checkPcm(bytes: Buffer | undefined): Buffer {
  if (!bytes) throw new SpeechError(`A recording can be at most ${MAX_PCM} bytes (2 minutes).`, 413);
  if (!bytes.length) throw new SpeechError("The recording is empty.");
  if (bytes.length % 2) throw new SpeechError("The recording must consist of 16-bit samples.");
  return bytes;
}
