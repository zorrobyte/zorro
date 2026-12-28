/** Runs of tasks, changes to tasks, and work by specialists. */
import { type Change, History, type Outcome, type Run } from "../schedule/state.ts";
import { approvalKey } from "./requests.ts";
import {
  brief,
  count,
  type Entry,
  entryLink,
  type Link,
  type Meaning,
  meaningOf,
  page,
  type Source,
  type SourceId,
  time,
} from "./types.ts";

// ---- Tasks ----

const OUTCOMES: Record<Outcome, Meaning> = {
  running: { state: "active", summary: "It started, and no end is recorded yet." },
  retrying: { state: "waiting", summary: "An attempt failed. It will be tried again." },
  done: { state: "done", summary: "It ended with an answer, and no step that counts failed." },
  submitted: {
    state: "done",
    summary:
      "The run ended, but something it asked for was not finished by then. That has a record of its own.",
  },
  blocked: { state: "attention", summary: "It ended, but your rules refused what it asked for." },
  failed: { state: "attention", summary: "It ended with a failure." },
  uncertain: {
    state: "attention",
    summary: "It broke off and may already have changed something. Check before you repeat it.",
  },
  exhausted: { state: "attention", summary: "Every allowed attempt failed." },
  stopped: { state: "ended", summary: "It was stopped before it finished." },
  cancelled: { state: "ended", summary: "It was cancelled before it finished." },
};

/** Where a run's requests are recorded, by the address the schedule keeps with them. */
const REQUESTED: Record<string, { label: string; source: SourceId }> = {
  "/desk#actions": { label: "Actions", source: "actions" },
  "/connections": { label: "Connections", source: "connections" },
  "/workspace": { label: "Workspace", source: "workspace" },
  "/computer": { label: "Computer", source: "computer" },
  "/machines": { label: "Machines", source: "machines" },
};

const requestLinks = (run: Readonly<Run>): Link[] =>
  (run.requests ?? []).flatMap(({ href, id }): Link[] => {
    const known = Object.hasOwn(REQUESTED, href) ? REQUESTED[href] : undefined;
    if (!known) return [];
    return id === undefined
      ? [page(known.label, href)]
      : [entryLink("What it asked for", approvalKey(known.source, id))];
  });

function runEntry(run: Readonly<Run>): Entry {
  const manual = run.trigger === "manual";
  return {
    key: `jobs:run:${run.id}`,
    kind: "job",
    source: "jobs",
    at: run.startedAt,
    title: brief(run.title),
    status: run.outcome,
    ...meaningOf(OUTCOMES, run.outcome),
    origin: manual
      ? { by: "owner", text: "You asked for this run" }
      : { by: "schedule", text: "Its scheduled time had come" },
    evidence: [
      time(manual ? "Asked for" : "Due", run.dueAt),
      time("Started", run.startedAt),
      ...(run.endedAt === undefined ? [] : [time("Ended", run.endedAt)]),
      count("Attempts", run.attempts),
      ...(run.calls === undefined ? [] : [count("Steps in the transcript", run.calls)]),
      ...(run.failedCalls === undefined ? [] : [count("Steps that failed", run.failedCalls)]),
      ...(run.missed ? [count("Later times without a run of their own", run.missed)] : []),
    ],
    links: [page("Tasks", "/tasks"), ...requestLinks(run)],
  };
}

const changeEntry = ({ id, title, at, by, what }: Readonly<Change>): Entry => ({
  key: `jobs:change:${id}`,
  kind: "job",
  source: "jobs",
  at,
  title: brief(title),
  status: what,
  state: "done",
  summary: "The task itself was changed. This is not a run.",
  origin:
    by === "owner" ? { by: "owner", text: "You changed it" } : { by: "zorro", text: "Zorro changed it" },
  evidence: [],
  links: [page("Tasks", "/tasks")],
});

/** Only the history counts. What the schedule plans, or should have done by now, is never read. */
export const jobs: Source = {
  id: "jobs",
  name: "Tasks",
  plugin: "schedule",
  keeps: "The last 500 runs and 300 changes",
  async read({ zorro }) {
    const history = await zorro.harness.snapshot(History, zorro.ctx);
    return [...(history?.runs ?? []).map(runEntry), ...(history?.changes ?? []).map(changeEntry)];
  },
};

// ---- Specialists ----

type Specialist = { id: string; role: string; status: string; at: number; starts: number; webCalls: number };

const ROLES: Record<string, string> = {
  research: "Research by a specialist",
  analysis: "Analysis by a specialist",
  writing: "Writing by a specialist",
  review: "Review by a specialist",
};
const WORK: Record<string, Meaning> = {
  running: { state: "active", summary: "It is recorded as at work." },
  done: { state: "done", summary: "It gave a final answer. That does not mean the answer is right." },
  failed: { state: "attention", summary: "It ended without a usable answer." },
  cancelled: { state: "ended", summary: "It was stopped together with the request that asked for it." },
};

export const specialists: Source = {
  id: "specialists",
  name: "Specialists",
  plugin: "specialists",
  keeps: "The last 100 finished assignments, and all from the last hour",
  async read({ get }) {
    const found = await get<{ items: Specialist[] }>("/specialists");
    if (!found) return "missing";
    return found.items.map(({ id, role, status, at, starts, webCalls }): Entry => {
      const queued = status === "running" && starts === 0;
      return {
        key: `specialists:${id}`,
        kind: "specialist",
        source: "specialists",
        at,
        title: Object.hasOwn(ROLES, role) ? ROLES[role]! : "Work by a specialist",
        status: queued ? "queued" : status,
        ...(queued
          ? { state: "waiting" as const, summary: "It waits for its turn and has not begun." }
          : meaningOf(WORK, status)),
        origin: { by: "zorro", text: "Zorro handed it on from the chat" },
        // When it ended is not recorded, so nothing is said about it.
        evidence: [time("Assigned", at), count("Times begun", starts), count("Web requests", webCalls)],
        links: [page("Activity on the desk", "/desk#activity")],
      };
    });
  },
};
