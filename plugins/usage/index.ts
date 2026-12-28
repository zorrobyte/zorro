/**
 * What the models used, for the owner and for programs: a summary at /usage, and the details at /usage/data.
 *
 * It keeps no records of its own. There is no page either: the one at /tasks shows usage. Looking contacts no server;
 * POST /status/check does that.
 */
import { type Config, findModel, sharedKeys, thinkingLevelsOf } from "../../src/config.ts";
import type { Plugin } from "../../src/plugin.ts";
import { sendJson } from "../actions/json.ts";
import { modelServer } from "../status/health.ts";
import { activityOf, type UsageRecord } from "./ledger.ts";
import { pricesOf, readUsage } from "./read.ts";

/** How the model in use is set up and how its answers ended. Holds no address and no key. */
export function diagnose(config: Config, records: readonly UsageRecord[]) {
  const server = modelServer(config);
  const settings = findModel(config, config.model);
  const problems = sharedKeys(config).map(
    ({ key, providers }) => `${providers.join(" and ")} are different servers but both get ${key}.`,
  );
  if (typeof server === "string") problems.unshift(server);
  return {
    id: config.model,
    thinking: config.thinking,
    ...(typeof server === "string" ? {} : { location: server.separate ? "separate server" : "this machine" }),
    ...(settings
      ? {
          settings: {
            context: settings.context,
            maxOutput: settings.maxOutput ?? null,
            images: settings.images ?? false,
            reasoning: settings.reasoning !== false,
            thinkingLevels: thinkingLevelsOf(settings),
            tags: settings.tags ?? [],
            /** Dollars per million tokens, or null when the price is not known. */
            price: pricesOf(config)(config.model) ?? null,
          },
        }
      : {}),
    /** Over the last 30 days. */
    activity: activityOf(records, config.model),
    problems,
  };
}

const usage: Plugin = (zorro) => ({
  routes: {
    "GET /usage": async () => {
      const { report } = await readUsage(zorro);
      const { generatedAt, timezone, complete, periods, allTime } = report;
      return sendJson({
        generatedAt,
        timezone,
        complete,
        periods: periods.map(({ id, from, to, total }) => ({ id, from, to, ...total })),
        allTime: allTime.total,
      });
    },
    "GET /usage/data": async () => {
      const { report, records } = await readUsage(zorro);
      return sendJson({ ...report, model: diagnose(zorro.config, records) });
    },
  },
});

export default usage;
