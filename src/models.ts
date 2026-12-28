import { createModels, createProvider, type Model, type Models } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { type Config, type ModelCost, type ModelSettings, thinkingLevelsOf } from "./config.ts";

/** Every price filled in, in US dollars per million tokens. */
export type Rates = Required<ModelCost>;

export const ratesOf = ({ input, output, cacheRead = input, cacheWrite = input }: ModelCost): Rates => ({
  input,
  output,
  cacheRead,
  cacheWrite,
});

/** Pi has no word for an unknown price, so it counts as zero there. The config still tells the two apart. */
const UNPRICED: Rates = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** What Pi sends for each level, and null for those the model does not take. */
function thinking(settings: ModelSettings) {
  if (settings.reasoning === false) return { reasoning: false };
  const levels = thinkingLevelsOf(settings);
  return {
    reasoning: true,
    thinkingLevelMap: {
      off: levels.includes("off") ? "none" : null,
      minimal: null,
      low: levels.includes("low") ? "low" : null,
      medium: null,
      high: levels.includes("high") ? "high" : null,
      xhigh: levels.includes("xhigh") ? "xhigh" : null,
    },
  };
}

/** Every configured OpenAI-compatible server as a pi-ai provider. */
export function buildModels(config: Config): Models {
  const models = createModels();
  for (const [id, provider] of Object.entries(config.providers))
    models.setProvider(
      createProvider({
        id,
        name: id,
        baseUrl: provider.baseUrl,
        auth: {
          apiKey: { name: id, resolve: async () => ({ auth: { apiKey: process.env[provider.key] ?? "" } }) },
        },
        models: provider.models.map(
          (m): Model<"openai-completions"> => ({
            id: m.id,
            name: m.id,
            api: "openai-completions",
            provider: id,
            baseUrl: provider.baseUrl,
            ...thinking(m),
            input: m.images ? ["text", "image"] : ["text"],
            cost: m.cost ? ratesOf(m.cost) : { ...UNPRICED },
            contextWindow: m.context,
            maxTokens: m.maxOutput ?? Math.min(32_768, m.context),
            compat: { supportsStore: false, supportsDeveloperRole: false, maxTokensField: "max_tokens" },
          }),
        ),
        api: openAICompletionsApi(),
      }),
    );
  return models;
}
