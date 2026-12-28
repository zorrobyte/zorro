/** One request to a language model that is answered with JSON. No tools, no retries, and errors never quote the model. */
import { type Api, type AssistantMessage, contentText, type Model, type Models } from "@earendil-works/pi-ai";

/** Characters of serialized input. More than this is a mistake of the caller, not something to pay for. */
const MAX_INPUT = 200_000;
const MAX_OUTPUT_TOKENS = 8_192;

export interface JsonRequest {
  /** Instructions from this code. Nothing the owner, a page or a model wrote belongs here. */
  system: string;
  /** The data, sent as one JSON message. */
  input: unknown;
  /** Milliseconds until the request is given up. */
  timeout: number;
  signal: AbortSignal;
}

export const stopped = () => new DOMException("The model request was stopped.", "AbortError");

/** The JSON value that makes up the whole text, or the whole of one code fence around it. */
export function parseJson(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*)```$/i.exec(trimmed);
  try {
    return JSON.parse(fenced?.[1] ?? trimmed);
  } catch {
    // The parser's own message quotes the text.
    throw new Error("The model did not answer with valid JSON.");
  }
}

function serialize(input: unknown): string {
  let text: string | undefined;
  try {
    text = JSON.stringify(input);
  } catch {
    // Reported below, without the value.
  }
  if (text === undefined) throw new Error("The model input is not JSON.");
  if (text.length > MAX_INPUT) throw new Error("The model input is too long.");
  return text;
}

export async function completeJson(models: Models, model: Model<Api>, request: JsonRequest) {
  const { system, input, timeout, signal } = request;
  const content = serialize(input);
  if (signal.aborted) throw stopped();

  const late = new AbortController();
  const timer = setTimeout(() => late.abort(), timeout);
  const stop = AbortSignal.any([signal, late.signal]);
  // A provider may ignore its signal, so waiting for it ends here in any case.
  const given = Promise.withResolvers<never>();
  stop.addEventListener("abort", () => given.reject(stopped()), { once: true });

  let answer: AssistantMessage | undefined;
  try {
    answer = await Promise.race([
      models.completeSimple(
        model,
        { systemPrompt: system, messages: [{ role: "user", content, timestamp: Date.now() }] },
        {
          maxTokens: Math.min(MAX_OUTPUT_TOKENS, model.maxTokens),
          maxRetries: 0,
          cacheRetention: "none",
          disableContinuation: true,
          identity: { attribution: null },
          signal: stop,
        },
      ),
      given.promise,
    ]);
  } catch {
    // What a provider says can hold the request or a credential. What went wrong is told below.
  } finally {
    clearTimeout(timer);
  }
  if (signal.aborted) throw stopped();
  if (late.signal.aborted) throw new DOMException("The model took too long to answer.", "TimeoutError");
  if (answer?.stopReason !== "stop" || answer.content.some((part) => part.type === "toolCall"))
    throw new Error("The model did not complete its answer.");
  // Text only: any reasoning is dropped here. Blocks are joined as they came, since one value may span several.
  return parseJson(contentText(answer.content, ""));
}
