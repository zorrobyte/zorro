/** Requests to connected apps that need a decision: what is stored, and how one is made, run and settled. */
import { createHash, randomUUID } from "node:crypto";
import { defineDoc, defineDocFamily, type ToolExecutionApi, type Tx } from "@earendil-works/pi-durable";
import type { Zorro } from "../../src/plugin.ts";
import { createWorker } from "../actions/approvals.ts";
import { Schedule } from "../schedule/state.ts";
import type { AppTool, Outcome } from "./composio.ts";
import { createFollowUps, originFrom, type RequestOrigin, sameAsker, type Tell } from "./followup.ts";
import { Policies, policyOf } from "./policy.ts";
import { accountKey, grantFor, isOpen, judge, noteDecision, type ScopeDecision, Scopes } from "./scopes.ts";
import { proposers, type TaskRef, type Trace, traceOf, versionOf } from "./trace.ts";

/** `revoked`: the owner changed what applies to it before the request ran. */
export type Status =
  "pending" | "approved" | "running" | "denied" | "expired" | "revoked" | Outcome["status"];
/** The optional fields are missing on requests saved by earlier versions. */
export type AppRequest = {
  id: string;
  slug: string;
  name: string;
  toolkit: string;
  version: string;
  /** The connected account it was proposed for; empty for an app without sign-in. */
  account: string;
  /** The arguments as JSON text: what the owner sees is what is sent. */
  payload: string;
  digest: string;
  status: Status;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
  result?: string;
  error?: string;
  /** What led to it: the source of the message, and why it was not simply done. */
  source?: string;
  why?: string;
  /** The attempt of a scheduled task that made it, when that was all the run was about. */
  task?: TaskRef;
  /** Every task it traces back to. A change to the rules of one withdraws it. */
  tasks?: string[];
  untraced?: boolean;
  /** Who asked, and so who hears how it ended once the owner approved it. Missing when the owner made it on a page. */
  origin?: RequestOrigin;
  /** The permission for this exact request that approved it, in place of a decision of its own. */
  grantId?: string;
  /** Only when the owner made it on a page of their own: the key chosen there. The model is never told of these. */
  key?: string;
};

export const Requests = defineDoc<{ requests: AppRequest[] }>({
  kind: "zorro.connections",
  version: 1,
  scope: "session",
  initial: () => ({ requests: [] }),
  checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 64,
});

/** What a key of the owner's stands for. `status` is the last one, and counts once the request itself is dropped. */
export type OwnerKey = { id: string; contents: string; status: Status };

/** One small record for each key. It is never dropped, so that a key can never make a second request. */
export const OwnerKeys = defineDocFamily<OwnerKey, OwnerKey>({
  kind: "zorro.connections.owner-key",
  version: 1,
  scope: "session",
  family: true,
  initial: (first) => first,
  checkpointWhen: () => true,
});

/** The request a tool call already made, so a replayed call does not make another. */
const Proposed = defineDoc<{ id?: string }>({
  kind: "zorro.connections.proposed",
  version: 1,
  scope: "task",
  initial: () => ({}),
  checkpointWhen: () => false,
});

const KEPT = 200;
/** The most bytes of arguments a request may have. */
export const MAX_PAYLOAD = 64 * 1024;
const interrupted = "The outcome is unknown. Check the app before asking again.";
export const refused = "The owner's permissions at /connections do not allow this. Do not try another way.";
/** Pi result details for an authorized immediate read, independent of the app's data or error text. */
export const IMMEDIATE_READ = "zorro.connections.immediate-read";

export const clip = (text: string, limit: number) =>
  text.length > limit ? `${text.slice(0, limit)}\n[cut: ${text.length - limit} more characters]` : text;

/** A request and an approval that has not started yet both lapse at `expiresAt`. */
export function statusAt(
  { status, expiresAt }: Readonly<Pick<AppRequest, "status" | "expiresAt">>,
  now: number,
): Status {
  return (status === "pending" || status === "approved") && expiresAt <= now ? "expired" : status;
}

export function sweep(requests: AppRequest[], now: number) {
  for (const request of requests) {
    if (statusAt(request, now) === request.status) continue;
    request.status = "expired";
    request.updatedAt = now;
  }
}

/** Withdraws what has not started and is covered. What was asked under old rules is asked again under the new ones. */
export function withdraw(requests: AppRequest[], now: number, covers: (request: AppRequest) => boolean) {
  sweep(requests, now);
  let count = 0;
  for (const request of requests) {
    if (!["pending", "approved"].includes(request.status) || !covers(request)) continue;
    request.status = "revoked";
    request.updatedAt = now;
    count++;
  }
  return count;
}

/** Records a request, in place of the oldest settled one when the list is full. Sweep the list first. */
export async function addRequest(
  tx: Tx,
  requests: AppRequest[],
  now: number,
  made: Omit<AppRequest, "createdAt" | "updatedAt">,
): Promise<AppRequest> {
  if (requests.length >= KEPT) {
    const settled = requests.findIndex(
      (entry) => !["approved", "running"].includes(entry.status) && entry.expiresAt <= now,
    );
    const dropped = settled < 0 ? undefined : requests[settled];
    if (!dropped) throw new Error("Too many recent requests. Wait before asking for more.");
    const { id, key, status } = dropped;
    if (key !== undefined) (await tx.doc(OwnerKeys, key, { id, contents: "", status })).status = status;
    requests.splice(settled, 1);
  }
  const request: AppRequest = { ...made, createdAt: now, updatedAt: now };
  requests.push(request);
  return request;
}

export type Answer = { run: true } | { refused: string } | { id: string; status: Status };

export function createRequests(options: {
  zorro: Zorro;
  userId: string;
  approvalMs: number;
  signal: AbortSignal;
  resolve: (name: string, signal: AbortSignal) => Promise<{ tool: AppTool; account: string }>;
  execute: (request: AppRequest, args: Record<string, unknown>, signal: AbortSignal) => Promise<Outcome>;
  /** An error as text for people, the model and the log. */
  safe: (error: unknown) => string;
}) {
  const { zorro, userId, approvalMs, signal, resolve, execute, safe } = options;
  const { ctx } = zorro;
  const followUp = createFollowUps({ zorro, signal, safe });

  const problemOf = ({ status, error }: Exclude<Outcome, { status: "succeeded" }>) =>
    status === "uncertain" ? `${interrupted} ${safe(error)}` : safe(error);

  /** Ties an approval to one user id, app, account, tool version and payload. */
  const digestOf = (tool: Pick<AppTool, "toolkit" | "slug" | "version">, account: string, payload: string) =>
    createHash("sha256")
      .update(JSON.stringify([userId, tool.toolkit, tool.slug.toUpperCase(), tool.version, account, payload]))
      .digest("hex");

  const claim = () =>
    zorro.harness.commit(async (tx) => {
      const { requests } = await tx.doc(Requests);
      const now = Date.now();
      sweep(requests, now);
      const request = requests.find((entry) => entry.status === "approved");
      if (!request) return undefined;
      request.status = "running";
      request.updatedAt = now;
      // Copied all the way down: what belongs to a commit can no longer be read once it has ended.
      return {
        ...request,
        ...(request.tasks ? { tasks: [...request.tasks] } : {}),
        ...(request.task ? { task: { ...request.task } } : {}),
        ...(request.origin ? { origin: { ...request.origin } } : {}),
      };
    }, ctx);

  /** Why an approved request may not run after all. The rules may have changed since. */
  const obstacle = async (request: AppRequest, tool: AppTool, account: string) => {
    const [policies, scopes, schedule] = await Promise.all([
      zorro.harness.snapshot(Policies, ctx),
      zorro.harness.snapshot(Scopes, ctx),
      zorro.harness.snapshot(Schedule, ctx),
    ]);
    const now = Date.now();
    const trace: Trace = {
      principal: "owner",
      source: request.source ?? "",
      tasks: (request.tasks ?? []).map((id) => ({ id, title: id })),
      untraced: request.untraced === true,
    };
    const { mode } = judge({
      policy: policyOf(policies?.policies, tool.toolkit),
      tool,
      trace,
      rules: scopes?.rules ?? [],
      now,
      account: accountKey(userId, tool.toolkit, account),
    });
    if (mode === "deny") return refused;
    if (request.grantId === undefined) return undefined;
    const grant = scopes?.grants.find(({ id }) => id === request.grantId);
    const jobs = schedule?.jobs ?? {};
    const job = grant && Object.hasOwn(jobs, grant.task) ? jobs[grant.task] : undefined;
    return grant && isOpen(grant, now) && job && versionOf(job) === grant.version
      ? undefined
      : "The permission for this exact request no longer applies. Ask again.";
  };

  const perform = async (request: AppRequest): Promise<Outcome> => {
    try {
      const { tool, account } = await resolve(request.slug, signal);
      if (digestOf(tool, account, request.payload) !== request.digest)
        return { status: "failed", error: "The account or the tool changed after the request. Ask again." };
      const error = await obstacle(request, tool, account);
      if (error) return { status: "failed", error };
    } catch (error) {
      return { status: "failed", error: safe(error) };
    }
    try {
      return await execute(request, JSON.parse(request.payload) as Record<string, unknown>, signal);
    } catch (error) {
      return { status: "uncertain", error: safe(error) };
    }
  };

  /** Records how requests ended. After an unknown outcome nothing may repeat one without asking again. */
  const settle = (ended: (request: AppRequest) => Outcome | undefined, tell?: Tell) =>
    zorro.harness.commit(async (tx) => {
      const { requests } = await tx.doc(Requests);
      const now = Date.now();
      for (const record of requests) {
        const outcome = record.status === "running" ? ended(record) : undefined;
        if (!outcome) continue;
        record.status = outcome.status;
        record.updatedAt = now;
        if (outcome.status === "succeeded") record.result = clip(JSON.stringify(outcome.data), 4_000);
        else record.error = problemOf(outcome).trim();
        await tell?.(tx, outcome.status);
        if (outcome.status !== "uncertain" || record.grantId === undefined) continue;
        const grant = (await tx.doc(Scopes)).grants.find(({ id }) => id === record.grantId);
        if (!grant || grant.closedAt !== undefined) continue;
        grant.closedAt = now;
        grant.closed = "uncertain";
      }
    }, ctx);

  const { kick, idle } = createWorker({
    signal,
    claim,
    run: async (request) => {
      const outcome = await perform(request);
      await settle(({ id }) => (id === request.id ? outcome : undefined), await followUp(request));
    },
    failed: (error) => zorro.log("connections", safe(error)),
  });

  /**
   * Decides on a call by the model, in one commit with what it records: run it now, refuse it, or make a request. A
   * replayed call gets the request it already made.
   */
  const authorize = async (
    tool: AppTool,
    account: string,
    payload: string,
    api: ToolExecutionApi,
  ): Promise<Answer> => {
    const proposed = await proposers(zorro);
    const answer = await api.commit(async (tx): Promise<Answer> => {
      const trace = await traceOf(tx, api.taskId, zorro.main.id, proposed);
      const receipt = await tx.doc(Proposed, api.taskId);
      const { requests } = await tx.doc(Requests);
      const now = Date.now();
      sweep(requests, now);
      const known = (request: AppRequest) => {
        receipt.id = request.id;
        return { id: request.id, status: request.status };
      };
      if (receipt.id) {
        const made = requests.find(({ id }) => id === receipt.id);
        if (!made) throw new Error("The recorded request is no longer kept.");
        return known(made);
      }

      const scopes = await tx.doc(Scopes);
      const slug = tool.slug.toUpperCase();
      const { toolkit, version } = tool;
      // Here and not before the commit: the owner may change the permissions while the tool is looked up.
      const why = judge({
        policy: policyOf((await tx.doc(Policies)).policies, toolkit),
        tool,
        trace,
        rules: scopes.rules,
        now,
        account: accountKey(userId, toolkit, account),
      });
      const [task] = trace.tasks;
      const note = (
        outcome: ScopeDecision["outcome"],
        request?: string,
        by: Pick<ScopeDecision, "source" | "why"> = { source: why.source, why: why.text },
      ) => {
        if (!task && why.source !== "trace") return;
        noteDecision(scopes, {
          at: now,
          task: task?.id ?? "",
          title: trace.tasks.map(({ title }) => title).join(", "),
          toolkit,
          tool: slug,
          outcome,
          ...by,
          ...(request === undefined ? {} : { request }),
        });
      };
      if (why.mode === "deny") {
        note("refused");
        return { refused: `${refused} ${why.text}.` };
      }
      if (why.mode === "allow") {
        note("allowed");
        return { run: true };
      }

      const { current } = trace;
      const digest = digestOf(tool, account, payload);
      const grant = grantFor(scopes.grants, current, digest, now);
      const origin = originFrom(trace);
      /** A retry may lose the source of its message, so for an attempt of a task the occurrence decides instead. */
      const sameOrigin = ({ task: by, tasks = [], source, untraced = false, origin: asker }: AppRequest) =>
        current
          ? by?.id === current.id && by.version === current.version && by.run === current.run
          : by === undefined &&
            sameAsker(asker, origin) &&
            source === trace.source &&
            untraced === trace.untraced &&
            tasks.length === trace.tasks.length &&
            trace.tasks.every(({ id }) => tasks.includes(id));
      // A request the owner made themselves stays apart, or the model would learn of it.
      const before = requests.filter(
        (entry) => entry.digest === digest && entry.key === undefined && sameOrigin(entry),
      );
      // One for each occurrence: a retry or a second call gets the request it made before, so nothing is sent twice.
      const existing = (grant && before[0]) ?? before.find(({ status }) => status === "pending");
      if (existing) {
        note("asked", existing.id);
        return known(existing);
      }
      const fresh = grant && grant.lastRun !== current?.run && grant.uses < grant.maxUses;
      const granted = fresh ? grant : undefined;
      const request = await addRequest(tx, requests, now, {
        id: randomUUID(),
        slug,
        name: tool.name,
        toolkit,
        version,
        account,
        payload,
        digest,
        status: granted ? "approved" : "pending",
        expiresAt: Math.min(now + approvalMs, granted?.expiresAt ?? Number.POSITIVE_INFINITY),
        source: trace.source,
        why: why.text,
        ...(current ? { task: { ...current } } : {}),
        ...(trace.tasks.length ? { tasks: trace.tasks.map(({ id }) => id) } : {}),
        ...(trace.untraced ? { untraced: true } : {}),
        ...(origin ? { origin } : {}),
        ...(granted ? { grantId: granted.id } : {}),
      });
      if (granted && current) {
        granted.uses++;
        granted.lastRun = current.run;
        granted.lastUsedAt = now;
        note("granted", request.id, {
          source: "grant",
          why: "You allowed exactly this request for the task",
        });
      } else note("asked", request.id);
      return known(request);
    }, ctx);
    if ("status" in answer && answer.status === "approved") kick();
    return answer;
  };

  /** Newest first. */
  const history = async () => {
    const now = Date.now();
    const requests = (await zorro.harness.snapshot(Requests, ctx))?.requests ?? [];
    return requests.map((request) => ({ ...request, status: statusAt(request, now) })).reverse();
  };

  return {
    authorize,
    digestOf,
    history,
    idle,
    kick,
    problemOf,
    /** Oldest first. */
    waiting: async () => (await history()).filter(({ status }) => status === "pending").reverse(),
    /** What was running when Zorro stopped may or may not have happened. No chat is told of it at a start. */
    recover: () => settle(() => ({ status: "uncertain", error: "" })),
  };
}
