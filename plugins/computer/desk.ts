/** Everything that waits for the owner: who has the browser, and the one question that may be open. */
import { setTimeout as delay } from "node:timers/promises";
import type { Zorro } from "../../src/plugin.ts";
import { deliveryChat, ownerChat } from "../chat/owner.ts";
import type { Target } from "./policy.ts";
import type { ConversationId } from "./state.ts";

export type Decision = "once" | "task" | "always" | "deny";
export type Outcome =
  { type: Decision | "expired" | "stopped" | "takeover" | "returned" } | { type: "answer"; text: string };

/** What Zorro is waiting for the owner to say. There is one at most: the work goes step by step. */
export type Pending = {
  id: string;
  kind: "approval" | "question";
  summary: string;
  site?: string;
  detail?: string;
  reason?: string;
  /** Whether a permission for the site may cover it. */
  standing: boolean;
  box?: Target["box"];
  expiresAt: number;
};

export interface Desk {
  readonly control: "zorro" | "owner";
  /** Settling it closes it at once: it is gone from here before `settle` returns. */
  readonly pending: (Pending & { settle(outcome: Outcome): void }) | undefined;
  /** Throws when the work is stopped. */
  ask(question: Omit<Pending, "expiresAt">, signal: AbortSignal): Promise<Outcome>;
  /** Waits until Zorro may use the browser. */
  myTurn(signal: AbortSignal): Promise<void>;
  /** The owner takes the browser. */
  take(): void;
  /** Zorro has it again. */
  release(): void;
}

export function createDesk(options: {
  zorro: Zorro;
  /** How long the owner has to answer, in milliseconds. */
  patience: number;
  /** Whether somebody has the page open, and so needs no message in the chat. */
  watched(): boolean;
  /** The conversation that asked for the work. Without one the main chat hears about questions. */
  asker?(): Promise<ConversationId | undefined>;
  changed(): void;
}): Desk {
  const { zorro, patience, watched, asker, changed } = options;
  const { owner } = zorro.config;
  let control: Desk["control"] = "zorro";
  /** Resolved when the owner hands the browser back. */
  let turn = Promise.withResolvers<void>();
  let pending: Desk["pending"];

  /** Says in the chat that asked that something waits. The answer itself is only given at /computer. */
  const nudge = async (id: string, text: string) => {
    if (watched()) return;
    const target = await ownerChat(zorro, await asker?.());
    await zorro.harness.commit(async (tx) => {
      const chat = await deliveryChat(zorro, tx, target);
      await chat.admit(tx, {
        type: "write",
        entry: { kind: "zorro.nudge", data: { text, at: Date.now(), source: "computer" } },
        requestId: `computer:nudge:${id}`,
      });
    }, zorro.ctx);
  };

  /** Undefined when time ran out. Throws when the work is stopped. */
  const patiently = async <T>(promise: Promise<T>, signal: AbortSignal): Promise<T | undefined> => {
    signal.throwIfAborted();
    const timer = new AbortController();
    try {
      return await Promise.race([
        promise,
        delay(patience, undefined, { signal: AbortSignal.any([timer.signal, signal]) }).catch((error) => {
          signal.throwIfAborted();
          throw error;
        }),
      ]);
    } finally {
      timer.abort();
    }
  };

  return {
    get control() {
      return control;
    },
    get pending() {
      return pending;
    },
    async ask(question, signal) {
      const answer = Promise.withResolvers<Outcome>();
      const mine: NonNullable<Desk["pending"]> = {
        ...question,
        expiresAt: Date.now() + patience,
        settle(outcome) {
          // Closed at once, so a second decision cannot follow the first.
          if (pending === mine) pending = undefined;
          answer.resolve(outcome);
        },
      };
      pending = mine;
      changed();
      try {
        await nudge(
          question.id,
          question.kind === "question"
            ? `I need you in the browser: ${question.summary}\n\nOpen /computer to answer or take over.`
            : `May I do this in the browser? ${question.summary}\n\nApprove or decline it at /computer.`,
        );
        return (await patiently(answer.promise, signal)) ?? { type: "expired" };
      } finally {
        if (pending === mine) pending = undefined;
        changed();
      }
    },
    async myTurn(signal) {
      const until = Date.now() + patience;
      while (control === "owner") {
        await patiently(turn.promise, signal);
        // Timers may fire a moment early.
        if (control === "owner" && Date.now() >= until - 100)
          throw new Error(
            `${owner} still has the browser. Finish now and say in your report where the work stands.`,
          );
      }
    },
    take() {
      control = "owner";
      turn = Promise.withResolvers<void>();
      // What was asked about may look different afterwards.
      if (pending?.kind === "approval") pending.settle({ type: "takeover" });
    },
    release() {
      control = "zorro";
      turn.resolve();
    },
  };
}
