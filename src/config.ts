import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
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
    everyMinutes: 60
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
    for (const line of readFileSync(secrets, "utf8").split("\n")) {
      const at = line.indexOf("=");
      if (at > 0 && !line.startsWith("#"))
        process.env[line.slice(0, at).trim()] ??= line.slice(at + 1).trim();
    }
  const config = { ...parse(DEFAULT_CONFIG), ...parse(readFileSync(file, "utf8")) } as Config;
  return { home, config: { ...config, plugins: config.plugins ?? {} } };
}
