/**
 * What the owner set for single scheduled tasks: rules, and permissions for one exact request. They sit on top of the
 * app's own rules, and nothing here can loosen a deny. No I/O.
 */
import { createHash } from "node:crypto";
import { defineDoc } from "@earendil-works/pi-durable";
import { type Mode, modes } from "../actions/state.ts";
import type { AppTool } from "./composio.ts";
import { decide, isReadOnly, type Policy, type Principal } from "./policy.ts";
import type { TaskRef, Trace } from "./trace.ts";

/** Stands for every app in a rule. The rule of a single app comes before it. */
export const EVERY_APP = "*";

export type TaskRule = {
  task: string;
  /** What the task was called when the rule was saved. */
  title: string;
  toolkit: string;
  /** `reads`, `changes` or a tool name. */
  what: string;
  mode: Mode;
  /** The tool counted as reading when the rule was saved. For the page only. */
  read?: boolean;
  /** The task as the owner saw it. */
  version: string;
  at: number;
  /** An allow rule always has both of these: the account it is for, and when it ends. */
  account?: string;
  expiresAt?: number;
};

/** The owner's word that a task may make one exact request again, without asking each time. */
export type Grant = {
  id: string;
  task: string;
  title: string;
  version: string;
  toolkit: string;
  slug: string;
  name: string;
  /** Covers the user id, app, account, tool, tool version and arguments. */
  digest: string;
  payload: string;
  createdAt: number;
  expiresAt: number;
  uses: number;
  maxUses: number;
  /** The occurrence that used it last, or first asked for it. Each one gets a single use. */
  lastRun: string;
  lastUsedAt?: number;
  closedAt?: number;
  closed?: "revoked" | "uncertain";
};

export type ScopeChange = {
  at: number;
  task: string;
  title: string;
  toolkit: string;
  what: string;
  from: string;
  to: string;
  /** Requests that were withdrawn with it. */
  revoked: number;
};
export type ScopeDecision = {
  at: number;
  /** Empty when the call could not be traced to one task. */
  task: string;
  title: string;
  toolkit: string;
  tool: string;
  outcome: "allowed" | "asked" | "refused" | "granted";
  source: Why["source"] | "grant";
  why: string;
  request?: string;
};

type State = { rules: TaskRule[]; grants: Grant[]; changes: ScopeChange[]; decisions: ScopeDecision[] };

export const KEPT = 200;
export const MAX_RULES = 1_000;
export const MAX_GRANTS = 50;
export const MAX_DAYS = 90;
export const MAX_USES = 100;
export const MAX_GRANT_PAYLOAD = 16 * 1024;
export const DAY = 86_400_000;

/** `changes` and `decisions` are newest first. */
export const Scopes = defineDoc<State>({
  kind: "zorro.connections.scopes",
  version: 1,
  scope: "session",
  initial: () => ({ rules: [], grants: [], changes: [], decisions: [] }),
  checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 64,
});

export const noteChange = (state: State, change: ScopeChange) => {
  state.changes = [change, ...state.changes].slice(0, KEPT);
};
export const noteDecision = (state: State, decision: ScopeDecision) => {
  state.decisions = [decision, ...state.decisions].slice(0, KEPT);
};

/** Stands for the account a rule is for, so that neither the user id nor the account has to be stored or shown. */
export const accountKey = (userId: string, toolkit: string, account: string) =>
  createHash("sha256")
    .update(JSON.stringify([userId, toolkit, account]))
    .digest("hex");

export type RuleState = "active" | "expired" | "task changed" | "account changed";

/**
 * Only an allow rule can lapse. Ask and deny stay until the owner resets them: ending one because the task was edited
 * would loosen it unnoticed. `account` is left out where it cannot be checked.
 */
export function ruleState(
  rule: Readonly<TaskRule>,
  now: { at: number; version?: string; account?: string },
): RuleState {
  if (rule.mode !== "allow") return "active";
  if (!(rule.expiresAt !== undefined && rule.expiresAt > now.at)) return "expired";
  if (rule.version !== now.version) return "task changed";
  return now.account !== undefined && rule.account !== now.account ? "account changed" : "active";
}

export const isOpen = (grant: Readonly<Grant>, now: number) =>
  grant.closedAt === undefined && grant.expiresAt > now;

/** The open permission that covers exactly this request of this task. */
export const grantFor = (
  grants: readonly Grant[],
  task: TaskRef | undefined,
  digest: string,
  now: number,
): Grant | undefined =>
  task &&
  grants.find(
    (grant) =>
      isOpen(grant, now) &&
      grant.task === task.id &&
      grant.version === task.version &&
      grant.digest === digest,
  );

type Labelled = Pick<AppTool, "slug" | "tags">;
export type Why = { mode: Mode; source: "owner" | "background" | "task" | "trace"; text: string };

const nameOf = (what: string) =>
  what === "reads" ? "reading" : what === "changes" ? "changing anything" : what;

/** What the app's own rules say, and which of them. */
export function ownerRule(policy: Policy, tool: Labelled, principal: Principal): Why {
  const mode = decide(policy, tool, principal);
  const slug = tool.slug.toUpperCase();
  const read = isReadOnly(tool);
  if (read && principal === "background" && policy.background === "deny")
    return { mode, source: "background", text: `Your rule for ${policy.toolkit}: reading in the background` };
  const what = policy.exceptions[slug] === undefined ? (read ? "reads" : "changes") : slug;
  return { mode, source: "owner", text: `Your rule for ${policy.toolkit}: ${nameOf(what)}` };
}

/** What applies to a call: the app's rules first, then those of the tasks behind it. */
export function judge(input: {
  policy: Policy;
  tool: Labelled;
  trace: Trace;
  rules: readonly TaskRule[];
  now: number;
  account?: string;
}): Why {
  const { policy, tool, trace, rules, now, account } = input;
  const own = ownerRule(policy, tool, trace.principal);
  if (own.mode === "deny") return own;
  const read = isReadOnly(tool);

  /** The most exact rule of a task that is in force. */
  const ruleOf = (task: string) => {
    const version = trace.current?.id === task ? trace.current.version : undefined;
    const usable = rules.filter(
      (rule) =>
        rule.task === task &&
        (rule.mode !== "allow" || (read && ruleState(rule, { at: now, version, account }) === "active")),
    );
    const kind = read ? "reads" : "changes";
    const at = (toolkit: string, what: string) =>
      usable.find((rule) => rule.toolkit === toolkit && rule.what === what);
    return at(policy.toolkit, tool.slug.toUpperCase()) ?? at(policy.toolkit, kind) ?? at(EVERY_APP, kind);
  };
  const textOf = (rule: TaskRule) =>
    `Your rule for the task “${rule.title}”: ${nameOf(rule.what)} in ${rule.toolkit === EVERY_APP ? "any app" : rule.toolkit}`;

  let result = own;
  const tighten = (rule: TaskRule, source: Why["source"], text: string) => {
    if (modes.indexOf(rule.mode) > modes.indexOf(result.mode)) result = { mode: rule.mode, source, text };
  };
  for (const { id } of trace.tasks) {
    const rule = ruleOf(id);
    // An allow rule is only in force for the current attempt of its own task, with nothing else mixed in.
    if (rule?.mode === "allow") result = { mode: "allow", source: "task", text: textOf(rule) };
    else if (rule) tighten(rule, "task", textOf(rule));
  }
  if (trace.untraced)
    for (const id of new Set(rules.map(({ task }) => task))) {
      const rule = ruleOf(id);
      if (rule)
        tighten(rule, "trace", `This may continue the work of a task, so its rule applies. ${textOf(rule)}`);
    }
  return result;
}
