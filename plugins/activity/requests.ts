/**
 * What Zorro asked to do, and what came of it. The decision and the result are two entries that link to each other,
 * because an approval is not an outcome.
 *
 * Arguments, summaries, reasons, results and error messages can hold emails, addresses, keys or outside text. None of
 * them is passed on: titles are our own, and each entry links to the page that shows the rest.
 */
import { defineDoc } from "@earendil-works/pi-durable";
import type { Origin as ActionOrigin } from "../actions/origin.ts";
import { type ActionRecord, approvals } from "../actions/state.ts";
import type { ActionKind } from "../actions/types.ts";
import { machineLink } from "../approvals/sources.ts";
import type { Entry as Step } from "../computer/state.ts";
import type { Requests as MachineRequests } from "../machines/state.ts";
import {
  brief,
  count,
  type Entry,
  type Evidence,
  entryLink,
  fact,
  type Link,
  type Meaning,
  meaningOf,
  type Origin,
  page,
  type Source,
  type SourceId,
  time,
  UNRECORDED,
} from "./types.ts";

export const approvalKey = (source: SourceId, id: string) => `${source}:${id}:approval`;
const resultKey = (source: SourceId, id: string) => `${source}:${id}:result`;

type Part = Meaning & { status: string; at: number; evidence: Evidence[] };
type Asked = {
  source: SourceId;
  id: string;
  title: string;
  origin: Origin;
  approval: Part;
  /** Present once it was started, and never because it was approved. */
  result?: Part;
  links: Link[];
};

function entriesOf({ source, id, title, origin, approval, result, links }: Asked): Entry[] {
  const [asked, came] = [approvalKey(source, id), resultKey(source, id)];
  const base = { source, title, origin };
  return [
    {
      ...base,
      ...approval,
      key: asked,
      kind: "approval",
      links: [...links, ...(result ? [entryLink("What came of it", came)] : [])],
    },
    ...(result
      ? [
          {
            ...base,
            ...result,
            key: came,
            kind: "action" as const,
            links: [...links, entryLink("How it was allowed", asked)],
          },
        ]
      : []),
  ];
}

const RESULTS: Record<string, Meaning> = {
  running: { state: "active", summary: "It started, and no result is recorded yet." },
  succeeded: { state: "done", summary: "The connector reported success." },
  failed: { state: "attention", summary: "The connector reported a failure." },
  uncertain: {
    state: "attention",
    summary: "It started, but nothing confirms the result. Check the destination before you repeat it.",
  },
};
const APPROVED: Meaning = { state: "done", summary: "You approved it." };
const PENDING: Meaning = { state: "waiting", summary: "It waits for your decision. Nothing has run." };
const DENIED: Meaning = { state: "ended", summary: "You declined it, so it did not run." };

// ---- Local actions ----

const TITLES: Record<ActionKind, string> = {
  calendar_create: "Create a calendar event",
  reminder_create: "Create a reminder",
  email_draft: "Draft an email",
  email_send: "Send an email",
  browser_open: "Open a page in your browser",
  app_open: "Open an app",
};
const UNATTENDED: Record<string, Origin> = {
  schedule: { by: "schedule", text: "From a task that was due" },
  computer: { by: "zorro", text: "From work in Zorro’s browser" },
  specialist: { by: "zorro", text: "From work by a specialist" },
  render: { by: "zorro", text: "From a report on a picture or video" },
};

/** The message that led to it stays out: it can be private, or written by somebody else. */
function originOf(origin: ActionOrigin | undefined): Origin {
  if (!origin || origin.source === "unknown") return UNRECORDED;
  if (origin.attended) return { by: "owner", text: "From your request" };
  return Object.hasOwn(UNATTENDED, origin.source)
    ? UNATTENDED[origin.source]!
    : { by: "zorro", text: "From work you did not start yourself" };
}

function allowance({ status, approvedBy, permissionId }: ActionRecord): Meaning & { status: string } {
  if (status === "pending") return { ...PENDING, status };
  if (status === "denied") return { ...DENIED, status };
  if (status === "blocked")
    return { status, state: "attention", summary: "Your rules have it switched off, so it did not run." };
  if (status === "expired")
    return {
      status,
      state: "ended",
      summary: approvedBy
        ? "The approval lapsed before it started, so it did not run."
        : "Nobody decided in time, so it did not run.",
    };
  const later = status === "approved" ? " It has not started yet." : "";
  if (approvedBy === "owner") return { ...APPROVED, status: "approved", summary: `You approved it.${later}` };
  if (approvedBy) return { status: "allowed", state: "done", summary: `${approvals[approvedBy]}.${later}` };
  return {
    status: "approved",
    state: "done",
    summary: `${permissionId ? "A permission allowed it." : "It was approved. By what was not recorded."}${later}`,
  };
}

function actionEntries(record: ActionRecord): Entry[] {
  const { id, kind, status, createdAt, updatedAt, connector, events = [] } = record;
  const started = events.findLast(({ what }) => what === "Started");
  const ran = Object.hasOwn(RESULTS, status);
  const through = fact("Through", connector === "local" ? "This computer" : "Another computer");
  return entriesOf({
    source: "actions",
    id,
    title: Object.hasOwn(TITLES, kind) ? TITLES[kind] : "Local action",
    origin: originOf(record.origin),
    approval: {
      ...allowance(record),
      at: createdAt,
      evidence: [
        through,
        ...(events.length
          ? events.slice(-20).map(({ at, what }) => time(brief(what), at))
          : [time("Requested", createdAt), time("Last change", updatedAt)]),
      ],
    },
    ...(ran
      ? {
          result: {
            status,
            ...meaningOf(RESULTS, status),
            at: updatedAt,
            evidence: [
              through,
              ...(started ? [time("Started", started.at)] : []),
              ...(status === "running" ? [] : [time("Result recorded", updatedAt)]),
            ],
          },
        }
      : {}),
    links: [page("Open in Actions", `/desk#actions/${encodeURIComponent(id)}`)],
  });
}

export const actions: Source = {
  id: "actions",
  name: "Actions on this computer",
  plugin: "actions",
  keeps: "All open requests and the last 100 settled ones",
  async read({ get }) {
    const found = await get<{ actions: ActionRecord[] }>("/actions");
    return found ? found.actions.flatMap(actionEntries) : "missing";
  },
};

// ---- Connected apps ----

type AppRequest = {
  id: string;
  name: string;
  toolkit: string;
  status: string;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
};
/**
 * The part of the connections plugin's record that is shown. It is only read here: the plugin's one route with settled
 * requests also asks Composio about every app, and looking at a history must not contact anybody.
 */
const Requests = defineDoc<{ requests: AppRequest[] }>({
  kind: "zorro.connections",
  version: 1,
  scope: "session",
  initial: () => ({ requests: [] }),
  checkpointWhen: () => false,
});

const APP_DECISIONS: Record<string, Meaning> = {
  pending: PENDING,
  approved: { state: "done", summary: "You approved it. It has not started yet." },
  denied: DENIED,
  expired: { state: "ended", summary: "It lapsed before it started, so it did not run." },
  revoked: { state: "ended", summary: "You changed the app’s permissions first, so it did not run." },
};

function appEntries(request: Readonly<AppRequest>, now: number): Entry[] {
  const { id, name, toolkit, createdAt, updatedAt, expiresAt } = request;
  // As the plugin does: it marks what has lapsed only when it next changes something.
  const lapsed = ["pending", "approved"].includes(request.status) && expiresAt <= now;
  const status = lapsed ? "expired" : request.status;
  const ran = Object.hasOwn(RESULTS, status);
  const app = fact("App", toolkit);
  return entriesOf({
    source: "connections",
    id,
    title: brief(`${name} in ${toolkit}`),
    origin: UNRECORDED,
    approval: {
      status: ran ? "approved" : status,
      ...(ran ? APPROVED : meaningOf(APP_DECISIONS, status)),
      at: createdAt,
      evidence: [
        app,
        time("Requested", createdAt),
        ...(lapsed
          ? [time("Lapsed", expiresAt)]
          : updatedAt > createdAt && !ran
            ? [time("Last change", updatedAt)]
            : []),
      ],
    },
    ...(ran
      ? {
          result: {
            status,
            ...meaningOf(RESULTS, status),
            at: updatedAt,
            evidence: [app, time(status === "running" ? "Started" : "Result recorded", updatedAt)],
          },
        }
      : {}),
    links: [page("Open in Connections", `/connections#request-${encodeURIComponent(id)}`)],
  });
}

export const connections: Source = {
  id: "connections",
  name: "Connected apps",
  plugin: "connections",
  keeps: "The last 200 requests. Reads that your permissions allow at once are not recorded",
  async read({ zorro, now }) {
    const state = await zorro.harness.snapshot(Requests, zorro.ctx);
    return (state?.requests ?? []).flatMap((request) => appEntries(request, now));
  },
};

// ---- Workspace commands ----

type Command = {
  id: string;
  status: string;
  createdAt: number;
  updatedAt: number;
  exitCode?: number;
  /** Recorded only once the command ran, also when it printed nothing. */
  output?: string;
};
const COMMAND_RESULTS: Record<string, Meaning> = {
  running: RESULTS.running!,
  succeeded: { state: "done", summary: "The command ended without an error code." },
  failed: { state: "attention", summary: "The command failed, ran out of time or could not be started." },
  stopped: { state: "ended", summary: "You stopped the command. It may have changed something before that." },
  interrupted: {
    state: "attention",
    summary: "Zorro shut down while the command ran. Check what it did before you repeat it.",
  },
};
const COMMAND_DECISIONS: Record<string, Meaning> = {
  pending: PENDING,
  approved: { state: "done", summary: "You approved it. It has not started yet." },
  denied: DENIED,
  expired: { state: "ended", summary: "Nobody decided in time, so it did not run." },
  interrupted: {
    state: "attention",
    summary: "Zorro restarted before it was finished. Whether it had started is told in Workspace.",
  },
};

function commandEntries({ id, status, createdAt, updatedAt, exitCode, output }: Command): Entry[] {
  const ran = Object.hasOwn(COMMAND_RESULTS, status) && (status !== "interrupted" || output !== undefined);
  return entriesOf({
    source: "workspace",
    id,
    title: "Run a command in the workspace",
    origin: UNRECORDED,
    approval: {
      status: ran ? "approved" : status,
      ...(ran ? APPROVED : meaningOf(COMMAND_DECISIONS, status)),
      at: createdAt,
      evidence: [
        time("Requested", createdAt),
        ...(ran || updatedAt <= createdAt ? [] : [time("Last change", updatedAt)]),
      ],
    },
    ...(ran
      ? {
          result: {
            status,
            ...meaningOf(COMMAND_RESULTS, status),
            at: updatedAt,
            evidence: [
              time(status === "running" ? "Started" : "Result recorded", updatedAt),
              ...(exitCode === undefined ? [] : [count("Exit code", exitCode)]),
            ],
          },
        }
      : {}),
    links: [page("Commands in Workspace", "/workspace")],
  });
}

export const workspace: Source = {
  id: "workspace",
  name: "Workspace commands",
  plugin: "workspace",
  keeps: "The last 50 commands",
  async read({ get }) {
    const found = await get<{ commands: { enabled: boolean; runs: Command[] } }>("/workspace/activity");
    if (!found) return "missing";
    const { enabled, runs } = found.commands;
    // Commands from before they were switched off did happen.
    return enabled || runs.length ? runs.flatMap(commandEntries) : "off";
  },
};

// ---- Per-machine commands ----

const MACHINE_RESULTS = {
  running: RESULTS.running!,
  succeeded: { state: "done", summary: "The command exited successfully." },
  failed: { state: "attention", summary: "The command failed. See the machine history for details." },
  uncertain: RESULTS.uncertain!,
} satisfies Record<string, Meaning>;

function machineEntries(run: MachineRequests["runs"][number]): Entry[] {
  const { id, status, source, transport, startedAt, decidedAt, exitCode } = run;
  const created = Date.parse(run.requestedAt);
  const updated = Date.parse(run.updatedAt);
  const decision = decidedAt ? Date.parse(decidedAt) : undefined;
  // A later change of destination or an expired approval can prevent the launch altogether.
  const ran = !!startedAt && Object.hasOwn(MACHINE_RESULTS, status);
  const origin: Origin =
    source === "schedule"
      ? UNATTENDED.schedule!
      : source === "owner"
        ? { by: "owner", text: "Requested on the Machines page" }
        : { by: "zorro", text: "Proposed by Zorro in chat" };
  const approval: Meaning =
    status === "pending"
      ? PENDING
      : status === "denied"
        ? DENIED
        : status === "expired"
          ? {
              state: "ended",
              summary:
                decision !== undefined
                  ? "Your approval expired before the command started."
                  : "The request expired without a decision.",
            }
          : status === "blocked"
            ? { state: "attention", summary: "The machine or its rules changed. The command was blocked." }
            : status === "approved" || ran
              ? APPROVED
              : meaningOf({}, status);
  return entriesOf({
    source: "machines",
    id,
    origin,
    title: transport === "ssh" ? "Run a command over SSH" : "Run a command on the backend",
    approval: {
      ...approval,
      status: ran ? "approved" : status,
      at: decision ?? created,
      evidence: [
        fact("Machine", run.machineLabel),
        time("Requested", created),
        ...(decision === undefined ? [] : [time(status === "denied" ? "Declined" : "Approved", decision)]),
        ...(status === "expired" || status === "blocked" ? [time("Ended", updated)] : []),
      ],
    },
    ...(ran
      ? {
          result: {
            status,
            ...meaningOf(MACHINE_RESULTS, status),
            at: updated,
            evidence: [
              time("Started", Date.parse(startedAt)),
              ...(run.endedAt ? [time("Ended", Date.parse(run.endedAt))] : []),
              ...(exitCode === undefined ? [] : [count("Exit code", exitCode)]),
            ],
          },
        }
      : {}),
    links: [page("Open machine operation", machineLink(id))],
  });
}
export const machines: Source = {
  id: "machines",
  name: "Machine commands",
  plugin: "machines",
  keeps: "Open operations and recent results per machine",
  async read({ get }) {
    const found = await get<MachineRequests>("/machines/requests");
    if (!found) return "missing";
    return found.enabled || found.runs.length ? found.runs.flatMap(machineEntries) : "off";
  },
};

// ---- Steps in the browser ----

const STEPS: Record<Step["kind"], string> = {
  navigate: "Open a page in Zorro’s browser",
  click: "Click in Zorro’s browser",
  type: "Fill in a field in Zorro’s browser",
  download: "Download in Zorro’s browser",
  question: "Question from Zorro’s browser",
  blocked: "A site turned Zorro’s browser away",
  owner: "You used Zorro’s browser",
};
const STEP_STATUS: Record<Step["status"], Meaning> = {
  waiting: PENDING,
  denied: DENIED,
  expired: { state: "ended", summary: "Nobody answered in time, so it was not done." },
  running: RESULTS.running!,
  done: { state: "done", summary: "The step was carried out. The page may still have refused it." },
  failed: { state: "attention", summary: "The step did not work." },
  stopped: { state: "ended", summary: "It was stopped before the step was taken." },
  uncertain: {
    state: "attention",
    summary: "It was stopped in the middle of the step, and nobody knows how far it came.",
  },
};

/** The browser keeps one record for a step, so the decision and the result stay in one entry here too. */
function stepEntry({ id, at, kind, site, status, allowed }: Step): Entry {
  return {
    key: approvalKey("computer", id),
    kind: ["waiting", "denied", "expired"].includes(status) ? "approval" : "action",
    source: "computer",
    at,
    title: Object.hasOwn(STEPS, kind) ? STEPS[kind] : "Step in Zorro’s browser",
    status,
    ...meaningOf(STEP_STATUS, status),
    ...(kind === "owner" ? { summary: "You did this yourself." } : {}),
    ...(kind === "question" && status === "done" ? { summary: "You answered, or took over yourself." } : {}),
    origin:
      kind === "owner"
        ? { by: "owner", text: "You did it yourself" }
        : { by: "zorro", text: "From a browser task" },
    evidence: [
      time("Recorded", at),
      ...(site ? [fact("Site", site)] : []),
      ...(allowed ? [fact("Allowed by", allowed)] : []),
    ],
    links: [page("Open Computer", "/computer")],
  };
}

export const computer: Source = {
  id: "computer",
  name: "Zorro’s browser",
  plugin: "computer",
  keeps: "The last 100 steps",
  async read({ get }) {
    const found = await get<{ enabled: boolean; log?: Step[] }>("/computer/state");
    if (!found) return "missing";
    return found.enabled ? (found.log ?? []).map(stepEntry) : "off";
  },
};
