/**
 * Requests the owner makes on a page of their own, such as the inbox. What is promised to those pages is written in
 * ../mail/requests.ts. A request made here is recorded like the model's, and approved, checked and run by the same code.
 */
import { createHash, randomUUID } from "node:crypto";
import type { Tx } from "@earendil-works/pi-durable";
import { compile } from "@earendil-works/pi-schema";
import type { Zorro } from "../../src/plugin.ts";
import type { OwnerRequest, OwnerRequests, OwnerRevision, Recorded, Refusal } from "../mail/requests.ts";
import type { AppTool } from "./composio.ts";
import { Policies, policyOf } from "./policy.ts";
import {
  type AppRequest,
  addRequest,
  MAX_PAYLOAD,
  type OwnerKey,
  OwnerKeys,
  Requests,
  statusAt,
  sweep,
} from "./requests.ts";
import { accountKey, judge, Scopes } from "./scopes.ts";
import type { Trace } from "./trace.ts";

/** The owner asked for it directly, so no task is behind it. */
const TRACE: Trace = { principal: "owner", source: "owner", tasks: [], untraced: false };

type Edit = Pick<OwnerRevision, "replaces" | "keep">;

/**
 * Whether arguments are what the catalogue says a tool takes, with none it does not know. Nothing fits a schema that
 * cannot be read.
 */
export function fits(input: unknown, args: unknown): boolean {
  if (typeof input !== "object" || input === null || !("properties" in input)) return false;
  try {
    return compile({ ...input, additionalProperties: false }).check(args);
  } catch {
    return false;
  }
}

export function createOwnerRequests(options: {
  zorro: Zorro;
  userId: string;
  approvalMs: number;
  accountOf: (toolkit: string) => Promise<string | undefined>;
  lookUp: (name: string) => Promise<AppTool>;
  digestOf: (tool: Pick<AppTool, "toolkit" | "slug" | "version">, account: string, payload: string) => string;
}): OwnerRequests {
  const { zorro, userId, approvalMs, accountOf, lookUp, digestOf } = options;
  const { ctx } = zorro;

  type Listed = Readonly<Pick<AppRequest, "id" | "status" | "expiresAt">>;
  const recorded = ({ id, status }: Readonly<OwnerKey>, requests: readonly Listed[]): Recorded => {
    const request = requests.find((entry) => entry.id === id);
    return { id, status: request ? statusAt(request, Date.now()) : status };
  };

  /** What a key made before, if anything. Never asks Composio. */
  const look = async (key: string) => {
    // In this order: a request that is dropped in between has left its last status with the key.
    const requests = (await zorro.harness.snapshot(Requests, ctx))?.requests ?? [];
    const made = await zorro.harness.snapshot(OwnerKeys, key, ctx);
    return made && { contents: made.contents, request: recorded(made, requests) };
  };

  /** The one request an edit takes the place of and the record of its key, or why there is none. */
  const replaced = async (
    tx: Tx,
    requests: AppRequest[],
    { replaces, keep }: Edit,
    { toolkit, slug, account, args }: OwnerRequest,
  ): Promise<{ old: AppRequest; oldKey: OwnerKey } | Refusal> => {
    const [old, ...more] = requests.filter((entry) => entry.key === replaces);
    if (
      !old ||
      more.length ||
      old.toolkit !== toolkit ||
      old.slug !== slug.toUpperCase() ||
      old.account !== account ||
      // Also says that it was made for this user id, and that its arguments are the ones that were asked for.
      old.digest !== digestOf(old, old.account, old.payload)
    )
      return { refused: "other" };
    const before = JSON.parse(old.payload) as Record<string, unknown>;
    if (keep.some((name) => before[name] !== args[name])) return { refused: "other" };
    if (old.status !== "pending") return { refused: "settled" };
    const oldKey = await tx.doc(OwnerKeys, replaces, { id: old.id, contents: "", status: old.status });
    return oldKey.id === old.id ? { old, oldKey } : { refused: "other" };
  };

  /** Records a request that waits for a decision. With `edit`, in place of another that still does. */
  const make = async (asked: OwnerRequest, edit?: Edit): Promise<Recorded | Refusal> => {
    const { key, toolkit, slug, args, account } = asked;
    if (!key) throw new Error("A request needs a key.");
    const payload = JSON.stringify(args);
    if (Buffer.byteLength(payload) > MAX_PAYLOAD) throw new Error("The arguments are too large.");
    // Without an edit this must stay as it is, or the keys stored by earlier versions no longer match.
    const contents = createHash("sha256")
      .update(JSON.stringify([toolkit, slug, account, payload, ...(edit ? [edit.replaces, userId] : [])]))
      .digest("hex");

    // First of all, so that a lost answer can be asked for again whatever has changed since.
    const before = await look(key);
    if (before) return before.contents === contents ? before.request : { refused: "conflict" };

    if ((await accountOf(toolkit)) !== account) return { refused: "stale" };
    const tool = await lookUp(slug);
    if (tool.toolkit !== toolkit || !fits(tool.input, JSON.parse(payload))) return { refused: "schema" };

    const id = randomUUID();
    return zorro.harness.commit(async (tx): Promise<Recorded | Refusal> => {
      const { requests } = await tx.doc(Requests);
      const now = Date.now();
      sweep(requests, now);
      const { mode, text } = judge({
        policy: policyOf((await tx.doc(Policies)).policies, toolkit),
        tool,
        trace: TRACE,
        rules: (await tx.doc(Scopes)).rules,
        now,
        account: accountKey(userId, toolkit, account),
      });
      // The same key may have been submitted twice at once. Then the first request is the answer, not a refusal.
      const known = requests.some((entry) => entry.key === key);
      if (mode === "deny" && !known) return { refused: "denied" };
      const target = edit && !known ? await replaced(tx, requests, edit, asked) : undefined;
      if (target && "refused" in target) return target;
      const made = await tx.doc(OwnerKeys, key, { id, contents, status: "pending" });
      if (made.id !== id)
        return made.contents === contents ? recorded(made, requests) : { refused: "conflict" };
      // In the commit that records what replaces it: when that fails, this is undone as well.
      if (target) {
        const { old, oldKey } = target;
        old.status = "revoked";
        old.updatedAt = now;
        old.error = "You edited it. The edited request took its place.";
        oldKey.status = "revoked";
      }
      // Pending even where the permissions would allow it at once: nothing here ever runs without a decision.
      await addRequest(tx, requests, now, {
        id,
        key,
        slug: tool.slug.toUpperCase(),
        name: tool.name,
        toolkit,
        version: tool.version,
        account,
        payload,
        digest: digestOf(tool, account, payload),
        status: "pending",
        expiresAt: now + approvalMs,
        source: TRACE.source,
        why: text,
      });
      return { id, status: "pending" };
    }, ctx);
  };

  return {
    account: accountOf,
    submit: (request) => make(request),
    revise: ({ replaces, keep, ...request }) => make(request, { replaces, keep }),
    find: async (key) => (await look(key))?.request,
  };
}
