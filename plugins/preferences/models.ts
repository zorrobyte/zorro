/** Which configured models can run Zorro, and with which thinking levels. */
import { getSupportedThinkingLevels, type Models } from "@earendil-works/pi-ai";
import { DEFAULT_COMPACTION_POLICY } from "@earendil-works/pi-durable";
import type { Config } from "../../src/config.ts";
import { type Preferences, THINKING, type Thinking } from "./store.ts";

export interface Choice {
  /** "provider/model" */
  id: string;
  provider: string;
  name: string;
  levels: Thinking[];
  images: boolean;
  context: number;
  /** Why it cannot be chosen, in words for the owner. */
  problem?: string;
}

export type Selection = { model: string; thinking: Thinking };

// Below this, the room kept for an answer and for recent messages does not fit, so a chat could not go on.
const MIN_CONTEXT = DEFAULT_COMPACTION_POLICY.reserveTokens + DEFAULT_COMPACTION_POLICY.keepRecentTokens;

const LABELS: Record<Thinking, string> = { off: "off", low: "low", high: "high", xhigh: "extra high" };

export function choicesOf(models: Models, config: Config): Choice[] {
  return models.getModels().map((model) => {
    const supported = getSupportedThinkingLevels(model);
    const levels = THINKING.filter((level) => supported.includes(level));
    const key = config.providers[model.provider]?.key;
    const problem =
      key && !process.env[key]
        ? `There is no key for ${model.provider}. Set ${key} in secrets.env and restart Zorro.`
        : model.contextWindow <= MIN_CONTEXT
          ? `${model.name} is configured with a context of ${model.contextWindow.toLocaleString("en-US")} tokens. Zorro needs more than ${MIN_CONTEXT.toLocaleString("en-US")}.`
          : !levels.length
            ? `${model.name} has no thinking level that Zorro can use.`
            : undefined;
    return {
      id: `${model.provider}/${model.id}`,
      provider: model.provider,
      name: model.name,
      levels,
      images: model.input.includes("image"),
      context: model.contextWindow,
      ...(problem ? { problem } : {}),
    };
  });
}

/** Why a level does not go with a model, or undefined when it does. */
export function thinkingProblem(choice: Choice | undefined, thinking: Thinking): string | undefined {
  if (!choice || choice.levels.includes(thinking)) return undefined;
  const levels = choice.levels.map((level) => LABELS[level]).join(", ");
  return `${choice.name} does not support ${LABELS[thinking]} as its thinking level. Choose from: ${levels}.`;
}

/** What to run with. Saved choices that the configuration no longer allows give way to the defaults, with a warning. */
export function settle(saved: Preferences, defaults: Selection, choices: readonly Choice[]) {
  const warnings: string[] = [];
  let model = saved.model ?? defaults.model;
  if (saved.model !== undefined && !choices.some((choice) => choice.id === saved.model)) {
    warnings.push("The model you chose is no longer configured, so the default model is in use.");
    model = defaults.model;
  }
  const choice = choices.find((candidate) => candidate.id === model);
  if (choice?.problem) warnings.push(choice.problem);

  let thinking = saved.thinking ?? defaults.thinking;
  const chosen = saved.model !== undefined || saved.thinking !== undefined;
  if (chosen && choice?.levels.length && !choice.levels.includes(thinking)) {
    thinking = choice.levels.includes(defaults.thinking) ? defaults.thinking : choice.levels[0]!;
    warnings.push(
      `The thinking level you chose does not go with this model, so it is ${LABELS[thinking]} for now.`,
    );
  }
  return { model, thinking, warnings };
}
