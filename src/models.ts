import { createModels, createProvider, type Model, type Models } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import type { Config } from "./config.ts";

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
            reasoning: true,
            input: m.images ? ["text", "image"] : ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: m.context,
            maxTokens: Math.min(32_768, m.context),
            thinkingLevelMap: {
              off: "none",
              minimal: null,
              low: "low",
              medium: null,
              high: "high",
              xhigh: "xhigh",
            },
            compat: { supportsStore: false, supportsDeveloperRole: false, maxTokensField: "max_tokens" },
          }),
        ),
        api: openAICompletionsApi(),
      }),
    );
  return models;
}
