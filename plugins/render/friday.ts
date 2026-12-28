/**
 * The job API of friday-media on this machine. Its answers are checked, not trusted, and nothing it says in words goes
 * any further: its errors can hold paths, prompts, traces and addresses.
 */
import { Agent } from "undici";
import { readJson } from "../actions/json.ts";
import type { Settings } from "./settings.ts";

export type JobKind = "image.generate" | "image.edit";
const STATUSES = ["queued", "running", "paused", "done", "failed", "cancelled"] as const;
export type JobStatus = (typeof STATUSES)[number];
export type Job = {
  id: string;
  kind: string;
  status: JobStatus;
  /** Where the job was told to write. It names the render, since each has a path of its own. */
  out?: string;
  /** Where it says it wrote. */
  file?: string;
};
export type JobParams = {
  prompt: string;
  out: string;
  width: number;
  height: number;
  seed: number;
  image?: string;
};
export type Health = { reachable: boolean; comfy?: boolean; paused?: boolean; queued?: number };

/** Friday did not answer, or not usefully. Whether it acted on the request is unknown. */
export class Unavailable extends Error {}
/** There was no connection, so the request cannot have reached Friday. */
export class Unsent extends Unavailable {}
/** Friday answered that it will not do this. */
export class Refused extends Error {}

const ID = /^[\w-]{1,64}$/;
const PATIENCE = 15_000;
const MAX_JOB = 256 * 1024;
const MAX_LIST = 16 * 1024 * 1024;
/** Failures from before a connection exists. A connection that broke later may have carried the request. */
const NO_CONNECTION = ["ECONNREFUSED", "UND_ERR_CONNECT_TIMEOUT"];
/** The 4xx answers that do not rule out that Friday has the job. */
const UNCLEAR = [408, 409];

const LOOPBACK = [
  { address: "127.0.0.1", family: 4 },
  { address: "::1", family: 6 },
];
/** Straight to this machine: past any proxy from the environment, and whatever "localhost" may resolve to. */
const direct = {
  dispatcher: new Agent({
    connect: {
      lookup: (_host, options, callback) =>
        options.all ? callback(null, LOOPBACK) : callback(null, "127.0.0.1", 4),
    },
  }),
};

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
const text = (value: unknown) => (typeof value === "string" ? value : undefined);

function parseJob(value: unknown): Job | undefined {
  const job = record(value);
  const status = STATUSES.find((name) => name === job.status);
  const { id, kind } = job;
  if (!status || typeof id !== "string" || !ID.test(id) || typeof kind !== "string") return undefined;
  return { id, kind, status, out: text(record(job.params).out), file: text(record(job.outputs).file) };
}

export type Friday = ReturnType<typeof createFriday>;

export function createFriday({ url, token }: Settings) {
  const call = async (
    method: string,
    path: string,
    signal: AbortSignal,
    body?: object,
    patience = PATIENCE,
  ) => {
    try {
      return await fetch(new URL(path, url), {
        ...direct,
        method,
        // A redirect could carry the token somewhere else.
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(patience)]),
        headers: {
          authorization: `Bearer ${token}`,
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch (error) {
      signal.throwIfAborted();
      const code = text(record(record(error).cause).code);
      if (code !== undefined && NO_CONNECTION.includes(code))
        throw new Unsent("Friday media is not running.");
      throw new Unavailable("Friday media did not answer.");
    }
  };
  const answerOf = async (response: Response, limit: number) => {
    if (response.status === 401) {
      await response.body?.cancel();
      throw new Unavailable("Friday media did not accept the token.");
    }
    const answer = await readJson(response, limit);
    if (!response.ok || !answer)
      throw new Unavailable(`Friday media gave no usable answer (${response.status}).`);
    return answer;
  };

  return {
    /**
     * Never names a callback: the outcome is always fetched. Throws Unsent or Refused when Friday surely has no such
     * job. After anything else it may have one, now or a little later.
     */
    async submit(kind: JobKind, params: JobParams, signal: AbortSignal): Promise<Job> {
      const response = await call("POST", "/v1/jobs", signal, { kind, params });
      const { status } = response;
      if (status >= 400 && status < 500 && !UNCLEAR.includes(status)) {
        await response.body?.cancel();
        throw new Refused(`Friday media refused the job (${status}).`);
      }
      const job = parseJob((await answerOf(response, MAX_JOB)).job);
      if (!job) throw new Unavailable("Friday media did not say which job it started.");
      return job;
    },

    /** Undefined when Friday does not know the job. */
    async get(id: string, signal: AbortSignal): Promise<Job | undefined> {
      const response = await call("GET", `/v1/jobs/${encodeURIComponent(id)}`, signal);
      if (response.status === 404) {
        await response.body?.cancel();
        return undefined;
      }
      const job = parseJob((await answerOf(response, MAX_JOB)).job);
      if (job?.id !== id) throw new Unavailable("Friday media answered with something else than the job.");
      return job;
    },

    /**
     * The job that writes to `out`, if Friday lists one. Undefined proves nothing: Friday may still be busy taking
     * the job, and it lists only the newest ones.
     */
    async find(out: string, signal: AbortSignal): Promise<Job | undefined> {
      const { jobs } = await answerOf(await call("GET", "/v1/jobs", signal), MAX_LIST);
      if (!Array.isArray(jobs)) throw new Unavailable("Friday media gave no list of jobs.");
      return jobs.map(parseJob).findLast((job) => job?.out === out);
    },

    /** Afterwards the job has ended, or Friday does not know it. */
    async cancel(id: string, signal: AbortSignal): Promise<void> {
      const response = await call("DELETE", `/v1/jobs/${encodeURIComponent(id)}`, signal);
      if (response.status === 404) await response.body?.cancel();
      else await answerOf(response, MAX_JOB);
    },

    async health(signal: AbortSignal): Promise<Health> {
      try {
        const answer = await answerOf(await call("GET", "/health", signal, undefined, 2_000), MAX_JOB);
        const queue = record(answer.queue);
        return {
          reachable: true,
          comfy: record(answer.comfy).ok === true,
          paused: queue.paused === true,
          ...(typeof queue.queued === "number" ? { queued: queue.queued } : {}),
        };
      } catch {
        return { reachable: false };
      }
    },
  };
}
