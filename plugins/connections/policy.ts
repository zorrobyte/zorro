/** The owner's permissions for connected apps: what is stored, and the rules that decide whether a tool may run. */
import { defineDoc } from "@earendil-works/pi-durable";
import type { Zorro } from "../../src/plugin.ts";
import { isMode, type Mode } from "../actions/state.ts";
import type { AppTool } from "./composio.ts";

/** Who a call traces back to: a message of the owner, or anything else, such as a schedule or another plugin. */
export type Principal = "owner" | "background";

export type Policy = Readonly<{
  toolkit: string;
  reads: Mode;
  /** Changing something never runs without a decision, so there is no "allow". */
  changes: Exclude<Mode, "allow">;
  /** Reads the owner did not ask for, on top of `reads`. */
  background: Exclude<Mode, "ask">;
  /** By tool name. They replace `reads` or `changes` for that tool. */
  exceptions: Readonly<Record<string, Mode>>;
}>;

type Changed = { what: string; from: string; to: string };
export type PolicyChange = Changed & { at: number; toolkit: string; revoked: number };

export type Edit = {
  reads?: Policy["reads"];
  changes?: Policy["changes"];
  background?: Policy["background"];
  /** A mode of `null` removes the exception. */
  exception?: { tool: string; mode: Mode | null };
};

export const KEPT_CHANGES = 200;
export const MAX_EXCEPTIONS = 100;

/** Only what the owner changed is stored. `changes` is newest first. */
export const Policies = defineDoc<{ policies: Policy[]; changes: PolicyChange[] }>({
  kind: "zorro.connections.policy",
  version: 1,
  scope: "session",
  initial: () => ({ policies: [], changes: [] }),
  checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 64,
});

const WRITE_HINTS = ["createHint", "updateHint", "destructiveHint"];
const WRITE_WORDS =
  /(^|_)(ADD|APPEND|APPROVE|ARCHIVE|CANCEL|CLEAR|COPY|CREATE|DELETE|EDIT|EMPTY|EXECUTE|FORWARD|GRAPHQL|IMPORT|INSERT|INVITE|MODIFY|MOVE|PATCH|PAY|PROXY|PUBLISH|PURCHASE|PUT|REMOVE|RENAME|REPLACE|REPLY|RUN|SEND|SET|SHARE|START|STOP|SUBMIT|TRASH|UNSHARE|UNTRASH|UPDATE|UPLOAD|UPSERT|WATCH|WRITE)(_|$)/;

type Labelled = Pick<AppTool, "slug" | "tags">;

/** Read-only by the catalogue's own label, with nothing in its labels or name that says otherwise. */
export function isReadOnly({ slug, tags }: Labelled): boolean {
  const writes = WRITE_HINTS.some((hint) => tags.includes(hint)) || WRITE_WORDS.test(slug.toUpperCase());
  return tags.includes("readOnlyHint") && !writes;
}

export const policyOf = (policies: readonly Policy[] | undefined, toolkit: string): Policy =>
  policies?.find((entry) => entry.toolkit === toolkit) ?? {
    toolkit,
    reads: "allow",
    changes: "ask",
    background: "allow",
    exceptions: {},
  };

/** A tool that is not known to only read counts as one that changes something, whatever is stored about it. */
export function decide(policy: Policy, tool: Labelled, principal: Principal): Mode {
  const exception = policy.exceptions[tool.slug.toUpperCase()];
  if (!isReadOnly(tool)) return (exception ?? policy.changes) === "deny" ? "deny" : "ask";
  if (principal === "background" && policy.background === "deny") return "deny";
  return exception ?? policy.reads;
}

/** The edit in a request, or nothing if any part of it is not understood. */
export function readEdit(body: Record<string, unknown>): Edit | undefined {
  const { toolkit: _toolkit, reads, changes, background, tool, mode, ...unknown } = body;
  if (Object.keys(unknown).length) return undefined;
  const edit: Edit = {};
  if (reads !== undefined) {
    if (!isMode(reads)) return undefined;
    edit.reads = reads;
  }
  if (changes !== undefined) {
    if (changes !== "ask" && changes !== "deny") return undefined;
    edit.changes = changes;
  }
  if (background !== undefined) {
    if (background !== "allow" && background !== "deny") return undefined;
    edit.background = background;
  }
  if (tool !== undefined || mode !== undefined) {
    if (typeof tool !== "string" || !(mode === null || isMode(mode))) return undefined;
    edit.exception = { tool: tool.trim().toUpperCase(), mode };
  }
  return Object.keys(edit).length ? edit : undefined;
}

/** The policy after an edit, and what that changed. */
export function applyEdit(current: Policy, edit: Edit): { next: Policy; changed: Changed[] } {
  const changed: Changed[] = [];
  const set = <T extends Mode>(what: string, from: T, to: T = from): T => {
    if (from !== to) changed.push({ what, from, to });
    return to;
  };
  const exceptions: Record<string, Mode> = { ...current.exceptions };
  const next: Policy = {
    toolkit: current.toolkit,
    reads: set("reads", current.reads, edit.reads),
    changes: set("changes", current.changes, edit.changes),
    background: set("background", current.background, edit.background),
    exceptions,
  };
  if (edit.exception) {
    const { tool, mode } = edit.exception;
    const from = exceptions[tool] ?? null;
    if (from !== mode) changed.push({ what: tool, from: from ?? "none", to: mode ?? "none" });
    if (mode === null) delete exceptions[tool];
    else exceptions[tool] = mode;
  }
  return { next, changed };
}

/**
 * The part of the channels plugin's record that shows whether the owner switched Telegram on, and for which chat.
 * It is only read here. An unexpected form counts as off.
 */
const Channels = defineDoc<{
  channels?: { telegram?: { enabled?: boolean } };
  telegram?: { owner?: string };
}>({
  kind: "zorro.channels",
  version: 1,
  scope: "session",
  initial: () => ({}),
  checkpointWhen: () => true,
});

/** The chat of the Telegram channel, while the owner has it switched on. */
export async function telegramChat(zorro: Zorro): Promise<string | undefined> {
  const state = await zorro.harness.snapshot(Channels, zorro.ctx);
  return state?.channels?.telegram?.enabled === true ? state.telegram?.owner || undefined : undefined;
}

export const TELEGRAM_SEND = "TELEGRAM_SEND_MESSAGE";
const TELEGRAM_POLL = "TELEGRAM_GET_UPDATES";

/**
 * What a call by another plugin may do. Nobody is there to ask, so "ask" means no. Switching the Telegram channel on
 * was the owner's decision about exactly two calls: fetching its messages, and plain text to that one chat.
 */
export function serviceAllows(
  policy: Policy,
  tool: Labelled,
  args: Readonly<Record<string, unknown>>,
  chat: string | undefined,
): boolean {
  const slug = tool.slug.toUpperCase();
  const only = (...names: string[]) => Object.keys(args).every((name) => names.includes(name));
  const telegram = policy.toolkit === "telegram" && chat !== undefined;
  // The catalogue may not label it as reading, because it also confirms receipt.
  if (telegram && slug === TELEGRAM_POLL && only("offset", "limit", "timeout"))
    return decide(policy, { slug, tags: ["readOnlyHint"] }, "background") === "allow";
  const mode = decide(policy, tool, "background");
  const reply =
    telegram &&
    slug === TELEGRAM_SEND &&
    only("chat_id", "text") &&
    args.chat_id === chat &&
    typeof args.text === "string";
  return mode === "allow" || (mode === "ask" && reply);
}
