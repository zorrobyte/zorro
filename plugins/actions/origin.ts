/** Works out who a proposal traces back to. Reads committed records only, never anything the model says. */
import { type ConversationId, LiveDoc, type TaskId, type Tx } from "@earendil-works/pi-durable";
import { hasChat } from "../chat/owner.ts";
import { APP } from "../chat/threads.ts";

export type Origin = {
  /** The owner's own messages in one of their chats, and nothing else, started the work. */
  attended: boolean;
  /** Identifies one request or one unattended firing, for grants that cover "this task". */
  task: string;
  source: string;
  conversation?: number;
  /** The start of the message that led to the proposal. */
  text?: string;
  at?: number;
};

const EXCERPT = 300;

export function excerpt(text: string, max = EXCERPT): string {
  const clean = text.trim();
  // A cut through a surrogate pair would not be valid JSON text.
  return clean.length > max ? `${clean.slice(0, max).replace(/[\uD800-\uDBFF]$/, "")}…` : clean;
}

/**
 * `inherited` gives the origin of an earlier approved action: the run that reports its outcome continues the task which
 * proposed it, as long as that is in the same conversation.
 */
export async function originOf(
  tx: Tx,
  taskId: TaskId,
  main: ConversationId,
  inherited: (actionId: string) => Origin | undefined,
): Promise<Origin> {
  const conversation = (await tx.task(taskId))?.conversationId;
  if (conversation === undefined) return { attended: false, task: `call:${taskId}`, source: "unknown" };
  const { run } = await tx.doc(LiveDoc, conversation);
  // A model only calls tools during a run, so without one the host called the tool itself.
  if (!run)
    return { attended: conversation === main, task: `call:${taskId}`, source: "direct call", conversation };

  const origins: Origin[] = [];
  for (const id of [...run.inputs]) {
    const submission = await tx.submission(id);
    const entry = submission?.entry === undefined ? undefined : await tx.entry(submission.entry);
    const data = (entry?.kind === "zorro.message" ? entry.data : undefined) as
      | { text?: unknown; source?: unknown; via?: unknown; at?: unknown; action?: unknown }
      | undefined;
    const earlier =
      data?.source === "actions" && typeof data.action === "string" ? inherited(data.action) : undefined;
    origins.push(
      earlier?.conversation === conversation
        ? { ...earlier }
        : {
            // The main chat also takes the owner's messages from a channel. Any other chat only has the app's.
            attended: data?.source === "owner" && (conversation === main || data.via === APP),
            task: `request:${id}`,
            source: typeof data?.source === "string" ? data.source : "background work",
            ...(typeof data?.text === "string" ? { text: excerpt(data.text) } : {}),
            ...(typeof data?.at === "number" ? { at: data.at } : {}),
          },
    );
  }
  // One input the owner did not write is enough to treat the whole run as unattended.
  const first = origins.find((origin) => !origin.attended) ?? origins[0];
  if (!first) return { attended: false, task: `call:${taskId}`, source: "background work", conversation };
  const attended = first.attended && (await hasChat(tx, main, conversation));
  return { ...first, attended, conversation };
}
