import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { parse } from "yaml";

const THINKING_LEVELS = ["off", "low", "high", "xhigh"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

/** US dollars per million tokens. Cached tokens cost the same as other input unless they have a price of their own. */
export interface ModelCost {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export interface ModelSettings {
  id: string;
  context: number;
  images?: boolean;
  /** `false` for a model that cannot think. */
  reasoning?: boolean;
  /** The most tokens of one answer. */
  maxOutput?: number;
  /** The levels the server accepts. All of them when absent. */
  thinkingLevels?: ThinkingLevel[];
  /** Absent means that the price is not known, which is not the same as free. */
  cost?: ModelCost;
  /** The owner's own labels. */
  tags?: string[];
}

export interface ModelProvider {
  baseUrl: string;
  /** Name of the variable in secrets.env that holds the key. */
  key: string;
  models: ModelSettings[];
}

export interface Config {
  owner: string;
  timezone: string;
  port: number;
  /** "provider/model" */
  model: string;
  thinking: ThinkingLevel;
  providers: Record<string, ModelProvider>;
  /** Options per plugin; `false` switches a plugin off. */
  plugins: Record<string, Record<string, unknown> | false>;
}

const DEFAULT_CONFIG = `owner: Owner
timezone: ${Intl.DateTimeFormat().resolvedOptions().timeZone}
port: 7800

model: local/your-model-id
thinking: low

# Any OpenAI-compatible server. "key" is the name of a variable in secrets.env, never the key itself.
providers:
  local:
    baseUrl: http://127.0.0.1:8000/v1
    key: ZORRO_MODEL_KEY
    models:
      - { id: your-model-id, context: 131072 }
      # Optional for each model:
      #   images: true
      #   reasoning: false
      #   maxOutput: 8192
      #   thinkingLevels: [off, low, high]
      #   cost: { input: 0, output: 0 }    # US dollars per million tokens
      #   tags: [local]

# Options per plugin. "name: false" switches one off.
plugins:
  memory:
    port: 7801
  proactive:
    settings: { reviewTimes: ["08:30", "13:00", "17:30"] }
  # web:
  #   searxng: http://127.0.0.1:8888
`;

/** What a config with providers but no model used to mean. It still does, if that model is configured. */
const EARLIER_DEFAULT = "qwen/qwen4-stock";

/** Loads ~/.zorro (or ZORRO_HOME), writing a default config the first time. */
export function loadConfig(home = process.env.ZORRO_HOME ?? join(homedir(), ".zorro")) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const file = join(home, "config.yaml");
  if (!existsSync(file)) writeFileSync(file, DEFAULT_CONFIG);
  const secrets = join(home, "secrets.env");
  if (existsSync(secrets))
    for (const [name, value] of Object.entries(parseEnv(readFileSync(secrets, "utf8"))))
      process.env[name] ??= value;
  const user = readYaml(file);
  if (user != null && !mapping(user)) throw new Error("Expected a mapping in config.yaml");
  const config = { ...parse(DEFAULT_CONFIG), ...user } as Config;
  config.plugins ??= {};
  validate(config);

  if (user?.providers !== undefined && user.model === undefined) config.model = impliedModel(config);
  const model = findModel(config, config.model);
  if (!model) throw new Error("Expected a configured model in provider/model format");
  const levels = thinkingLevelsOf(model);
  if (!levels.includes(config.thinking)) {
    if (user?.thinking !== undefined)
      throw new Error(`The model does not support this thinking level. Choose from: ${levels.join(", ")}`);
    config.thinking = levels[0]!;
  }
  for (const { key, providers } of sharedKeys(config))
    console.warn(
      `config.yaml: ${providers.join(" and ")} are different servers but both get ${key}. Give each a key of its own.`,
    );
  return { home, config };
}

/** The settings of "provider/model". */
export function findModel(
  { providers }: Pick<Config, "providers">,
  name: unknown,
): ModelSettings | undefined {
  if (typeof name !== "string") return undefined;
  const slash = name.indexOf("/");
  const provider = name.slice(0, Math.max(slash, 0));
  return Object.hasOwn(providers, provider)
    ? providers[provider]!.models.find(({ id }) => id === name.slice(slash + 1))
    : undefined;
}

export const thinkingLevelsOf = ({ reasoning, thinkingLevels }: ModelSettings): readonly ThinkingLevel[] =>
  reasoning === false ? ["off"] : (thinkingLevels ?? THINKING_LEVELS);

/** Keys that more than one server gets to see. */
export function sharedKeys({ providers }: Pick<Config, "providers">) {
  const uses = new Map<string, { names: string[]; origins: Set<string> }>();
  for (const [name, { key, baseUrl }] of Object.entries(providers)) {
    const use = uses.get(key) ?? { names: [], origins: new Set() };
    use.names.push(name);
    use.origins.add(new URL(baseUrl).origin);
    uses.set(key, use);
  }
  return [...uses].flatMap(([key, { names, origins }]) =>
    origins.size > 1 ? [{ key, providers: names }] : [],
  );
}

/** The model of a config that names providers but no model. */
function impliedModel(config: Config): string {
  if (findModel(config, EARLIER_DEFAULT)) return EARLIER_DEFAULT;
  const all = Object.entries(config.providers).flatMap(([name, { models }]) =>
    models.map(({ id }) => `${name}/${id}`),
  );
  if (all.length !== 1) throw new Error("Set model in config.yaml, in provider/model format");
  return all[0]!;
}

/** The parser's own errors quote the file, which may hold a key someone pasted there. */
function readYaml(file: string) {
  try {
    return parse(readFileSync(file, "utf8"));
  } catch (error) {
    const line = (error as { linePos?: { line: number }[] }).linePos?.[0]?.line;
    throw new Error(`config.yaml is not valid YAML${line ? `, see line ${line}` : ""}`);
  }
}

function mapping(value: unknown) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const nonempty = (value: unknown) => typeof value === "string" && value.trim().length > 0;
const count = (value: unknown) => Number.isSafeInteger(value) && (value as number) > 0;
const flag = (value: unknown) => value === undefined || typeof value === "boolean";
const price = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0;

/** What is wrong with a model, without quoting it. */
function modelProblem(model: ModelSettings): string | undefined {
  if (!mapping(model) || !nonempty(model.id)) return "needs an id";
  if (!count(model.context)) return "needs a context in tokens";
  if (!flag(model.images)) return "images must be true or false";
  if (!flag(model.reasoning)) return "reasoning must be true or false";
  if (model.maxOutput !== undefined && (!count(model.maxOutput) || model.maxOutput > model.context))
    return "maxOutput must be a positive whole number, at most the context";
  const levels = model.thinkingLevels;
  if (levels !== undefined) {
    if (!Array.isArray(levels) || !levels.length || levels.some((level) => !THINKING_LEVELS.includes(level)))
      return `thinkingLevels must list some of ${THINKING_LEVELS.join(", ")}`;
    if (model.reasoning === false && levels.some((level) => level !== "off"))
      return "thinkingLevels do not go with reasoning: false";
  }
  if (model.cost !== undefined) {
    const { cost } = model;
    const known = ["input", "output", "cacheRead", "cacheWrite"];
    if (
      !mapping(cost) ||
      !price(cost.input) ||
      !price(cost.output) ||
      Object.entries(cost).some(([name, value]) => !known.includes(name) || !price(value))
    )
      return "cost needs input and output, and may have cacheRead and cacheWrite, in dollars per million tokens";
  }
  if (model.tags !== undefined && (!Array.isArray(model.tags) || !model.tags.every(nonempty)))
    return "tags must be a list of words";
  return undefined;
}

/** What is wrong with a provider, without quoting it: a key or password may have ended up in the wrong place. */
function providerProblem(provider: ModelProvider): string | undefined {
  if (!mapping(provider)) return "expected a mapping";
  if (typeof provider.key !== "string" || !/^[A-Za-z_]\w*$/.test(provider.key))
    return "key must be the name of a variable in secrets.env";
  if (
    typeof provider.baseUrl !== "string" ||
    // Neither a user name or password, nor a query or fragment.
    !/^https?:\/\/[^\s/?#@\\]+(?:\/[^\s?#\\]*)?$/i.test(provider.baseUrl) ||
    !URL.canParse(provider.baseUrl)
  )
    return "baseUrl must be a plain http or https address, without a password or query";
  if (!Array.isArray(provider.models)) return "models must be a list";
  for (const [index, model] of provider.models.entries()) {
    const problem = modelProblem(model);
    if (problem) return `model ${index + 1}: ${problem}`;
  }
  return undefined;
}

function validate(config: Config) {
  if (!nonempty(config.owner)) throw new Error("Expected an owner name");
  if (!nonempty(config.timezone)) throw new Error("Expected a timezone");
  new Intl.DateTimeFormat("en-US", { timeZone: config.timezone });
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535)
    throw new Error("Expected a port between 1 and 65535");
  if (!THINKING_LEVELS.includes(config.thinking)) throw new Error("Invalid thinking level");
  if (!mapping(config.providers)) throw new Error("Expected provider settings");
  for (const [name, provider] of Object.entries(config.providers)) {
    const problem = providerProblem(provider);
    if (problem) throw new Error(`Invalid provider settings for ${name}: ${problem}`);
  }
  if (
    !mapping(config.plugins) ||
    Object.values(config.plugins).some((value) => value !== false && !mapping(value))
  )
    throw new Error("Expected plugin options or false");
}
