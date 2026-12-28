/**
 * One adapter for each plugin that asks the owner. An adapter only translates what the plugin's own GET routes say, and
 * names the plugin's own POST route for the decision. Whether a decision is valid is still checked there.
 */
import { setTimeout as delay } from "node:timers/promises";
import { type ActionRecord, DAY, deadline } from "../actions/state.ts";
import type { ActionKind } from "../actions/types.ts";
import type { Pending } from "../computer/desk.ts";
import type { Entry, Task } from "../computer/state.ts";
import type { Requests as MachineRequests } from "../machines/state.ts";

export type SourceId = "actions" | "connections" | "workspace" | "computer" | "machines";

/** A request the page may send, exactly as it stands here. */
export type Decision = {
  label: string;
  approves: boolean;
  path: string;
  body: Record<string, unknown>;
};

export type Item = {
  /** Unique over all sources. The plugins choose their ids apart from each other. */
  key: string;
  source: SourceId;
  id: string;
  title: string;
  /** What approving this one request does. */
  consequence: string;
  /** Who it traces back to, as far as that was recorded. */
  origin: string;
  /** The message that led to it. */
  quote?: string;
  /** The model's own claim. */
  reason?: string;
  /** What it would use. A number is a time. */
  fields: [name: string, value: string | number][];
  createdAt?: number;
  expiresAt?: number;
  /** Empty when it can only be decided on the plugin's page. */
  decisions: Decision[];
  /** Where the plugin shows it. */
  href: string;
};

/** Reads a fixed GET route. Undefined when no plugin serves it; throws when the plugin fails. */
export type Read = <T>(path: string) => Promise<T | undefined>;

export type Source = {
  id: SourceId;
  name: string;
  links: { label: string; href: string }[];
  /**
   * Its plugin does not add its requests to the `pendingApprovals` service, so the approvals plugin does. Remove this
   * when the plugin starts to call `addPendingApprovals` itself, or its requests count twice.
   */
  relayed?: true;
  read(read: Read, now: number): Promise<Item[] | "off" | "missing">;
};

export async function within<T>(work: Promise<T>, ms: number): Promise<T> {
  const timer = new AbortController();
  try {
    return await Promise.race([
      work,
      delay(ms, undefined, { signal: timer.signal }).then(() => {
        throw new Error("No answer in time");
      }),
    ]);
  } finally {
    timer.abort();
  }
}

const decision = (
  label: string,
  approves: boolean,
  path: string,
  body: Record<string, unknown>,
): Decision => ({ label, approves, path, body });
const UNRECORDED = "Proposed by Zorro. Which request led to it was not recorded.";

// ---- Local actions ----

const effects: Record<ActionKind, (scope: string) => string> = {
  calendar_create: (scope) => `Adds this event to the calendar ${scope}.`,
  reminder_create: (scope) => `Adds this reminder to the list ${scope}.`,
  email_draft: (scope) => `Saves a draft to ${scope} in Mail. Nothing is sent.`,
  email_send: (scope) => `Sends this email to ${scope}. It cannot be taken back.`,
  browser_open: (scope) => `Opens this address at ${scope} in your default browser.`,
  app_open: (scope) => `Opens ${scope}.`,
};
const TIMES = ["start", "end", "due"];

type Actions = {
  actions: (ActionRecord & { scope: string })[];
  capabilities: { kind: string; connector: string; available: boolean }[];
  settings: { pendingHours: number };
};

const actions: Source = {
  id: "actions",
  name: "Actions on this computer",
  links: [
    { label: "History", href: "/desk#actions" },
    { label: "Permissions", href: "/desk#permissions" },
  ],
  async read(read, now) {
    const found = await read<Actions>("/actions");
    if (!found) return "missing";
    const { capabilities, settings } = found;
    return found.actions
      .filter((action) => action.status === "pending" && deadline(action, settings.pendingHours) > now)
      .map((action): Item => {
        const { id, origin } = action;
        const usable = capabilities.some(
          ({ kind, connector, available }) =>
            kind === action.kind && connector === action.connector && available,
        );
        const decide = (label: string, choice: "approve" | "deny") =>
          decision(label, choice === "approve", "/actions/decide", { id, decision: choice });
        return {
          key: `actions:${id}`,
          source: "actions",
          id,
          title: action.summary,
          consequence: usable
            ? effects[action.kind](action.scope)
            : "The connector is unavailable or has changed, so this can only be declined.",
          origin: !origin
            ? UNRECORDED
            : origin.attended
              ? "From your request"
              : `Unattended work, not started by you: ${origin.source}`,
          ...(origin?.text ? { quote: origin.text } : {}),
          ...(action.why ? { reason: action.why } : {}),
          fields: [
            ...Object.entries(action.args).map(([name, value]): Item["fields"][number] => [
              name[0]!.toUpperCase() + name.slice(1),
              TIMES.includes(name) ? Date.parse(String(value)) : String(value),
            ]),
            ["Through", action.connector === "local" ? "This computer" : action.connector],
          ],
          createdAt: action.createdAt,
          expiresAt: deadline(action, settings.pendingHours),
          decisions: [...(usable ? [decide("Approve once", "approve")] : []), decide("Deny", "deny")],
          href: `/desk#actions/${encodeURIComponent(id)}`,
        };
      });
  },
};

// ---- Connected apps ----

type AppRequest = {
  id: string;
  slug: string;
  name: string;
  toolkit: string;
  account: string;
  createdAt: number;
  expiresAt: number;
};
type Contents = { digest: string; payload: string };

const DETAILS_PATIENCE = 3_000; // how long a look at the list waits for the contents
const DETAILS_PAUSE = 60_000; // before asking for the same contents again
const DETAILS_KEPT = 10 * 60_000;

function pretty(payload: string): string {
  try {
    return JSON.stringify(JSON.parse(payload), null, 2);
  } catch {
    return payload;
  }
}

function connections(): Source {
  /**
   * What waiting requests would send, in memory only. The short list leaves it out, and the full one also asks Composio
   * about every app, so that is read for a new request and not at every look. The digest covers the payload, so neither
   * can change.
   */
  const contents = new Map<string, Contents & { until: number }>();
  const asked = new Map<string, number>(); // id to when its contents were last asked for
  let reading: { since: number; done: Promise<void> } | undefined;

  async function readContents(read: Read, now: number) {
    type Full = { requests: (AppRequest & Contents & { status: string })[] };
    const full = await read<Full>("/connections/state");
    for (const { id, status, digest, payload } of full?.requests ?? [])
      if (status === "pending" && typeof digest === "string" && typeof payload === "string")
        contents.set(id, { digest, payload, until: now + DETAILS_KEPT });
  }
  /** One read at a time, shared by every look. After one that failed or hangs, the same requests wait for the pause. */
  async function learn(read: Read, unknown: string[], now: number) {
    const busy = reading && now - reading.since < DETAILS_PAUSE;
    if (!busy && unknown.some((id) => now - (asked.get(id) ?? 0) >= DETAILS_PAUSE)) {
      for (const id of unknown) asked.set(id, now);
      const mine = { since: now, done: readContents(read, now).catch(() => {}) };
      reading = mine;
      void mine.done.then(() => {
        if (reading === mine) reading = undefined;
      });
    }
    if (!reading) return;
    const left = reading.since + DETAILS_PATIENCE - now;
    if (left > 0) await within(reading.done, left).catch(() => {});
  }

  return {
    id: "connections",
    name: "Connected apps",
    links: [{ label: "History and connected accounts", href: "/connections" }],
    async read(read, now) {
      const found = await read<{ requests: AppRequest[] }>("/connections/requests");
      if (!found) return "missing";
      const waiting = found.requests.filter(({ expiresAt }) => expiresAt > now);
      const ids = new Set(waiting.map(({ id }) => id));
      for (const [id, { until }] of contents) if (!ids.has(id) || until <= now) contents.delete(id);
      for (const id of asked.keys()) if (!ids.has(id)) asked.delete(id);
      const unknown = [...ids].filter((id) => !contents.has(id));
      if (unknown.length) await learn(read, unknown, now);
      return waiting.map(({ id, slug, name, toolkit, account, createdAt, expiresAt }): Item => {
        const known = contents.get(id);
        const decide = (label: string, choice: "approve" | "deny") =>
          decision(label, choice === "approve", "/connections/decide", {
            id,
            digest: known?.digest,
            decision: choice,
          });
        return {
          key: `connections:${id}`,
          source: "connections",
          id,
          title: `${name} · ${toolkit}`,
          consequence: known
            ? `Runs ${slug} once in ${toolkit}, with exactly these arguments.`
            : `Would run ${slug} once in ${toolkit}. What it would send could not be loaded, so decide on its page.`,
          origin: UNRECORDED,
          fields: [
            ...(account ? [["Account", account] as [string, string]] : []),
            ...(known ? [["Arguments", pretty(known.payload)] as [string, string]] : []),
          ],
          createdAt,
          expiresAt,
          decisions: known ? [decide("Approve once", "approve"), decide("Deny", "deny")] : [],
          href: `/connections#request-${encodeURIComponent(id)}`,
        };
      });
    },
  };
}

// ---- Workspace commands ----

type Commands = {
  enabled: boolean;
  timeoutSeconds: number | null;
  runs: {
    id: string;
    command: string;
    reason: string;
    status: string;
    createdAt: number;
    isolation?: string;
  }[];
};

const workspace: Source = {
  id: "workspace",
  name: "Workspace commands",
  links: [{ label: "History, under Commands", href: "/workspace" }],
  relayed: true,
  async read(read) {
    const found = await read<{ commands: Commands }>("/workspace/activity");
    if (!found) return "missing";
    const { enabled, timeoutSeconds, runs } = found.commands;
    if (!enabled) return "off";
    // The plugin marks what has expired. It does not say when that will be, so the time here is only shown.
    return runs
      .filter(({ status }) => status === "pending")
      .map(({ id, command, reason, createdAt, isolation }): Item => {
        const decide = (label: string, choice: "approve" | "deny") =>
          decision(label, choice === "approve", "/workspace/commands/decide", { id, decision: choice });
        const boxed = isolation === "bubblewrap";
        const detached = isolation === "computer";
        const label = boxed
          ? "Run once in the sandbox"
          : detached
            ? "Run once in the dedicated computer"
            : "Run once as my user";
        const consequence = boxed
          ? `Runs once in the Linux sandbox, for at most ${timeoutSeconds} seconds. It can change or delete the shared workspace, but has no network or other files.`
          : detached
            ? `Runs once in the separate offline computer, for at most ${timeoutSeconds} seconds. It can change or delete its persistent computer files, not the shared workspace or core data.`
            : `Runs once as your own system user, for at most ${timeoutSeconds} seconds. This is not a sandbox: it can read, change and send anything you can.`;
        return {
          key: `workspace:${id}`,
          source: "workspace",
          id,
          title: "Run a command",
          consequence,
          origin: UNRECORDED,
          reason,
          fields: [["Command", command]],
          createdAt,
          expiresAt: createdAt + DAY,
          decisions: [decide(label, "approve"), decide("Deny", "deny")],
          href: "/workspace",
        };
      });
  },
};

// ---- Steps in the browser ----

type Computer = {
  enabled: boolean;
  pending?: Pending;
  tasks?: Pick<Task, "id" | "text">[];
  log?: Entry[];
};

const computer: Source = {
  id: "computer",
  name: "Zorro’s browser",
  links: [{ label: "History and permissions", href: "/computer" }],
  relayed: true,
  async read(read, now) {
    const found = await read<Computer>("/computer/state");
    if (!found) return "missing";
    if (!found.enabled) return "off";
    const { pending, tasks = [], log = [] } = found;
    if (!pending || pending.expiresAt <= now) return [];
    const { id, kind, summary, site, detail, reason, standing, expiresAt } = pending;
    // The history has the same step under the same id, with its time and task.
    const entry = log.find((item) => item.id === id);
    const task = tasks.find((item) => item.id === entry?.taskId);
    const asks = kind === "question";
    const decide = (label: string, choice: "once" | "task" | "deny") =>
      decision(label, choice !== "deny", "/computer/decide", { id, decision: choice });
    return [
      {
        key: `computer:${id}`,
        source: "computer",
        id,
        title: summary,
        consequence: asks
          ? "Zorro waits for your answer or for you to take over. Do that on its page."
          : `Zorro takes this step in its own browser, with the logins kept there. If the page has changed since, it leaves it alone.${standing ? "" : " This kind of step needs your approval each time."}`,
        origin: task ? "From a browser task" : UNRECORDED,
        ...(task ? { quote: task.text } : {}),
        ...(reason ? { reason } : {}),
        fields: [
          ...(site ? [["Site", site] as [string, string]] : []),
          ...(detail ? [["Address or text", detail] as [string, string]] : []),
        ],
        ...(entry ? { createdAt: entry.at } : {}),
        expiresAt,
        decisions: asks
          ? []
          : [
              decide("Approve this step", "once"),
              ...(standing ? [decide("Allow on this site for this task", "task")] : []),
              decide("Deny", "deny"),
            ],
        href: "/computer",
      },
    ];
  },
};

export const machineLink = (id: string) => `/machines#run-${encodeURIComponent(id)}`;

const machines: Source = {
  id: "machines",
  name: "Machine commands",
  links: [{ label: "Machines and history", href: "/machines" }],
  relayed: true,
  async read(read, now) {
    const found = await read<MachineRequests>("/machines/requests");
    if (!found) return "missing";
    if (!found.enabled) return "off";
    return found.runs.flatMap((run): Item[] => {
      if (run.status !== "pending") return [];
      const expiresAt = Date.parse(run.expiresAt ?? "");
      if (expiresAt <= now) return [];
      const { id, machineLabel, command, target, consequences, timeoutMs, source, transport } = run;
      const createdAt = Date.parse(run.requestedAt);
      if (!command || !target || !consequences || !Number.isFinite(createdAt) || !Number.isFinite(expiresAt))
        throw new Error("Incomplete machine request.");
      const decide = (label: string, choice: "approve" | "deny") =>
        decision(label, choice === "approve", "/machines/decide", { id, decision: choice });
      return [
        {
          key: `machines:${id}`,
          source: "machines",
          id,
          title: `Run a command on ${machineLabel}`,
          consequence:
            "Runs once with the account’s full access. Check the exact command before approving. A timeout can leave work running on a remote machine.",
          origin:
            source === "owner"
              ? "From the Machines page"
              : source === "schedule"
                ? "From a scheduled task"
                : "Proposed by Zorro in chat",
          fields: [
            [transport === "local" ? "Local machine" : "SSH destination", target],
            ["Command", command],
            ["Stated consequences", consequences],
            ["Timeout", `${timeoutMs / 1000} seconds`],
          ],
          createdAt,
          expiresAt,
          decisions: [decide("Run once", "approve"), decide("Deny", "deny")],
          href: machineLink(id),
        },
      ];
    });
  },
};

/** New ones for each backend, because one of them remembers what it has read. */
export const createSources = (): Source[] => [actions, connections(), workspace, computer, machines];
