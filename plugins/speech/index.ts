/**
 * Speech to text and text to speech, by the owner's own Friday voice service or by the Mac that Zorro runs on. Off until
 * it is configured.
 */
import { defineTool } from "@earendil-works/pi-durable";
import { num, obj, opt, str } from "@earendil-works/pi-schema";
import { readJson } from "../../src/http.ts";
import { type Plugin, type PluginParts, say, type Zorro } from "../../src/plugin.ts";
import { originOf } from "../actions/origin.ts";
import type { Narration } from "../podcasts/narration.ts";
import {
  checkPcm,
  connect,
  type Friday as Engine,
  MAX_TEXT,
  parseLanguage,
  parseSpeech,
  readBytes,
  readService,
  SpeechError,
} from "./friday.ts";
import { connectMac, readSettings, type System, THIS_SYSTEM } from "./local.ts";
import { isWav, MAX_PCM } from "./wav.ts";

type NarrationInput = Parameters<Narration["record"]>[0];

const PRIVATE = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "cross-origin-resource-policy": "same-origin",
};
/** JSON can spend six bytes on one character. */
const MAX_BODY = 6 * MAX_TEXT + 1024;
const MAX_TITLE = 150;
/** The library takes 100, of which `narration:` needs 10. */
const MAX_REQUEST_ID = 90;
const PCM_TYPES = ["application/octet-stream", "audio/pcm"];

/** Minutes and seconds, such as 1:05. Even the shortest sound takes a second. */
function clock(milliseconds: number) {
  const seconds = Math.max(1, Math.round(milliseconds / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

const json = (value: unknown, status = 200) => Response.json(value, { status, headers: PRIVATE });

/** The configured engine, or why there is none. Friday needs no `enabled`, as before there was a choice. */
function choose(options: Record<string, unknown>, shutdown: AbortSignal, system: System): Engine | string {
  const { engine = "friday", enabled } = options;
  if (engine !== "friday" && engine !== "mac") throw new Error("speech.engine must be friday or mac.");
  if (enabled !== undefined && typeof enabled !== "boolean")
    throw new Error("speech.enabled must be true or false.");
  if (enabled === false) return "Speech is switched off.";
  if (engine === "friday") {
    const service = readService(options);
    return typeof service === "string" ? service : connect(service, shutdown);
  }
  if (!enabled) return "Set speech.enabled to true in config.yaml to use speech on this Mac.";
  const settings = readSettings(options, system);
  return typeof settings === "string" ? settings : connectMac(settings, shutdown, system);
}

export function createSpeech(
  zorro: Zorro,
  options: Record<string, unknown>,
  system: System = THIS_SYSTEM,
): PluginParts {
  const { owner } = zorro.config;
  const shutdown = new AbortController();
  const chosen = choose(options, shutdown.signal, system);
  const engine = typeof chosen === "string" ? undefined : chosen;
  const off = typeof chosen === "string" ? chosen : "";
  /** Says that no other machine is involved. */
  const place = options.engine === "mac" ? { local: true } : {};

  /** Failures of the engine are logged by their fixed sentence, which holds no text, sound or token. */
  const told = (error: unknown): SpeechError => {
    if (!(error instanceof SpeechError)) throw error;
    if (error.status >= 500) zorro.log("speech", error.message);
    return error;
  };
  const route =
    (work: (engine: Engine, request: Request) => Promise<Response>) => async (request: Request) => {
      if (!engine) return json({ error: off }, 503);
      try {
        return await work(engine, request);
      } catch (error) {
        const { message, status } = told(error);
        return json({ error: message }, status);
      }
    };

  /** What a recording needs: an engine to speak it and the library to keep it. */
  const means = () => {
    if (!engine) throw new SpeechError(off, 503);
    const { recordings } = zorro.services;
    if (!recordings) throw new SpeechError("The library is not available to keep a recording.", 503);
    return { engine, recordings };
  };
  /** The answer of the library. A fault is logged and becomes an error without a reason. */
  const answered = <T>(answer: Promise<T>): Promise<T | { error: string }> =>
    answer.catch((error: unknown) => {
      zorro.log("speech", `The library failed: ${String(error)}`);
      return { error: "" };
    });

  /**
   * Speaks a text into the library. A repeated request id finds the recording it already made. The library is asked
   * first: nothing is spoken twice, or when it could not be kept.
   */
  const record = async (
    { title: wanted, ...input }: Omit<NarrationInput, "requestId">,
    requestId: string,
    signal?: AbortSignal,
  ) => {
    const title = wanted.trim();
    if (!title || title.length > MAX_TITLE)
      throw new SpeechError(`Give a title of at most ${MAX_TITLE} characters.`);
    const speech = parseSpeech(input);
    const { engine, recordings } = means();
    const stopped = signal ? AbortSignal.any([shutdown.signal, signal]) : shutdown.signal;
    const request = { title, requestId };
    let result = await answered(recordings.check(request));
    if (!result) {
      const bytes = await engine.speak(speech, stopped);
      result = await answered(recordings.save({ ...request, bytes, signal: stopped }));
    }
    if (!("error" in result)) return result;
    if (stopped.aborted) throw new SpeechError("Stopped.", 499);
    throw new SpeechError(`The recording could not be saved in the library. ${result.error}`.trim(), 500);
  };

  /**
   * For trusted plugins only, which answer for who asked: no tool reaches this. Their request ids get a prefix of their
   * own, so none can ever mean the recording of a tool call, whose ids start with `speech:`.
   */
  const narration: Narration = {
    async ready(signal) {
      try {
        const { engine, recordings } = means();
        // No recording has this id, so the answer is only whether there is room for a new one.
        const refused = await answered(recordings.check({ title: "Recording", requestId: "narration" }));
        if (refused && "error" in refused)
          return { ready: false, reason: refused.error || "The library could not be checked." };
        const { ready, detail } = await engine.check(signal);
        return ready ? { ready } : { ready, reason: detail };
      } catch (error) {
        if (!(error instanceof SpeechError)) throw error;
        return { ready: false, reason: error.message };
      }
    },
    async record({ requestId, ...input }, signal) {
      if (!requestId || requestId.length > MAX_REQUEST_ID)
        throw new SpeechError(`Give a request id of at most ${MAX_REQUEST_ID} characters.`);
      try {
        return await record(input, `narration:${requestId}`, signal);
      } catch (error) {
        throw told(error);
      }
    },
  };

  const narrate = defineTool({
    name: "speech_narrate",
    description: `Read a text aloud and keep the recording in the library, where ${owner} finds it under Podcasts. Only when ${owner} asks for it. Give the exact words to speak as plain text, without Markdown, at most ${MAX_TEXT} characters.`,
    parameters: obj({
      title: str({ description: "Short, descriptive title" }),
      text: str({ description: "The whole text to speak" }),
      voice: opt(str({ description: "A voice id; leave out for the usual voice" })),
      speed: opt(num({ description: "From 0.5 to 2; 1 is normal" })),
    }),
    replay: "safe",
    execute: async (input, api, ctx) => {
      try {
        const { attended, source } = await api.commit(
          (tx) => originOf(tx, api.taskId, zorro.main.id, () => undefined),
          ctx,
        );
        if (!attended && source !== "owner")
          throw new SpeechError(`Only a request from ${owner} can make a recording.`, 403);
        const saved = await record(input, `speech:${api.taskId}`, ctx.abortSignal);
        const length = saved.durationMs === undefined ? "" : `, ${clock(saved.durationMs)} long`;
        return say(
          `Saved the recording ${JSON.stringify(saved.title)} (id ${saved.id}${length}). ${owner} can play it at /gallery?view=podcasts`,
        );
      } catch (error) {
        return { ...say(told(error).message), isError: true };
      }
    },
  });

  return {
    ...(engine && zorro.config.plugins.library !== false ? { extension: { tools: [narrate] } } : {}),
    /** Also when speech is off, to tell why. */
    start() {
      zorro.services.narration = narration;
    },
    stop: () => shutdown.abort(),

    routes: {
      "GET /speech/status": async (request) =>
        json(
          engine
            ? { enabled: true, ...(await engine.check(request.signal)), ...place }
            : { enabled: false, ready: false, detail: off },
        ),

      "GET /speech/voices": async (request) =>
        engine
          ? route(async () => json({ enabled: true, ...(await engine.voices(request.signal)) }))(request)
          : json({ enabled: false, voices: [] }),

      /** The body is the sound itself; the language is in the address. */
      "POST /speech/stt": route(async (client, request) => {
        const type = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
        if (!PCM_TYPES.includes(type))
          throw new SpeechError(`Send raw samples as ${PCM_TYPES.join(" or ")}.`, 415);
        const language = parseLanguage(new URL(request.url).searchParams.get("language"));
        const body = await readBytes(request, MAX_PCM).catch(() => {
          throw new SpeechError("The recording was cut short. Try again.");
        });
        const pcm = checkPcm(body);
        if (isWav(pcm)) throw new SpeechError("Send raw samples, not a WAV file.", 415);
        return json(await client.transcribe(pcm, language, request.signal));
      }),

      "POST /speech/tts": route(async (client, request) => {
        const body = await readJson(request, MAX_BODY);
        if (!body) throw new SpeechError("Expected a JSON object with a text of limited size.");
        const wav = await client.speak(parseSpeech(body), request.signal);
        return new Response(new Uint8Array(wav), {
          headers: { ...PRIVATE, "content-type": "audio/wav", "content-length": String(wav.length) },
        });
      }),
    },
  };
}

const plugin: Plugin = (zorro, options) => createSpeech(zorro, options);
export default plugin;
