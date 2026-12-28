/** Private podcasts: the owner gives a script, and it is recorded into the library. Nothing is published. */
import { sendPrivateJson as json, readJsonObject } from "../../src/http.ts";
import type { Plugin } from "../../src/plugin.ts";
import { cleanTitle } from "../library/records.ts";
import { MAX_TEXT, parseSpeech, SpeechError } from "../speech/friday.ts";
import type { Narration } from "./narration.ts";
import { createRecorder, type Episode } from "./requests.ts";

/** JSON can spend six bytes on one character. */
const MAX_BODY = 6 * MAX_TEXT + 4096;
/** As for `speech_narrate`. */
const MAX_TITLE = 150;
const REQUEST_ID = /^[A-Za-z0-9][\w.:-]{0,99}$/;

async function readRequest(request: Request): Promise<{ requestId: string; episode: Episode }> {
  const read = await readJsonObject(request, MAX_BODY, { strict: true, signal: request.signal });
  if ("problem" in read) {
    if (read.problem === "aborted") throw new SpeechError("Stopped.", 499);
    if (read.problem === "too-large") throw new SpeechError("That is too large.", 413);
    if (read.problem === "wrong-type") throw new SpeechError("Send the request as application/json.", 415);
    throw new SpeechError("Expected a JSON object.");
  }
  const { requestId, title: wanted, ...speech } = read.body;
  if (typeof requestId !== "string" || !REQUEST_ID.test(requestId))
    throw new SpeechError("Give a request id of at most 100 letters, digits and . _ : - characters.");
  const title = cleanTitle(wanted);
  if (typeof title !== "string" || title.length > MAX_TITLE)
    throw new SpeechError(`Give a title of at most ${MAX_TITLE} characters.`);
  return { requestId, episode: { title, ...parseSpeech(speech) } };
}

const plugin: Plugin = (zorro) => {
  /** The service, or why there is none. Looked up on each use, as the speech plugin loads after this one. */
  const find = (): Narration | string => {
    if (zorro.config.plugins.library === false) return "Recordings need the library plugin, which is off.";
    return zorro.services.narration ?? "Recordings need the speech plugin, which is off.";
  };
  const recorder = createRecorder(zorro, () => {
    const narration = find();
    if (typeof narration === "string") throw new SpeechError(narration, 503);
    return narration;
  });

  return {
    stop: recorder.close,

    routes: {
      "GET /podcasts/status": async (request) => {
        const narration = find();
        if (typeof narration === "string") return json({ ready: false, reason: narration });
        try {
          const { ready, reason } = await narration.ready(request.signal);
          return json({ ready, ...(reason === undefined ? {} : { reason }) });
        } catch {
          if (!request.signal.aborted) zorro.log("podcasts", "The check for speech failed.");
          return json({ ready: false, reason: "Speech could not be checked." });
        }
      },

      "POST /podcasts/record": async (request) => {
        try {
          const { requestId, episode } = await readRequest(request);
          return json({ recording: await recorder.record(requestId, episode, request.signal) });
        } catch (error) {
          const { message, status } =
            error instanceof SpeechError ? error : new SpeechError("The recording could not be made.", 500);
          // Only the status: an unexpected error could quote the script.
          if (status >= 500) zorro.log("podcasts", `A recording failed with status ${status}.`);
          return json({ error: message }, status);
        }
      },
    },
  };
};
export default plugin;
