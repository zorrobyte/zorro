/** The plugin without a browser: it says why, and ends what an earlier start left running. */
import type { PluginParts, Zorro } from "../../src/plugin.ts";
import { json, page, refuse } from "./http.ts";
import { messageOf } from "./results.ts";
import { openStore } from "./state.ts";

const POSTS =
  "decide answer control input dialog stop clear import revoke file/delete upload/start upload/send upload/cancel".split(
    " ",
  );

/** `wanted` tells a mistake in the settings, which is logged, from a browser nobody asked for. */
export function disabledPlugin(zorro: Zorro, problem: string, wanted: boolean): PluginParts {
  const { ctx } = zorro;
  const store = openStore(zorro);
  const off = () => refuse(problem, 409);
  return {
    routes: {
      "GET /computer": page,
      "GET /computer/state": () => json({ enabled: false, problem }),
      "GET /computer/live": off,
      ...Object.fromEntries(POSTS.map((name) => [`POST /computer/${name}`, off])),
    },
    async start() {
      if (wanted) zorro.log("computer", problem);
      const left = (await store.read())?.tasks.filter((task) => task.status === "running");
      if (!left?.length) return;
      await store.commit(({ tasks }) => {
        for (const task of tasks)
          if (task.status === "running")
            Object.assign(task, {
              status: "failed",
              result: "The browser was switched off.",
              endedAt: Date.now(),
            });
      });
      // Aborting settles once the harness runs, which is after every plugin has started.
      for (const task of left)
        void zorro.harness
          .conversation(task.conversationId, ctx)
          .then((conversation) => conversation?.abort(ctx))
          .catch((error) => zorro.log("computer", messageOf(error)));
    },
  };
}
