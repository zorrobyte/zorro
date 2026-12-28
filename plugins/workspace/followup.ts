/** Tells the owner's chat that asked how an approved command ended. Never the command, its output or a path. */
import type { Tx } from "@earendil-works/pi-durable";
import type { Zorro } from "../../src/plugin.ts";
import { deliveryChat, ownerChat } from "../chat/owner.ts";
import { originFrom, type RequestOrigin, sameAsker } from "../connections/followup.ts";
import type { Trace } from "../connections/trace.ts";

export type CommandOrigin = RequestOrigin & {
  source: string;
  tasks: string[];
  untraced: boolean;
  occurrence?: string;
};

export function commandOrigin(trace: Trace): CommandOrigin | undefined {
  const origin = originFrom(trace);
  if (!origin) return undefined;
  const { current, source, tasks, untraced } = trace;
  return {
    ...origin,
    source,
    tasks: tasks.map(({ id }) => id),
    untraced,
    ...(current ? { occurrence: JSON.stringify([current.id, current.version, current.run]) } : {}),
  };
}

/** Whether two calls continue the same work in the same conversation, so that they can share one request. */
export function sameOrigin(a: CommandOrigin | undefined, b: CommandOrigin | undefined): boolean {
  if (!a || !b) return false;
  return (
    sameAsker(a, b) &&
    a.source === b.source &&
    a.occurrence === b.occurrence &&
    a.untraced === b.untraced &&
    a.tasks.length === b.tasks.length &&
    a.tasks.every((task) => b.tasks.includes(task))
  );
}

/** Brings the report, in the commit that stores the outcome, so that neither happens twice. */
export type Tell = (tx: Tx, status: string) => Promise<void>;

/** Finds out whom to tell, if anyone. A commit cannot look up conversations, so this comes before it. */
export function createFollowUps(zorro: Zorro, signal: AbortSignal) {
  const report = (id: string, status: string, { tasks, untraced }: CommandOrigin) => {
    const text = `The owner approved a workspace command, and it has ended. Command ${id} status: ${status}. (Not written by ${zorro.config.owner}.) Use workspace_run_status with this id for details. Do not run the same command again. Continue the task if a step is left, otherwise tell them the outcome in a sentence.`;
    const data = { text, source: "workspace", at: Date.now(), command: id, tasks: [...tasks], untraced };
    return {
      ...zorro.message(text, "workspace"),
      entry: { kind: "zorro.message", data },
      whenBusy: "followUp" as const,
      requestId: `workspace:${id}`,
      // The command has run, so stopping other work must not lose the news of it.
      onAbort: "keep" as const,
    };
  };

  return async (id: string, origin: CommandOrigin | undefined): Promise<Tell | undefined> => {
    // Only the owner's own message in one of their chats leads to a report. The host and background work get none.
    if (!origin?.attended || origin.direct) return undefined;
    const chat = await ownerChat(zorro, origin.conversation).catch((error: unknown) => {
      zorro.log("workspace", `could not find the chat that asked: ${String(error)}`);
      return undefined;
    });
    if (!chat) return undefined;
    return async (tx, status) => {
      if (signal.aborted) return;
      try {
        // Main would take over for a chat that is gone by now or belongs to a channel. Here nobody does.
        const target = await deliveryChat(zorro, tx, chat);
        if (target.id === chat.id) await target.admit(tx, report(id, status, origin));
      } catch (error) {
        // The outcome matters more than telling the conversation about it.
        zorro.log("workspace", `could not continue the conversation: ${String(error)}`);
      }
    };
  };
}
