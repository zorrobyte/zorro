/** What a tool does to the browser: only for a running task, in Zorro's turn, and allowed by the owner. */
import type { Context } from "@earendil-works/chord/context";
import type { ToolExecutionApi, ToolExecutionResult } from "@earendil-works/pi-durable";
import { say } from "../../src/plugin.ts";
import type { Browser } from "./browser.ts";
import type { Desk } from "./desk.ts";
import type { History } from "./history.ts";
import { blockedBy, describeTarget, type PageView, renderPage, siteOf, type Target } from "./policy.ts";
import { failure, messageOf } from "./results.ts";
import type { Session } from "./session.ts";
import type { EntryStatus, Store } from "./state.ts";

/** One thing a tool wants to do in the browser. */
export type Step = {
  kind: "navigate" | "click" | "type" | "download";
  /** Every site it touches. */
  sites: string[];
  summary: string;
  detail?: string;
  final: boolean;
  box?: Target["box"];
  /** Whether it is still what the owner was shown. */
  unchanged(): Promise<boolean>;
  run(): Promise<string | undefined>;
};

export interface Steps {
  /** Every tool starts here: only a running task may use the browser, and only when it is Zorro's turn. */
  use(
    api: ToolExecutionApi,
    context: Context,
    work: (browser: Browser, signal: AbortSignal) => Promise<ToolExecutionResult>,
  ): Promise<ToolExecutionResult>;
  /** Reads the page and notices when its site turns Zorro away. */
  look(current: Browser): Promise<PageView>;
  /** A page for the model, after a warning when its site is blocking and before what happened on the side. */
  describe(current: Browser, page: string): string;
  /** Looks at the page and tells the model, after `lead`. */
  report(current: Browser, lead: string): Promise<ToolExecutionResult>;
  /** A step on something the last inspection found, tied to how it looks now; or why there is none. */
  onTarget(
    current: Browser,
    ref: string,
    make: (target: Target, seen: string) => Omit<Step, "unchanged" | "sites" | "box"> | string,
  ): Promise<Step | string>;
  /** Asks when it has to, checks that nothing changed meanwhile, then acts. */
  perform(current: Browser, signal: AbortSignal, step: Step, reason: string): Promise<ToolExecutionResult>;
}

export function createSteps(options: {
  owner: string;
  store: Store;
  session: Session;
  desk: Desk;
  history: History;
  closing: AbortSignal;
  /** Aborted when the owner stops the task. */
  cancelled(taskId: string): AbortSignal | undefined;
  changed(): void;
}): Steps {
  const { owner, store, session, desk, history, closing, cancelled, changed } = options;

  const turnedAway = () =>
    `${session.blocked!.site} is blocking this. ${session.blocked!.reason} Do not retry it or look for a way around it. Use browser_ask_owner to offer ${owner} to take over, or finish and report that the site blocked you.`;

  const look = async (current: Browser): Promise<PageView> => {
    // The owner's input waits meanwhile, so nothing they type can end up in what the model reads.
    const before = session.acting;
    session.acting = true;
    const view = await current.inspect().finally(() => {
      session.acting = before;
    });
    session.title = view.title;
    const site = siteOf(view.url);
    const reason = blockedBy(view);
    if (reason) {
      if (session.blocked?.site !== site)
        await history.record({
          kind: "blocked",
          site,
          summary: reason,
          status: "failed",
          ...session.ofTask(),
        });
      session.blocked = { site, reason };
    } else if (session.blocked?.site === site) session.blocked = undefined;
    changed();
    return view;
  };

  const describe = (current: Browser, page: string) =>
    [`${session.blocked ? `${turnedAway()}\n\n` : ""}${page}`, ...current.notes()].join("\n\n");

  const report = async (current: Browser, lead: string) => {
    const page = renderPage(await look(current));
    return say(`${lead}\n\n${describe(current, page)}`);
  };

  const permission = async (sites: string[]): Promise<string | undefined> => {
    const known = (await store.read())?.permissions ?? [];
    const found = sites.map((site) =>
      known.find((item) => item.site === site && (!item.taskId || item.taskId === session.task)),
    );
    if (!found.every((item) => item !== undefined)) return undefined;
    return found.some((item) => item.taskId) ? "permission for this task" : "standing permission";
  };

  return {
    look,
    describe,
    report,

    async use(api, context, work) {
      const task = (await store.read())?.tasks.find((item) => item.conversationId === api.conversationId);
      if (task?.status !== "running") return failure("This browser task has ended.");
      const stopped = cancelled(task.id);
      const signal = AbortSignal.any([
        closing,
        ...(context.abortSignal ? [context.abortSignal] : []),
        ...(stopped ? [stopped] : []),
      ]);
      session.task = task.id;
      try {
        await desk.myTurn(signal);
        return await work(await session.use(), signal);
      } catch (error) {
        return failure(signal.aborted ? "Stopped." : messageOf(error));
      }
    },

    async onTarget(current, ref, make) {
      const target = await current.target(ref);
      if (!target) return `There is no control ${ref} on the page now. Inspect it again.`;
      if (target.disabled) return `${describeTarget(target)} is disabled.`;
      const seen = describeTarget(target);
      const step = make(target, seen);
      if (typeof step === "string") return step;
      const at = current.url();
      const linked = target.href && /^https?:/.test(target.href) ? siteOf(target.href) : undefined;
      return {
        ...step,
        sites: [...new Set([siteOf(at), ...(linked ? [linked] : [])])],
        ...(target.box ? { box: target.box } : {}),
        async unchanged() {
          if (current.url() !== at) return false;
          const now = await current.target(ref);
          return (
            now !== undefined &&
            !now.disabled &&
            describeTarget(now) === seen &&
            now.submits === target.submits &&
            now.secret === target.secret
          );
        },
      };
    },

    async perform(current, signal, step, reason) {
      if (session.blocked && step.sites.includes(session.blocked.site)) return failure(turnedAway());
      let allowed = step.final ? undefined : await permission(step.sites);
      const id = await history.record({
        kind: step.kind,
        site: step.sites.at(-1)!,
        summary: step.summary,
        ...(step.detail === undefined ? {} : { detail: step.detail }),
        reason: reason.slice(0, 500),
        status: allowed ? "running" : "waiting",
        ...(allowed ? { allowed } : {}),
        ...session.ofTask(),
      });
      const end = async (status: EntryStatus, text: string, outcome = text) => {
        await history.amend(id, { status, outcome: outcome.slice(0, 500) });
        return failure(text);
      };
      const waitForReturn = async () => {
        await end("stopped", "", "You took over");
        await desk.myTurn(signal);
      };
      const afterReturn = () =>
        report(current, `${owner} took over the browser and has handed it back. The page is now:`);
      try {
        if (!allowed) {
          const { type } = await desk.ask(
            {
              id,
              kind: "approval",
              summary: step.summary,
              site: step.sites.join(", "),
              ...(step.detail === undefined ? {} : { detail: step.detail }),
              reason: reason.slice(0, 500),
              standing: !step.final,
              ...(step.box ? { box: step.box } : {}),
            },
            signal,
          );
          if (type === "deny")
            return await end(
              "denied",
              `${owner} declined this. Do not try to reach the same thing another way.`,
              "Declined",
            );
          if (type === "expired")
            return await end(
              "expired",
              `${owner} did not answer in time. Finish now and say in your report what still needs their approval.`,
              "No answer in time",
            );
          if (type === "takeover") {
            await waitForReturn();
            return afterReturn();
          }
          allowed =
            type === "once" ? owner : type === "task" ? `${owner}, for this task` : `${owner}, always`;
          await history.amend(id, { status: "running", allowed });
        }
        signal.throwIfAborted();
        if (desk.control === "owner") {
          await waitForReturn();
          return afterReturn();
        }
        session.acting = true;
        if (!(await step.unchanged()))
          return await end(
            "failed",
            "The page changed since you looked, so nothing was done. Inspect it and try again.",
            "The page changed first, so nothing was done",
          );
        const outcome = (await step.run()) ?? "Done.";
        const result = await report(current, outcome).catch((error) =>
          say(`${outcome}\n\nThe page could not be read afterwards: ${messageOf(error)}`),
        );
        const shot = await history.photograph(id, session.browser).catch(() => false);
        await history.amend(id, { status: "done", outcome, ...(shot ? { shot } : {}) });
        return result;
      } catch (error) {
        if (!signal.aborted) return end("failed", messageOf(error));
        // Stopped in the middle of a step, nobody knows how far it came.
        return end(session.acting ? "uncertain" : "stopped", "Stopped.");
      } finally {
        session.acting = false;
        changed();
      }
    },
  };
}
