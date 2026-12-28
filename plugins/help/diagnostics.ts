/**
 * What a report can say about this installation. Every field is picked by name from the answers of the status and memory
 * plugins, so something new in those answers stays out until it is added here. The name of the model is never taken: it
 * is often a path on the owner's disk.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readJson } from "../../src/http.ts";
import type { Zorro } from "../../src/plugin.ts";
import { type Finding, memoryHealth, type State } from "../status/health.ts";
import { redactor } from "./redact.ts";

/** One line the owner can tick. The value is what ends up in the report, letter for letter. */
export interface Field {
  id: string;
  label: string;
  value: string;
}

export interface Diagnostics {
  fields: Field[];
  /** Why some fields are missing. */
  note?: string;
}

const MAX_ANSWER = 256 * 1024;

const PARTS = [
  ["model", "Model server"],
  ["memory", "Memory"],
  ["storage", "Chat database"],
  ["disk", "Disk space"],
  ["apps", "Connected apps"],
] as const;

const WORDS: Record<State, string> = {
  healthy: "Works",
  degraded: "Needs attention",
  unhealthy: "Does not work",
  unchecked: "Not checked",
  unconfigured: "Not set up",
  disabled: "Off",
};

const isState = (value: unknown): value is State => typeof value === "string" && Object.hasOwn(WORDS, value);
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : {};
const records = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? value.map(record) : [];

const MANIFEST = readFileSync(join(import.meta.dirname, "../../package.json"), "utf8");
const VERSION = record(JSON.parse(MANIFEST)).version;

/** The JSON of another plugin's page. Undefined when it is off, fails, takes too long or answers something else. */
async function ask(zorro: Zorro, path: string, timeout: number) {
  const late = Promise.withResolvers<undefined>();
  const timer = setTimeout(late.resolve, timeout, undefined);
  const answer = async () => {
    const response = await zorro.get?.(path);
    return response?.ok ? readJson(response, MAX_ANSWER) : undefined;
  };
  try {
    return await Promise.race([answer(), late.promise]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

function duration(seconds: number) {
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** Asks nothing outside this process: the status plugin only contacts the model server when the owner lets it. */
export async function diagnose(zorro: Zorro, timeout: number): Promise<Diagnostics> {
  const { config, home } = zorro;
  const redact = redactor([config.owner, home]);
  const fields: Field[] = [];
  const add = (id: string, label: string, value: string | undefined) => {
    if (value) fields.push({ id, label, value });
  };
  const addPart = (id: string, label: string, { state, detail }: Finding) =>
    add(id, label, `${WORDS[state]}. ${redact(detail)}`.trim());

  const report = await ask(zorro, "/status/data", timeout);
  add("time", "Date and time", new Date().toISOString());
  add("version", "Zorro version", typeof VERSION === "string" ? VERSION : undefined);
  add("system", "System", `${process.platform} ${process.arch}`);

  const { node, mode, uptimeSeconds } = record(report?.process);
  add("node", "Node version", typeof node === "string" && /^v\d+\.\d+\.\d+$/.test(node) ? node : undefined);
  if (mode === "backend") add("mode", "Runs as", "Separate backend");
  if (mode === "combined") add("mode", "Runs as", "Backend and web client in one process");
  if (typeof uptimeSeconds === "number" && uptimeSeconds >= 0)
    add("uptime", "Running for", duration(uptimeSeconds));
  const overall = report?.state;
  if (isState(overall)) add("overall", "Overall state", WORDS[overall]);

  const components = records(report?.components);
  for (const [id, label] of PARTS) {
    const { state, detail } = record(components.find((component) => component.id === id));
    if (isState(state)) addPart(id, label, { state, detail: typeof detail === "string" ? detail : "" });
    // Without the status plugin memory can still be asked. The words of its last error are not passed on.
    else if (id === "memory")
      addPart(
        id,
        label,
        config.plugins.memory === false
          ? { state: "disabled", detail: "The memory plugin is off." }
          : await memoryHealth(zorro.get, timeout),
      );
  }

  const plugins = (enabled: boolean) =>
    records(report?.capabilities)
      .filter((each) => each.enabled === enabled)
      .map(({ name }) => (typeof name === "string" ? redact(name) : ""))
      .filter(Boolean)
      .join(", ");
  add("on", "Plugins that are on", plugins(true));
  add("off", "Plugins that are off", plugins(false));

  return report
    ? { fields }
    : { fields, note: "The status plugin is off or did not answer, so only a few lines are available." };
}
