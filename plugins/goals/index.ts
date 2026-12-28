/** What the owner is working towards, always in view of the assistant. */
import type { Context } from "@earendil-works/chord/context";
import { defineDoc, defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { bool, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { liveSection } from "../../src/live-section.ts";
import { type Plugin, say } from "../../src/plugin.ts";
import { deleteGoal, planDeletion } from "./deletion.ts";
import {
  changeExecution,
  checkExecution,
  type ExecutionAction,
  suspendExecutions,
  viewExecution,
} from "./execution.ts";
import {
  type Change,
  changeNote,
  describeGoals,
  type Failure,
  type Goal,
  Goals,
  LINK_KINDS,
  type LinkKind,
  linkGoal,
  type Moment,
  mutedIds,
  muteGoal,
  type Origin,
  resolveGoal,
  STATUSES,
  type Status,
  saveGoal,
  unlinkGoal,
  viewGoals,
} from "./model.ts";

export type { GoalJobs } from "./deletion.ts";
export { type Goal, Goals, mutedIds, viewGoals } from "./model.ts";

type Outcome = { id: string } | Failure;

/** What a tool call did, so running it again after a restart changes nothing. */
const GoalSave = defineDoc<{ saved?: true; id?: string }>({
  kind: "zorro.goals.save",
  version: 1,
  scope: "task",
  initial: () => ({}),
  checkpointWhen: () => false,
});

const OWNER: Origin = { by: "owner" };
const refuse = ({ error, status }: Failure) => Response.json({ error }, { status });
const invalid = () => refuse({ error: "Invalid goal", status: 400 });

const isText = (value: unknown): value is string => typeof value === "string";
const isOptionalText = (value: unknown): value is string | undefined => value === undefined || isText(value);
const isStatus = (value: unknown): value is Status => STATUSES.some((status) => status === value);
const isLinkKind = (value: unknown): value is LinkKind => LINK_KINDS.some((kind) => kind === value);

async function readBody(request: Request): Promise<Record<string, unknown> | undefined> {
  const body: unknown = await request.json().catch(() => undefined);
  return typeof body === "object" && body !== null && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : undefined;
}

const plugin: Plugin = (zorro) => {
  const moment = (): Moment => ({ at: Date.now(), label: zorro.now() });
  if (zorro.services) zorro.services.goalExecution = checkExecution;

  /** Applies one change by the owner and answers with the goal as it is now. */
  const change = async (work: (goals: Record<string, Goal>) => Outcome, lifecycle = false) => {
    const result = await zorro.harness.commit(async (tx) => {
      const { goals } = await tx.doc(Goals);
      const done = work(goals);
      if (lifecycle && !("error" in done))
        await suspendExecutions(tx, goals, zorro.services?.goalJobs?.execution, OWNER, moment());
      return done;
    }, zorro.ctx);
    if ("error" in result) return refuse(result);
    const saved = await zorro.harness.snapshot(Goals, zorro.ctx);
    return Response.json({ ok: true, goal: viewGoals(saved?.goals).find((goal) => goal.id === result.id) });
  };

  /** Applies one change by Zorro, once per tool call. */
  const changeOnce = async (
    api: ToolExecutionApi,
    ctx: Context,
    work: (goals: Record<string, Goal>, origin: Origin) => Outcome,
    lifecycle = false,
  ) => {
    const result = await api.commit(async (tx): Promise<Outcome> => {
      const save = await tx.doc(GoalSave, api.taskId);
      if (save.saved) return { id: save.id ?? "" };
      const { conversationId } = api;
      const origin: Origin =
        conversationId === undefined ? { by: "zorro" } : { by: "zorro", conversation: conversationId };
      const { goals } = await tx.doc(Goals);
      const done = work(goals, origin);
      if ("error" in done) return done;
      if (lifecycle)
        await suspendExecutions(tx, goals, zorro.services?.goalJobs?.execution, origin, moment());
      save.saved = true;
      save.id = done.id;
      return done;
    }, ctx);
    if ("error" in result) return { ...say(result.error), isError: true };
    return say(result.id ? `Saved. The goal's id is ${result.id}.` : "Saved.");
  };

  return {
    async start() {
      const jobs = zorro.services.goalJobs?.execution;
      if (!jobs) return;
      await zorro.harness.commit(async (tx) => {
        const { goals } = await tx.doc(Goals);
        await suspendExecutions(tx, goals, jobs, OWNER, moment(), true);
      }, zorro.ctx);
    },
    routes: {
      "GET /goals": async () =>
        Response.json({ goals: viewGoals((await zorro.harness.snapshot(Goals, zorro.ctx))?.goals) }),

      "POST /goals": async (request) => {
        const body = await readBody(request);
        if (!body) return invalid();
        const { id, title, why, next, summary, note, status, parent, create } = body;
        if (
          !isOptionalText(id) ||
          !isOptionalText(title) ||
          !isOptionalText(why) ||
          !isOptionalText(next) ||
          !isOptionalText(summary) ||
          !isOptionalText(note) ||
          !(status === undefined || isStatus(status)) ||
          !(parent === null || isOptionalText(parent)) ||
          !(create === undefined || typeof create === "boolean")
        )
          return invalid();
        const main = parent === "" ? null : parent;
        const wanted: Change = { title, why, next, summary, note, status, parent: main };
        return change(
          (goals) => saveGoal(goals, { id, create }, wanted, OWNER, moment()),
          status !== undefined || parent !== undefined,
        );
      },

      "GET /goals/execution": async (request) => {
        const id = new URL(request.url).searchParams.get("id");
        if (!id) return invalid();
        const result = await viewExecution(zorro, id);
        return "error" in result ? refuse(result) : Response.json(result);
      },

      "POST /goals/execution": async (request) => {
        const body = await readBody(request);
        if (!body || !isText(body.id)) return invalid();
        const { id, action, task, cron } = body;
        let command: ExecutionAction;
        if (action === "save" && isText(task) && isText(cron)) command = { action, task, cron };
        else if (action === "pause" || action === "resume" || action === "run") command = { action };
        else return refuse({ error: "Give an execution action and its required settings.", status: 400 });
        const result = await changeExecution(zorro, id, command, moment());
        return "error" in result ? refuse(result) : Response.json(result);
      },

      "POST /goals/link": async (request) => {
        const body = await readBody(request);
        if (!body || !isText(body.id) || !isText(body.ref) || !isLinkKind(body.kind)) return invalid();
        const { id, ref, kind, title, owned } = body;
        if (!isOptionalText(title) || !(owned === undefined || typeof owned === "boolean")) return invalid();
        return change((goals) => linkGoal(goals, id, { kind, ref, title, owned }, OWNER, moment()));
      },

      "POST /goals/unlink": async (request) => {
        const body = await readBody(request);
        if (!body || !isText(body.id) || !isText(body.ref) || !isLinkKind(body.kind)) return invalid();
        const { id, ref, kind } = body;
        return change((goals) => unlinkGoal(goals, id, { kind, ref }, OWNER, moment()));
      },

      "POST /goals/mute": async (request) => {
        const body = await readBody(request);
        if (!body || !isText(body.id) || typeof body.muted !== "boolean") return invalid();
        const { id, muted } = body;
        return change((goals) => muteGoal(goals, id, muted, OWNER, moment()), muted);
      },

      "POST /goals/note": async (request) => {
        const body = await readBody(request);
        if (!body || !isText(body.id) || !isText(body.note) || !isText(body.text)) return invalid();
        const { id, note, text } = body;
        return change((goals) => changeNote(goals, id, note, text, moment()));
      },

      "POST /goals/note/delete": async (request) => {
        const body = await readBody(request);
        if (!body || !isText(body.id) || !isText(body.note)) return invalid();
        const { id, note } = body;
        return change((goals) => changeNote(goals, id, note, null, moment()));
      },

      /** Changes nothing. The token it gives confirms the deletion. */
      "POST /goals/delete/preview": async (request) => {
        const body = await readBody(request);
        if (!body || !isText(body.id)) return invalid();
        const { id } = body;
        const plan = await zorro.harness.commit(
          async (tx) => planDeletion(tx, (await tx.doc(Goals)).goals, id, zorro.services.goalJobs),
          zorro.ctx,
        );
        return "error" in plan ? refuse(plan) : Response.json(plan);
      },

      "POST /goals/delete": async (request) => {
        const body = await readBody(request);
        if (!body || !isText(body.id)) return invalid();
        const { id, confirm } = body;
        if (!isText(confirm)) return refuse({ error: "Confirm what is deleted first.", status: 400 });
        const done = await zorro.harness.commit(
          async (tx) => deleteGoal(tx, (await tx.doc(Goals)).goals, id, confirm, zorro.services.goalJobs),
          zorro.ctx,
        );
        return "error" in done ? refuse(done) : Response.json({ ok: true, deleted: done });
      },
    },
    extension: {
      hooks: [
        // Not a stored section: a goal that was changed or deleted must not stay in later requests.
        liveSection(zorro, "goals", async ({ read }, ctx) => {
          const goals = viewGoals((await read.snapshot(Goals, ctx))?.goals);
          const quiet = mutedIds(goals).size
            ? " Do not bring up muted goals yourself; help with one when they do. Only they can mute or unmute, on the Goals page."
            : "";
          return `${zorro.config.owner}'s goals. Keep them current with goal_save: when they mention something they want to achieve, make progress, or change their mind. A goal is a record: saving one schedules nothing, so set a reminder or recurring job only when they ask for it. Only the owner can enable recurring goal execution on the Goals page. A finished task run does not establish that a goal has been achieved.${quiet}\n${describeGoals(goals) || "(none yet)"}`;
        }),
      ],
      tools: [
        defineTool({
          name: "goal_save",
          description:
            "Add a goal, or update the one with this title. Only the fields you give change. It does not schedule any work.",
          parameters: obj({
            title: str({ description: "Short title; reuse the exact title to update" }),
            id: opt(str({ description: "The goal's id. Only needed to give a goal a new title" })),
            why: opt(str()),
            next: opt(str({ description: "The next concrete step" })),
            summary: opt(
              str({
                description:
                  "Where the goal stands, in a few sentences. Replaces the summary; earlier ones are kept",
              }),
            ),
            note: opt(str({ description: "Progress or something learned, added to the goal's history" })),
            status: opt(oneOf(STATUSES, { description: "done when achieved, dropped when given up" })),
            parent: opt(
              str({
                description:
                  "Id or title of the main goal this is a part of; empty to make it a goal of its own. Subgoals have no subgoals",
              }),
            ),
          }),
          replay: "safe",
          execute: ({ id, parent, ...fields }, api, ctx) =>
            changeOnce(
              api,
              ctx,
              (goals, origin) => {
                const main = parent ? resolveGoal(goals, parent) : null;
                if (main === undefined) return { error: "The main goal does not exist.", status: 404 };
                const wanted: Change = parent === undefined ? fields : { ...fields, parent: main };
                return saveGoal(goals, { id }, wanted, origin, moment());
              },
              fields.status !== undefined || parent !== undefined,
            ),
        }),
        defineTool({
          name: "goal_link",
          description:
            "Link something that already exists to a goal, or remove the link: a scheduled task, a document in the library or a space. It creates and deletes nothing else.",
          parameters: obj({
            goal: str({ description: "The goal's id or exact title" }),
            kind: oneOf(LINK_KINDS),
            ref: str({ description: "The id of the task, document or space" }),
            title: opt(str({ description: "Its title" })),
            remove: opt(bool()),
          }),
          replay: "safe",
          execute: ({ goal, kind, ref, title, remove }, api, ctx) =>
            changeOnce(api, ctx, (goals, origin) => {
              const id = resolveGoal(goals, goal);
              if (!id) return { error: "There is no goal with that id or title.", status: 404 };
              return remove
                ? unlinkGoal(goals, id, { kind, ref }, origin, moment())
                : linkGoal(goals, id, { kind, ref, title }, origin, moment());
            }),
        }),
      ],
    },
  };
};
export default plugin;
