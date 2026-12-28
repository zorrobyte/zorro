/**
 * What becomes of an idea: it is offered until it expires, started in the main chat when the owner asks for that, and
 * retired once they say it worked. The chat owns the message and its idempotency. This keeps only which request id
 * stands for which idea, and reads the progress from Pi's own record of that request.
 */
import { defineDoc, type Tx } from "@earendil-works/pi-durable";
import type { PluginParts, Zorro } from "../../src/plugin.ts";
import { readJson, sendJson } from "../actions/json.ts";
import { type Item, isItemId } from "./evidence.ts";
import { isDismissed, refuse, Stream } from "./stream.ts";

/** How long an idea is offered after a review last found it, unless its own deadline comes first. */
export const LIFETIME = 14 * 86_400_000;

export const expiresAt = ({ at, idea }: Pick<Item, "at" | "idea">) =>
  Math.min(at + LIFETIME, idea?.until ?? Number.POSITIVE_INFINITY);

export type Run = {
  /** Counts the times the owner started this idea. Each has a request id of its own. */
  attempt: number;
  request: string;
  /** The exact message. A repeat has to be word for word the same, also after the idea was reworded. */
  text: string;
  startedAt: number;
  /** When the owner said that it worked. Zorro's answer alone never sets this. */
  completedAt?: number;
};

export const Runs = defineDoc<{ runs: Record<string, Run> }>({
  kind: "zorro.ideas",
  version: 1,
  scope: "session",
  initial: () => ({ runs: {} }),
  checkpointWhen: () => true,
});

/** `prepared` was never accepted by the chat. `answered` says that Zorro replied, not that anything was carried out. */
export type RunState = "prepared" | "queued" | "working" | "answered" | "stopped" | "failed";
export type RunView = {
  request: string;
  state: RunState;
  startedAt: number;
  completed: boolean;
  /** Entry id of the owner's message, once it is in the chat. */
  message?: string;
  /** Only while the message still has to be sent. */
  text?: string;
};

/** Whether an idea still belongs in the list. One that was started stays long enough to follow it. */
export function isOffered(item: Pick<Item, "at" | "idea">, run: Readonly<Run> | undefined, now: number) {
  if (run?.completedAt !== undefined) return false;
  return now < Math.max(expiresAt(item), run ? run.startedAt + LIFETIME : 0);
}

/** The offer goes in as a quotation: a model wrote it, so it must not count as the owner's own words later. */
export function startText({ title, text, idea }: Pick<Item, "title" | "text" | "idea">) {
  const includes = (idea?.includes ?? []).map((entry) => `- ${entry}`);
  const offer = [`**${title}**`, "", text, ...(includes.length ? ["", ...includes] : [])]
    .join("\n")
    .split("\n")
    .map((line) => `> ${line}`.trimEnd())
    .join("\n");
  return `Start this idea of yours:\n\n${offer}\n\nTell me what you would do first, and ask before you change or send anything.`;
}

type Submission = Awaited<ReturnType<Tx["submissionByRequest"]>>;
function stateOf(submission: Submission): RunState {
  if (!submission) return "prepared";
  if (submission.status === "queued") return "queued";
  if (submission.status === "placed") return "working";
  if (submission.status === "done") return "answered";
  return submission.reason === "aborted" ? "stopped" : "failed";
}

export function createIdeas(zorro: Zorro, find: (tx: Tx, id: string) => Promise<Item | undefined>) {
  async function look(tx: Tx, run: Readonly<Run>): Promise<RunView> {
    const { request, text, startedAt, completedAt } = run;
    const submission = await tx.submissionByRequest(zorro.main.id, request);
    const state = stateOf(submission);
    return {
      request,
      state,
      startedAt,
      completed: completedAt !== undefined,
      ...(submission?.entry === undefined ? {} : { message: String(submission.entry) }),
      ...(state === "prepared" ? { text } : {}),
    };
  }

  /** The runs of these ideas, with how far each one is now. */
  const views = (ids: readonly string[]): Promise<Record<string, RunView>> =>
    zorro.harness.commit(async (tx) => {
      const { runs } = await tx.doc(Runs);
      const found: Record<string, RunView> = {};
      for (const id of ids) {
        const run = runs[id];
        if (run) found[id] = await look(tx, run);
      }
      return found;
    }, zorro.ctx);

  type Result = { run: RunView } | { error: string; status: number };
  const reply = (result: Result) =>
    "error" in result ? refuse(result.error, result.status) : sendJson(result);

  /**
   * Prepares the message that starts an idea and binds it to a request id. The client then passes both to `/send`.
   * Asking again gives the same request until that one was stopped or failed, so repeats never make a second message.
   */
  const start = (id: string): Promise<Result> =>
    zorro.harness.commit(async (tx): Promise<Result> => {
      const item = await find(tx, id);
      if (item?.kind !== "idea") return { error: "Idea not found.", status: 404 };
      const { runs } = await tx.doc(Runs);
      const last = runs[id];
      const run = last && (await look(tx, last));
      if (run && (run.completed || !["prepared", "stopped", "failed"].includes(run.state))) return { run };
      const now = Date.now();
      const { marks } = await tx.doc(Stream);
      if (now >= expiresAt(item) || isDismissed(item, marks))
        return { error: "This idea is no longer offered.", status: 410 };
      if (run?.state === "prepared") return { run };
      const attempt = (last?.attempt ?? 0) + 1;
      const next: Run = { attempt, request: `idea:${id}:${attempt}`, text: startText(item), startedAt: now };
      runs[id] = next;
      return { run: await look(tx, next) };
    }, zorro.ctx);

  /** The owner's word that an idea worked retires it. Only possible after Zorro has answered. */
  const complete = (id: string, completed: boolean): Promise<Result> =>
    zorro.harness.commit(async (tx): Promise<Result> => {
      const run = (await tx.doc(Runs)).runs[id];
      if (!run) return { error: "This idea was not started.", status: 404 };
      if ((await look(tx, run)).state !== "answered")
        return { error: "Zorro has not finished with this idea.", status: 409 };
      if (completed) run.completedAt ??= Date.now();
      else delete run.completedAt;
      return { run: await look(tx, run) };
    }, zorro.ctx);

  const routes: NonNullable<PluginParts["routes"]> = {
    "GET /intelligence/idea/run": async (request) => {
      const id = new URL(request.url).searchParams.get("id");
      if (!isItemId(id)) return refuse("Invalid item ID.");
      return sendJson({ run: (await views([id]))[id] ?? null });
    },
    "POST /intelligence/idea/start": async (request) => {
      const id = (await readJson(request, 1000))?.id;
      if (!isItemId(id)) return refuse("Invalid request.");
      if (!zorro.services.threads) return refuse("Turn on the chat plugin to start an idea.", 409);
      return reply(await start(id));
    },
    "POST /intelligence/idea/complete": async (request) => {
      const body = await readJson(request, 1000);
      const id = body?.id;
      const completed = body?.completed;
      if (!isItemId(id) || typeof completed !== "boolean") return refuse("Invalid request.");
      return reply(await complete(id, completed));
    },
  };
  return { views, routes };
}
