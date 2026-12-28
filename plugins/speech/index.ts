/** Speech to text and text to speech, by the owner's own Friday voice service. Off until it is configured. */
import { defineTool, type TaskId } from "@earendil-works/pi-durable";
import { num, obj, opt, str } from "@earendil-works/pi-schema";
import { type Plugin, say } from "../../src/plugin.ts";
import { readJson } from "../actions/json.ts";
import { originOf } from "../actions/origin.ts";
import type { Recording } from "../library/service.ts";
import {
  checkPcm,
  connect,
  type Friday,
  MAX_TEXT,
  parseLanguage,
  parseSpeech,
  readBytes,
  readService,
  type Speech,
  SpeechError,
} from "./friday.ts";
import { isWav, MAX_PCM } from "./wav.ts";

const PRIVATE = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "cross-origin-resource-policy": "same-origin",
};
/** JSON can spend six bytes on one character. */
const MAX_BODY = 6 * MAX_TEXT + 1024;
const MAX_TITLE = 150;
const PCM_TYPES = ["application/octet-stream", "audio/pcm"];

/** Minutes and seconds, such as 1:05. Even the shortest sound takes a second. */
function clock(milliseconds: number) {
  const seconds = Math.max(1, Math.round(milliseconds / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

const json = (value: unknown, status = 200) => Response.json(value, { status, headers: PRIVATE });

const plugin: Plugin = (zorro, options) => {
  const { owner } = zorro.config;
  const service = readService(options);
  const shutdown = new AbortController();
  const friday = typeof service === "string" ? undefined : connect(service, shutdown.signal);
  const off = typeof service === "string" ? service : "";

  /** Failures of the service are logged by their fixed sentence, which holds no text, sound or token. */
  const told = (error: unknown): SpeechError => {
    if (!(error instanceof SpeechError)) throw error;
    if (error.status >= 500) zorro.log("speech", error.message);
    return error;
  };
  const route =
    (work: (friday: Friday, request: Request) => Promise<Response>) => async (request: Request) => {
      if (!friday) return json({ error: off }, 503);
      try {
        return await work(friday, request);
      } catch (error) {
        const { message, status } = told(error);
        return json({ error: message }, status);
      }
    };

  /**
   * Speaks a text into the library. The request id belongs to the tool call, so a repeated call finds the recording it
   * already made. The library is asked first: nothing is spoken twice, or when it could not be kept.
   */
  const record = async (title: string, speech: Speech, taskId: TaskId, signal?: AbortSignal) => {
    if (!friday) throw new SpeechError(off, 503);
    const { recordings } = zorro.services;
    if (!recordings) throw new SpeechError("The library is not available to keep a recording.", 503);
    const stopped = signal ? AbortSignal.any([shutdown.signal, signal]) : shutdown.signal;
    const request = { title, requestId: `speech:${taskId}` };
    let result: Recording | { error: string };
    try {
      const known = await recordings.check(request);
      if (known) result = known;
      else {
        const bytes = await friday.speak(speech, stopped);
        result = await recordings.save({ ...request, bytes, signal: stopped });
      }
    } catch (error) {
      if (error instanceof SpeechError) throw error;
      zorro.log("speech", `The library failed: ${String(error)}`);
      result = { error: "" };
    }
    if (!("error" in result)) return result;
    if (stopped.aborted) throw new SpeechError("Stopped.", 499);
    throw new SpeechError(`The recording could not be saved in the library. ${result.error}`.trim(), 500);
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
    execute: async ({ title, ...input }, api, ctx) => {
      try {
        const { attended, source } = await api.commit(
          (tx) => originOf(tx, api.taskId, zorro.main.id, () => undefined),
          ctx,
        );
        if (!attended && source !== "owner")
          throw new SpeechError(`Only a request from ${owner} can make a recording.`, 403);
        const name = title.trim();
        if (!name || name.length > MAX_TITLE)
          throw new SpeechError(`Give a title of at most ${MAX_TITLE} characters.`);
        const saved = await record(name, parseSpeech(input), api.taskId, ctx.abortSignal);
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
    ...(friday && zorro.config.plugins.library !== false ? { extension: { tools: [narrate] } } : {}),
    stop: () => shutdown.abort(),

    routes: {
      "GET /speech/status": async (request) =>
        json(
          friday
            ? { enabled: true, ...(await friday.check(request.signal)) }
            : { enabled: false, ready: false, detail: off },
        ),

      "GET /speech/voices": async (request) =>
        friday
          ? route(async () => json({ enabled: true, ...(await friday.voices(request.signal)) }))(request)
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
};
export default plugin;
