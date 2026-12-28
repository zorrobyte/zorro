/**
 * Whether the parts of Zorro work, at /status for the owner and at /status/data for programs.
 *
 * Looking only reads what is on this machine. Servers are asked when the owner chooses to check, and the latest answers
 * stay in memory for a few minutes. Nothing is stored or logged. `GET /health` still belongs to the chat plugin.
 */
import { existsSync, readdirSync } from "node:fs";
import { statfs } from "node:fs/promises";
import { join } from "node:path";
import type { Plugin } from "../../src/plugin.ts";
import { sendJson } from "../actions/json.ts";
import {
  type Checked,
  type Finding,
  memoryServer,
  modelServer,
  probe,
  type State,
  type Target,
} from "./health.ts";
import { PAGE, PAGE_POLICY } from "./page.ts";

export interface Component extends Finding {
  id: "model" | "memory" | "storage" | "disk" | "apps";
  name: string;
  /** Set up in the configuration, which does not mean that it works. */
  configured: boolean;
  /** Only for a component that was asked. */
  checkedAt?: string;
  latencyMs?: number;
}

export interface Report {
  /** The worst of the components, without the connected apps. */
  state: State;
  generatedAt: string;
  process: { uptimeSeconds: number; node: string; mode: "backend" | "combined" };
  /** Of the disk that holds Zorro's home; absent when it cannot be read. */
  disk?: { freeBytes: number; totalBytes: number };
  components: Component[];
  /** Every plugin on disk, and whether the configuration has it on. */
  capabilities: { name: string; enabled: boolean }[];
}

export interface StatusOptions {
  /** Milliseconds a server has to answer. */
  timeout?: number;
  now?: () => number;
  space?: (path: string) => Promise<{ bavail: number; blocks: number; bsize: number }>;
}

const LOW_SPACE = 1024 ** 3;
/** An older answer says nothing about now. */
const FRESH = 10 * 60_000;
const UNCHECKED: Finding = { state: "unchecked", detail: "Set up, but not checked in the last ten minutes." };

function overall(components: readonly Component[]): State {
  const states = components.filter(({ id }) => id !== "apps").map(({ state }) => state);
  // Of these, only the model can be unconfigured, and nothing works without it.
  if (states.includes("unhealthy") || states.includes("unconfigured")) return "unhealthy";
  return (["degraded", "unchecked"] as const).find((state) => states.includes(state)) ?? "healthy";
}

/** The plugin with its limits and clock; tests bring their own. */
export const createStatus =
  ({ timeout = 5_000, now = Date.now, space = (path) => statfs(path) }: StatusOptions = {}): Plugin =>
  (zorro) => {
    const { config, home, ctx } = zorro;
    const shutdown = new AbortController();
    const folder = join(import.meta.dirname, "..");
    // The rule the kernel loads plugins by. It does so once, so this is not read again.
    const capabilities = readdirSync(folder)
      .filter((name) => existsSync(join(folder, name, "index.ts")))
      .sort()
      .map((name) => ({ name, enabled: config.plugins[name] !== false }));

    /** The latest answer per server, by model for the inference server because the owner can change the model. */
    const answers = new Map<string, Checked>();
    const latest = (server: string): Finding | Checked => {
      const answer = answers.get(server);
      return answer && now() - Date.parse(answer.checkedAt) < FRESH ? answer : UNCHECKED;
    };
    const modelName = () => `model:${config.model}`;

    /** Hindsight's port, or undefined when the memory plugin is not running. */
    const memoryPort = () => {
      const options = config.plugins.memory;
      // 7801 is the memory plugin's own default.
      return options === false || !zorro.services.recall ? undefined : Number(options?.port ?? 7801);
    };

    const model = (): Component => {
      const server = modelServer(config);
      const part = { id: "model", name: `Model ${config.model}` } as const;
      if (typeof server === "string")
        return { ...part, configured: false, state: "unconfigured", detail: server };
      const name = server.separate ? `${part.name} on a separate server` : part.name;
      return { ...part, name, configured: true, ...latest(modelName()) };
    };

    const memory = (): Component => {
      const part = { id: "memory", name: "Memory (Hindsight)" } as const;
      return memoryPort() === undefined
        ? { ...part, configured: false, state: "disabled", detail: "The memory plugin is off." }
        : { ...part, configured: true, ...latest("memory") };
    };

    const storage = async (): Promise<Component> => {
      const part = { id: "storage", name: "Chat database", configured: true } as const;
      try {
        await zorro.main.entries({ order: "descending" }, 1, undefined, ctx);
        return { ...part, state: "healthy", detail: "It can be read." };
      } catch {
        return { ...part, state: "unhealthy", detail: "It cannot be read." };
      }
    };

    const disk = async (): Promise<{ part: Component; sizes?: Report["disk"] }> => {
      const part = { id: "disk", name: "Disk space", configured: true } as const;
      try {
        const { bavail, blocks, bsize } = await space(home);
        const sizes = { freeBytes: bavail * bsize, totalBytes: blocks * bsize };
        const finding: Finding =
          sizes.freeBytes < LOW_SPACE
            ? { state: "degraded", detail: "Less than 1 GB is free." }
            : { state: "healthy", detail: "There is room." };
        return { part: { ...part, ...finding }, sizes };
      } catch {
        return { part: { ...part, state: "unhealthy", detail: "The free space cannot be read." } };
      }
    };

    /** Only whether it is set up: asking Composio would mean contacting it. */
    const apps = (): Component => {
      const options = config.plugins.connections;
      const part = { id: "apps", name: "Connected apps (Composio)" } as const;
      if (options === false || !zorro.services.composio)
        return { ...part, configured: false, state: "disabled", detail: "The connections plugin is off." };
      return process.env.COMPOSIO_API_KEY?.trim() && options?.userId
        ? {
            ...part,
            configured: true,
            state: "unchecked",
            detail: "Set up. It is never contacted from here.",
          }
        : { ...part, configured: false, state: "unconfigured", detail: "Not set up. See /connections." };
    };

    const report = async (): Promise<Report> => {
      const [stored, { part, sizes }] = await Promise.all([storage(), disk()]);
      const components = [model(), memory(), stored, part, apps()];
      return {
        state: overall(components),
        generatedAt: new Date(now()).toISOString(),
        process: {
          uptimeSeconds: Math.floor(process.uptime()),
          node: process.version,
          mode: process.env.ZORRO_API_ONLY === "1" ? "backend" : "combined",
        },
        ...(sizes ? { disk: sizes } : {}),
        components,
        capabilities,
      };
    };

    const checkAll = async () => {
      const targets: [string, Target][] = [];
      const server = modelServer(config);
      if (typeof server !== "string") targets.push([modelName(), server]);
      const port = memoryPort();
      if (port !== undefined) targets.push(["memory", memoryServer(port)]);
      await Promise.all(
        targets.map(async ([name, target]) => {
          answers.set(name, await probe(target, { timeout, stop: shutdown.signal, now }));
        }),
      );
    };
    /** The check under way, which everyone who asks meanwhile shares. */
    let checking: Promise<void> | undefined;

    return {
      routes: {
        "GET /status": () =>
          new Response(PAGE, {
            headers: {
              "content-type": "text/html; charset=utf-8",
              "content-security-policy": PAGE_POLICY,
              "cache-control": "no-store",
            },
          }),
        "GET /status/data": async () => sendJson(await report()),
        // The request's body is not read: what to ask comes from the configuration alone.
        "POST /status/check": async () => {
          checking ??= checkAll().finally(() => {
            checking = undefined;
          });
          await checking;
          return sendJson(await report());
        },
      },
      async stop() {
        shutdown.abort();
        await checking;
      },
    };
  };

export default createStatus();
