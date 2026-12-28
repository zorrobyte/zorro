import { Buffer } from "node:buffer";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export const MAX_COMMAND_BYTES = 8_192;
export const MAX_CONSEQUENCES_BYTES = 2_000;
export const DEFAULT_TIMEOUT_MS = 30_000;
export const MAX_TIMEOUT_MS = 300_000;
export const DEFAULT_OUTPUT_BYTES = 8_192;
const MAX_OUTPUT_BYTES = 32_768;
const MAX_MACHINES = 16;
const MAX_COMMANDS = 32;

export type Platform = "macos" | "linux" | "windows";
export type Command = {
  id: string;
  label: string;
  command: string;
  consequences: string;
  timeoutMs: number;
};
type MachinePolicy = {
  id: string;
  label: string;
  platform: Platform;
  allowOneOff: boolean;
  allowScheduled: boolean;
  commands: Command[];
  timeoutMs: number;
  maxOutputBytes: number;
};
export type Machine = MachinePolicy &
  (
    | {
        transport: "ssh";
        host: string;
        user: string;
        port: number;
        identityFile?: string;
        knownHostsFile: string;
      }
    | { transport: "local"; platform: "macos" | "linux" }
  );
export type Settings = { enabled: boolean; machines: Machine[]; problem?: string };

type Mapping = Record<string, unknown>;
const settingId = /^[a-z0-9][a-z0-9_-]{0,47}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: Reject controls that can conceal the approved command.
const hidden = /[\x00-\x08\x0B-\x1F\x7F-\x9F\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/u;

export const isId = (value: unknown): value is string => typeof value === "string" && settingId.test(value);

const text = (value: unknown, bytes: number): value is string =>
  typeof value === "string" &&
  value.trim().length > 0 &&
  value.isWellFormed() &&
  Buffer.byteLength(value) <= bytes &&
  !hidden.test(value);

export const isCommand = (value: unknown): value is string => text(value, MAX_COMMAND_BYTES);
export const isConsequences = (value: unknown): value is string => text(value, MAX_CONSEQUENCES_BYTES);

function requireValue(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const object = (value: unknown): value is Mapping =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function keys(value: Mapping, allowed: readonly string[], field: string) {
  requireValue(
    Object.keys(value).every((key) => allowed.includes(key)),
    `${field} has an unknown setting.`,
  );
}

function label(value: unknown, field: string): string {
  requireValue(text(value, 120) && !/[\n\t]/.test(value), `${field} must be a single line of text.`);
  return value;
}

function number(value: unknown, min: number, max: number, fallback: number, field: string): number {
  if (value === undefined) return fallback;
  requireValue(
    typeof value === "number" && Number.isInteger(value) && value >= min && value <= max,
    `${field} must be a whole number between ${min} and ${max}.`,
  );
  return value;
}

function flag(value: unknown, field: string): boolean {
  requireValue(value === undefined || typeof value === "boolean", `${field} must be true or false.`);
  return value === true;
}

function path(value: unknown, field: string): string {
  // OpenSSH expands percent and environment tokens in these paths.
  requireValue(
    text(value, 2_048) && isAbsolute(value) && !/[%$\n\t]/.test(value),
    `${field} must be an absolute path without expansion tokens.`,
  );
  return value;
}

function commands(value: unknown, timeoutMs: number, field: string): Command[] {
  if (value === undefined) return [];
  requireValue(
    Array.isArray(value) && value.length <= MAX_COMMANDS,
    `${field} must list at most ${MAX_COMMANDS} commands.`,
  );
  const ids = new Set<string>();
  return value.map((entry: unknown, index) => {
    const item = `${field}[${index}]`;
    requireValue(object(entry), `${item} must be an object.`);
    keys(entry, ["id", "label", "command", "consequences", "timeoutMs"], item);
    requireValue(isId(entry.id) && !ids.has(entry.id), `${item}.id must be a unique lowercase identifier.`);
    requireValue(isCommand(entry.command), `${item}.command must be valid command text.`);
    requireValue(isConsequences(entry.consequences), `${item}.consequences must describe the effects.`);
    ids.add(entry.id);
    return {
      id: entry.id,
      label: label(entry.label, `${item}.label`),
      command: entry.command,
      consequences: entry.consequences,
      timeoutMs: number(entry.timeoutMs, 100, timeoutMs, timeoutMs, `${item}.timeoutMs`),
    };
  });
}

function hostName(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 253) return false;
  if (isIP(value)) return !value.includes("%");
  return value
    .replace(/\.$/, "")
    .split(".")
    .every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part));
}

const common = [
  "id",
  "label",
  "platform",
  "transport",
  "allowOneOff",
  "allowScheduled",
  "commands",
  "timeoutMs",
  "maxOutputBytes",
];
const ssh = ["host", "user", "port", "identityFile", "knownHostsFile"];

function readMachine(value: unknown, index: number, hostPlatform: NodeJS.Platform): Machine {
  const field = `machines[${index}]`;
  requireValue(object(value), `${field} must be an object.`);
  const { id, platform, transport } = value;
  requireValue(isId(id), `${field}.id must be a lowercase identifier.`);
  requireValue(
    platform === "macos" || platform === "linux" || platform === "windows",
    `${field}.platform must be macos, linux or windows.`,
  );
  requireValue(transport === "ssh" || transport === "local", `${field}.transport must be ssh or local.`);
  keys(value, transport === "ssh" ? [...common, ...ssh] : common, field);
  const timeoutMs = number(value.timeoutMs, 100, MAX_TIMEOUT_MS, DEFAULT_TIMEOUT_MS, `${field}.timeoutMs`);
  const policy: MachinePolicy = {
    id,
    label: label(value.label, `${field}.label`),
    platform,
    allowOneOff: flag(value.allowOneOff, `${field}.allowOneOff`),
    allowScheduled: flag(value.allowScheduled, `${field}.allowScheduled`),
    commands: commands(value.commands, timeoutMs, `${field}.commands`),
    timeoutMs,
    maxOutputBytes: number(
      value.maxOutputBytes,
      128,
      MAX_OUTPUT_BYTES,
      DEFAULT_OUTPUT_BYTES,
      `${field}.maxOutputBytes`,
    ),
  };
  if (transport === "local") {
    requireValue(
      (platform === "macos" && hostPlatform === "darwin") ||
        (platform === "linux" && hostPlatform === "linux"),
      `${field} must match the macOS or Linux backend for local transport.`,
    );
    return { ...policy, transport, platform };
  }
  requireValue(hostName(value.host), `${field}.host must be a direct DNS name or an IP address.`);
  requireValue(
    typeof value.user === "string" && /^[a-z0-9_][a-z0-9_@.\\-]{0,127}$/i.test(value.user),
    `${field}.user must be an SSH account name.`,
  );
  return {
    ...policy,
    transport,
    host: value.host,
    user: value.user,
    port: number(value.port, 1, 65_535, 22, `${field}.port`),
    ...(value.identityFile === undefined
      ? {}
      : { identityFile: path(value.identityFile, `${field}.identityFile`) }),
    knownHostsFile: path(
      value.knownHostsFile === undefined ? join(homedir(), ".ssh", "known_hosts") : value.knownHostsFile,
      `${field}.knownHostsFile`,
    ),
  };
}

export function readSettings(options: Mapping, hostPlatform = process.platform): Settings {
  const off = { enabled: false, machines: [] };
  if (options.enabled === undefined || options.enabled === false) return off;
  try {
    requireValue(options.enabled === true, "machines.enabled must be true or false.");
    keys(options, ["enabled", "machines"], "machines");
    requireValue(
      Array.isArray(options.machines) &&
        options.machines.length > 0 &&
        options.machines.length <= MAX_MACHINES,
      `machines.machines must list between 1 and ${MAX_MACHINES} machines.`,
    );
    const entries = options.machines.map((value, index) => readMachine(value, index, hostPlatform));
    requireValue(new Set(entries.map(({ id }) => id)).size === entries.length, "Machine IDs must be unique.");
    requireValue(
      entries.filter(({ transport }) => transport === "local").length <= 1,
      "Only one local machine may be configured.",
    );
    return { enabled: true, machines: entries };
  } catch (error) {
    return {
      ...off,
      problem: error instanceof Error ? error.message : "Machine settings could not be read.",
    };
  }
}

export function displayTarget(machine: Machine): string {
  if (machine.transport === "local")
    return machine.platform === "macos" ? "This Mac (local)" : "This Linux host (local)";
  const host = isIP(machine.host) === 6 ? `[${machine.host}]` : machine.host;
  return `${machine.user}@${host}:${machine.port}`;
}
