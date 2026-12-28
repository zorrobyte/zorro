import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { parse } from "yaml";

export interface ModelProvider {
  baseUrl: string;
  /** Name of the variable in secrets.env that holds the key. */
  key: string;
  models: { id: string; context: number; images?: boolean }[];
}

export interface Config {
  owner: string;
  timezone: string;
  port: number;
  /** "provider/model" */
  model: string;
  thinking: "off" | "low" | "high" | "xhigh";
  providers: Record<string, ModelProvider>;
  /** Options per plugin; `false` switches a plugin off. */
  plugins: Record<string, Record<string, unknown> | false>;
}

const DEFAULT_CONFIG = `owner: Ross
timezone: ${Intl.DateTimeFormat().resolvedOptions().timeZone}
port: 7800

model: qwen/qwen4-stock
thinking: low

providers:
  qwen:
    baseUrl: http://100.74.85.86:8082/v1
    key: ZORRO_QWEN_KEY
    models:
      - { id: qwen4-stock, context: 262144, images: true }

# Options per plugin. "name: false" switches one off.
plugins:
  memory:
    port: 7801
  proactive:
    settings: { reviewTimes: ["08:30", "13:00", "17:30"] }
  # web:
  #   searxng: http://127.0.0.1:8888
`;

/** Loads ~/.zorro (or ZORRO_HOME), writing a default config the first time. */
export function loadConfig(home = process.env.ZORRO_HOME ?? join(homedir(), ".zorro")) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const file = join(home, "config.yaml");
  if (!existsSync(file)) writeFileSync(file, DEFAULT_CONFIG);
  const secrets = join(home, "secrets.env");
  if (existsSync(secrets))
    for (const [name, value] of Object.entries(parseEnv(readFileSync(secrets, "utf8"))))
      process.env[name] ??= value;
  const user = parse(readFileSync(file, "utf8"));
  if (user != null && !mapping(user)) throw new Error("Expected a mapping in config.yaml");
  const config = { ...parse(DEFAULT_CONFIG), ...user } as Config;
  config.plugins ??= {};
  validate(config);
  return { home, config };
}

function mapping(value: unknown) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validate(config: Config) {
  const nonempty = (value: unknown) => typeof value === "string" && value.trim().length > 0;
  if (!nonempty(config.owner)) throw new Error("Expected an owner name");
  if (!nonempty(config.timezone)) throw new Error("Expected a timezone");
  new Intl.DateTimeFormat("en-US", { timeZone: config.timezone });
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535)
    throw new Error("Expected a port between 1 and 65535");
  if (!["off", "low", "high", "xhigh"].includes(config.thinking)) throw new Error("Invalid thinking level");
  if (!mapping(config.providers)) throw new Error("Expected provider settings");
  for (const [name, provider] of Object.entries(config.providers)) {
    if (
      !provider ||
      !nonempty(provider.key) ||
      !/^https?:\/\//i.test(provider.baseUrl) ||
      !URL.canParse(provider.baseUrl) ||
      !Array.isArray(provider.models) ||
      provider.models.some((m) => !m || !nonempty(m.id) || !Number.isSafeInteger(m.context) || m.context <= 0)
    )
      throw new Error(`Invalid provider settings for ${name}`);
  }
  const [name, ...id] = typeof config.model === "string" ? config.model.split("/") : [];
  if (
    !name ||
    !Object.hasOwn(config.providers, name) ||
    !config.providers[name]?.models.some((m) => m.id === id.join("/"))
  )
    throw new Error("Expected a configured model in provider/model format");
  if (
    !mapping(config.plugins) ||
    Object.values(config.plugins).some((value) => value !== false && !mapping(value))
  )
    throw new Error("Expected plugin options or false");
}
