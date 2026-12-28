/** Durable private reviews and paced delivery to the owner chat, with what the owner thinks of it at /feedback. */
import type { Tx } from "@earendil-works/pi-durable";
import type { Plugin } from "../../src/plugin.ts";
import { createControls } from "./controls.ts";
import { createCycle } from "./cycle.ts";
import { createRoutes } from "./http.ts";
import { createPace, isAllowed } from "./pace.ts";
import { day, eventFrom, type InitiativeEvent, minute } from "./policy.ts";
import { addEvent, Proactive, withdrawEvents } from "./state.ts";
import { createTools } from "./tools.ts";

declare module "../../src/plugin.ts" {
  interface Services {
    initiative: {
      /** Takes back the events whose ids start so, also from a running review and a message that was not sent yet. */
      withdraw(prefix: string, tx: Tx): Promise<void>;
      enqueue(event: InitiativeEvent, tx?: Tx): Promise<boolean>;
      enabled(tx?: Tx): Promise<boolean>;
    };
  }
}

export type { InitiativeEvent } from "./policy.ts";

const plugin: Plugin = (zorro, options) => {
  const every =
    options.everyMinutes === undefined ? undefined : Math.ceil(Number(options.everyMinutes) * minute);
  if (every !== undefined && (!Number.isSafeInteger(every) || every <= 0 || every > 7 * day))
    throw new Error("proactive.everyMinutes must be a positive duration of at most seven days.");
  const poll = Number(options.pollMilliseconds ?? 15_000);
  if (!Number.isSafeInteger(poll) || poll < 25 || poll > minute)
    throw new Error("proactive.pollMilliseconds must be between 25 and 60000.");

  const pace = createPace(zorro.config.timezone, options.settings ?? {});
  const { cycle, voice } = createCycle(zorro, pace, { poll, every });
  const controls = createControls(zorro, pace);

  const enqueue = async (input: InitiativeEvent, transaction?: Tx) => {
    const now = Date.now();
    const event = eventFrom(input, now);
    const add = async (tx: Tx) => addEvent(await tx.doc(Proactive), event, now);
    return transaction ? add(transaction) : zorro.harness.commit(add, zorro.ctx);
  };
  zorro.services.initiative = {
    enqueue,
    withdraw: async (prefix, tx) => withdrawEvents(await tx.doc(Proactive), prefix, Date.now()),
    enabled: async (tx) => {
      const state = tx ? await tx.doc(Proactive) : await zorro.harness.snapshot(Proactive, zorro.ctx);
      return isAllowed(pace.settingsOf(state), Date.now());
    },
  };

  return {
    privateExtension: voice,
    extension: createTools(zorro, pace, controls),
    routes: createRoutes(zorro, pace, controls, enqueue),
    start: () =>
      zorro.harness.commit(async (tx) => {
        const state = await tx.doc(Proactive);
        const task = state.taskId && (await tx.task(state.taskId));
        // A task that is being aborted runs no more phases, so it needs a successor as well.
        if (task && task.state.status !== "terminal" && !task.abortRequested) return;
        state.taskId = await tx.createTask(cycle, null, {
          conversationId: zorro.main.id,
          ownership: { kind: "conversation" },
          background: true,
        });
      }, zorro.ctx),
  };
};
export default plugin;
