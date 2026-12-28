/** The owner's side of task rules: what applies to a task and why, and the routes that change it. */
import { randomUUID } from "node:crypto";
import type { PluginParts, Zorro } from "../../src/plugin.ts";
import { sendJson as json, readJson } from "../actions/json.ts";
import { isMode, type Mode } from "../actions/state.ts";
import { type Job, Schedule } from "../schedule/state.ts";
import type { AppConnection, AppTool } from "./composio.ts";
import { isReadOnly, Policies, policyOf } from "./policy.ts";
import { Requests, withdraw } from "./requests.ts";
import {
  accountKey,
  DAY,
  EVERY_APP,
  isOpen,
  judge,
  MAX_DAYS,
  MAX_GRANT_PAYLOAD,
  MAX_GRANTS,
  MAX_RULES,
  MAX_USES,
  noteChange,
  ownerRule,
  ruleState,
  Scopes,
  type TaskRule,
} from "./scopes.ts";
import { type Trace, versionOf } from "./trace.ts";

type Labelled = Pick<AppTool, "slug" | "tags">;
/** Stand for any tool of their kind that has no rule of its own. */
const READ: Labelled = { slug: "", tags: ["readOnlyHint"] };
const CHANGE: Labelled = { slug: "", tags: [] };

/** Something wrong with a request, told to the owner. */
class Refusal extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

const whole = (value: unknown, max: number): value is number =>
  Number.isInteger(value) && Number(value) >= 1 && Number(value) <= max;
const short = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 200;
const jobIn = (jobs: Readonly<Record<string, Job>> | undefined, id: string) =>
  jobs && Object.hasOwn(jobs, id) ? jobs[id] : undefined;

/** The trace of a run that is only about this task, for showing what would apply to it. */
const traceFor = (id: string, title: string, job: Job | undefined): Trace => ({
  principal: "background",
  source: "schedule",
  tasks: [{ id, title }],
  untraced: false,
  ...(job ? { current: { id, title, version: versionOf(job), run: "", repeats: !!job.cron } } : {}),
});

export function createScopeRoutes(options: {
  zorro: Zorro;
  userId: string;
  toolkits: readonly string[];
  connections: (wanted: readonly string[]) => Promise<AppConnection[]>;
  resolve: (name: string) => Promise<{ tool: AppTool; account: string }>;
  lookUp: (name: string) => Promise<AppTool>;
  digestOf: (tool: AppTool, account: string, payload: string) => string;
  safe: (error: unknown) => string;
}): NonNullable<PluginParts["routes"]> {
  const { zorro, userId, toolkits, connections, resolve, lookUp, digestOf, safe } = options;
  const { ctx } = zorro;

  /** The account each app is signed in to now, or nothing when Composio does not answer. */
  const accountKeys = async () => {
    try {
      const keys = new Map<string, string>();
      for (const { toolkit, account = "" } of await connections(toolkits))
        keys.set(toolkit, accountKey(userId, toolkit, account));
      return keys;
    } catch {
      return undefined;
    }
  };

  /** One task, or every task the owner set something for. */
  const view = async (wanted?: string) => {
    const [policies, stored, schedule, accounts] = await Promise.all([
      zorro.harness.snapshot(Policies, ctx),
      zorro.harness.snapshot(Scopes, ctx),
      zorro.harness.snapshot(Schedule, ctx),
      accountKeys(),
    ]);
    const accountOf = (toolkit: string) => accounts && (accounts.get(toolkit) ?? "");
    const now = Date.now();
    const rules = stored?.rules ?? [];
    const grants = stored?.grants ?? [];

    const describe = (id: string) => {
      const job = jobIn(schedule?.jobs, id);
      const own = rules.filter(({ task }) => task === id);
      const allowed = grants.filter(({ task }) => task === id);
      if (!job && !own.length && !allowed.length) return undefined;
      const title = job?.title ?? own[0]?.title ?? allowed[0]?.title ?? id;
      const version = job && versionOf(job);
      const trace = traceFor(id, title, job);
      const stateOf = (rule: TaskRule) =>
        ruleState(rule, { at: now, version, account: accountOf(rule.toolkit) });
      return {
        id,
        title,
        version,
        gone: !job,
        repeats: job?.cron !== undefined,
        apps: toolkits.map((toolkit) => {
          const policy = policyOf(policies?.policies, toolkit);
          const row = (what: string, tool: Labelled) => {
            const owner = ownerRule(policy, tool, "background");
            const account = accountOf(toolkit);
            const { mode, source, text } = judge({ policy, tool, trace, rules, now, account });
            const rule = own.find((entry) => entry.toolkit === toolkit && entry.what === what);
            return { what, owner: owner.mode, task: rule?.mode ?? null, effective: mode, source, why: text };
          };
          return {
            toolkit,
            settings: [
              row("reads", READ),
              row("changes", CHANGE),
              ...own
                .filter((rule) => rule.toolkit === toolkit && !["reads", "changes"].includes(rule.what))
                .map((rule) => row(rule.what, { slug: rule.what, tags: rule.read ? READ.tags : [] })),
            ],
            /** Rules for single tools that every task inherits. */
            inherited: Object.entries(policy.exceptions).map(([tool, mode]) => ({ tool, mode })),
          };
        }),
        rules: own.map((rule) => ({
          toolkit: rule.toolkit,
          what: rule.what,
          mode: rule.mode,
          at: rule.at,
          expiresAt: rule.expiresAt,
          state: stateOf(rule),
          /** The task is still as it was when the owner set this. */
          current: rule.version === version,
        })),
        grants: allowed.map(({ digest: _digest, version: granted, lastRun: _lastRun, ...grant }) => ({
          ...grant,
          state:
            grant.closed ??
            (grant.expiresAt <= now
              ? "expired"
              : granted !== version
                ? "task changed"
                : grant.uses >= grant.maxUses
                  ? "used up"
                  : "active"),
        })),
      };
    };
    const ids =
      wanted === undefined ? new Set([...rules, ...grants].map(({ task }) => task)) : new Set([wanted]);
    return {
      tasks: [...ids].flatMap((id) => describe(id) ?? []),
      /** Whether the connected accounts could be compared. */
      checked: accounts !== undefined,
      changes: (stored?.changes ?? []).filter(({ task }) => wanted === undefined || task === wanted),
      decisions: (stored?.decisions ?? []).filter(({ task }) => wanted === undefined || task === wanted),
    };
  };

  const setRule = async (body: Record<string, unknown>) => {
    const { task, version, toolkit, what: name, mode, days, ...unknown } = body;
    if (Object.keys(unknown).length || !short(task) || !short(toolkit) || !short(name))
      throw new Refusal("Expected a task, an app, what the rule is for and a mode.");
    if (toolkit !== EVERY_APP && !toolkits.includes(toolkit))
      throw new Refusal("Choose one of the enabled apps.");
    if (mode !== null && !isMode(mode)) throw new Refusal("The mode must be allow, ask, deny or null.");
    const kind = name === "reads" || name === "changes";
    const what = kind ? name : name.trim().toUpperCase();
    if (mode === "allow" ? !whole(days, MAX_DAYS) : days !== undefined)
      throw new Refusal(`Only an allow rule has a length, and it needs one: 1 to ${MAX_DAYS} days.`);
    if (toolkit === EVERY_APP && (!kind || mode === "allow"))
      throw new Refusal("A rule for every app can only make reading or changes ask or be denied.");

    let read: boolean | undefined;
    let account: string | undefined;
    // Taking a rule away needs no lookup, so it also works for a tool, an app or a task that is gone.
    if (mode !== null) {
      let tool: Labelled = what === "reads" ? READ : CHANGE;
      if (!kind) {
        const found = await lookUp(what);
        if (found.toolkit !== toolkit) throw new Refusal(`That tool belongs to ${found.toolkit}.`);
        tool = found;
        read = isReadOnly(found);
      }
      if (mode === "allow") {
        if (!isReadOnly(tool))
          throw new Refusal("What may change something must ask or be denied. Allow one exact request.");
        const policy = policyOf((await zorro.harness.snapshot(Policies, ctx))?.policies, toolkit);
        if (ownerRule(policy, tool, "background").mode === "deny")
          throw new Refusal("Your own rule for this app denies it, and a task cannot loosen that.", 409);
        const app = (await connections([toolkit]))[0];
        if (!app?.connected) throw new Refusal(`${toolkit} is not connected.`, 409);
        account = accountKey(userId, toolkit, app.account ?? "");
      }
    }

    await zorro.harness.commit(async (tx) => {
      const job = jobIn((await tx.doc(Schedule)).jobs, task);
      const scopes = await tx.doc(Scopes);
      const now = Date.now();
      const same = (rule: TaskRule) => rule.task === task && rule.toolkit === toolkit && rule.what === what;
      const before = scopes.rules.find(same);
      const seen = job && versionOf(job);
      if (mode !== null) {
        if (!job || seen === undefined)
          throw new Refusal("That task is gone. It finished or was deleted.", 404);
        if (version !== seen) throw new Refusal("The task changed meanwhile. Look at it again first.", 409);
        // The same rule again only confirms it for the task as it is now.
        if (before && before.mode === mode && mode !== "allow") {
          before.version = seen;
          return;
        }
      }
      if (mode === null && !before) return;
      const title = job?.title ?? before?.title ?? task;
      const from = before?.mode ?? "none";
      const rest = scopes.rules.filter((rule) => !same(rule));
      if (mode !== null && seen !== undefined) {
        if (rest.length >= MAX_RULES) throw new Refusal("Too many task rules. Reset some first.", 409);
        rest.push({
          task,
          title,
          toolkit,
          what,
          mode,
          version: seen,
          at: now,
          ...(read === undefined ? {} : { read }),
          ...(account === undefined ? {} : { account, expiresAt: now + Number(days) * DAY }),
        });
      }
      scopes.rules = rest;
      const revoked = withdraw(
        (await tx.doc(Requests)).requests,
        now,
        (request) =>
          (toolkit === EVERY_APP || request.toolkit === toolkit) &&
          (request.untraced === true || request.tasks?.includes(task) === true),
      );
      const to: Mode | "none" = mode ?? "none";
      noteChange(scopes, { at: now, task, title, toolkit, what, from, to, revoked });
    }, ctx);
    return view(task);
  };

  /** Drops every rule and permission of one task, or of all of them. */
  const reset = async ({ task, all, ...unknown }: Record<string, unknown>) => {
    if (Object.keys(unknown).length || (all === true) === short(task) || (all !== undefined && all !== true))
      throw new Refusal("Expected a task, or all.");
    const covers = (id: string) => all === true || id === task;
    await zorro.harness.commit(async (tx) => {
      const scopes = await tx.doc(Scopes);
      const now = Date.now();
      const dropped = scopes.rules.filter((rule) => covers(rule.task));
      const closing = scopes.grants.filter((grant) => covers(grant.task) && grant.closedAt === undefined);
      const affected = new Map<string, { title: string; count: number }>();
      for (const { task: id, title } of [...dropped, ...closing])
        affected.set(id, { title, count: (affected.get(id)?.count ?? 0) + 1 });
      for (const grant of closing) {
        grant.closedAt = now;
        grant.closed = "revoked";
      }
      if (dropped.length) scopes.rules = scopes.rules.filter((rule) => !covers(rule.task));
      const { requests } = await tx.doc(Requests);
      for (const [id, { title, count }] of affected) {
        const revoked = withdraw(
          requests,
          now,
          (request) => request.untraced === true || request.tasks?.includes(id) === true,
        );
        noteChange(scopes, {
          at: now,
          task: id,
          title,
          toolkit: EVERY_APP,
          what: "everything",
          from: String(count),
          to: "none",
          revoked,
        });
      }
    }, ctx);
    return view(all === true ? undefined : String(task));
  };

  /** Lets a task make one request it has made before again. It decides nothing about the request itself. */
  const allow = async (body: Record<string, unknown>) => {
    const { request: id, digest, days, uses } = body;
    if (!short(id) || !short(digest) || !whole(days, MAX_DAYS) || !whole(uses, MAX_USES))
      throw new Refusal(`Expected a request, its digest, 1 to ${MAX_DAYS} days and 1 to ${MAX_USES} uses.`);
    const shown = (await zorro.harness.snapshot(Requests, ctx))?.requests.find((entry) => entry.id === id);
    if (!shown) throw new Refusal("Request not found.", 404);
    const { tool, account } = await resolve(shown.slug);
    if (digest !== shown.digest || digestOf(tool, account, shown.payload) !== digest)
      throw new Refusal("The request, the account or the tool is not the one you were shown.", 409);

    const task = await zorro.harness.commit(async (tx) => {
      const record = (await tx.doc(Requests)).requests.find((entry) => entry.id === id);
      const scopes = await tx.doc(Scopes);
      const now = Date.now();
      const made = record?.task;
      if (!record || !made)
        throw new Refusal("Only a request that a scheduled task made by itself can be allowed again.", 409);
      if (!["pending", "approved", "running", "succeeded"].includes(record.status))
        throw new Refusal(`This request is ${record.status}, so it cannot be allowed again.`, 409);
      if (Buffer.byteLength(record.payload) > MAX_GRANT_PAYLOAD)
        throw new Refusal("The request is too long to be allowed again.", 409);
      const job = jobIn((await tx.doc(Schedule)).jobs, made.id);
      if (!job?.cron) throw new Refusal("Only a repeating task can make a request again.", 409);
      const version = versionOf(job);
      if (version !== made.version)
        throw new Refusal("The task changed after the request. Let it ask again first.", 409);
      const { mode, text } = judge({
        policy: policyOf((await tx.doc(Policies)).policies, record.toolkit),
        tool,
        trace: traceFor(job.id, job.title, job),
        rules: scopes.rules,
        now,
        account: accountKey(userId, record.toolkit, account),
      });
      if (mode === "deny") throw new Refusal(`It is denied. ${text}.`, 409);

      const same = scopes.grants.find(
        (grant) =>
          isOpen(grant, now) && grant.task === job.id && grant.version === version && grant.digest === digest,
      );
      if (same) Object.assign(same, { expiresAt: now + days * DAY, maxUses: uses, uses: 0 });
      else {
        const open = scopes.grants.filter((grant) => isOpen(grant, now));
        if (open.length >= MAX_GRANTS)
          throw new Refusal(`At most ${MAX_GRANTS} requests can be allowed. Revoke one first.`, 409);
        const closed = scopes.grants.filter((grant) => !isOpen(grant, now)).slice(-MAX_GRANTS);
        scopes.grants = [
          ...closed,
          ...open,
          {
            id: randomUUID(),
            task: job.id,
            title: job.title,
            version,
            toolkit: record.toolkit,
            slug: record.slug,
            name: record.name,
            digest,
            payload: record.payload,
            createdAt: now,
            expiresAt: now + days * DAY,
            uses: 0,
            maxUses: uses,
            // The occurrence that asked has its request already, so the permission starts with the next one.
            lastRun: made.run,
          },
        ];
      }
      noteChange(scopes, {
        at: now,
        task: job.id,
        title: job.title,
        toolkit: record.toolkit,
        what: `${record.slug}, one exact request`,
        from: same ? "allow" : "none",
        to: "allow",
        revoked: 0,
      });
      return job.id;
    }, ctx);
    return view(task);
  };

  const revoke = async (body: Record<string, unknown>) => {
    const id = body.grant;
    if (!short(id)) throw new Refusal("Expected a permission.");
    const task = await zorro.harness.commit(async (tx) => {
      const scopes = await tx.doc(Scopes);
      const grant = scopes.grants.find((entry) => entry.id === id);
      if (!grant) throw new Refusal("Permission not found.", 404);
      if (grant.closedAt !== undefined) return grant.task;
      const now = Date.now();
      grant.closedAt = now;
      grant.closed = "revoked";
      const { requests } = await tx.doc(Requests);
      noteChange(scopes, {
        at: now,
        task: grant.task,
        title: grant.title,
        toolkit: grant.toolkit,
        what: `${grant.slug}, one exact request`,
        from: "allow",
        to: "none",
        revoked: withdraw(requests, now, (request) => request.grantId === id),
      });
      return grant.task;
    }, ctx);
    return view(task);
  };

  const respond = async (work: () => Promise<unknown>) => {
    try {
      return json(await work());
    } catch (error) {
      return json({ error: safe(error) }, error instanceof Refusal ? error.status : 400);
    }
  };
  const post = (work: (body: Record<string, unknown>) => Promise<unknown>) => (request: Request) =>
    respond(async () => {
      const body = await readJson(request, 4_096);
      if (!body) throw new Refusal("Expected a JSON object.");
      return work(body);
    });

  return {
    "GET /connections/scopes": (request) =>
      respond(async () => {
        const task = new URL(request.url).searchParams.get("task") ?? undefined;
        const found = await view(task);
        if (task !== undefined && !found.tasks.length) throw new Refusal("That task is gone.", 404);
        return found;
      }),
    "POST /connections/scopes": post(setRule),
    "POST /connections/scopes/reset": post(reset),
    "POST /connections/scopes/grant": post(allow),
    "POST /connections/scopes/revoke": post(revoke),
  };
}
