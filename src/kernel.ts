import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import {
  type AgentChange,
  type Conversation,
  createRegistry,
  defineDoc,
  type Extension,
  Harness,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { Config } from "./config.ts";
import type { Plugin, PluginParts, Zorro } from "./plugin.ts";

const Conversations = defineDoc<{ ids: Record<string, number> }>({
  kind: "zorro.conversations",
  version: 1,
  scope: "session",
  initial: () => ({ ids: {} }),
  checkpointWhen: () => true,
});

/** Every folder in plugins/ with an index.ts, except those config switches off. */
export async function findPlugins(config: Config, dir = join(import.meta.dirname, "../plugins")) {
  const found: Record<string, Plugin> = {};
  for (const name of readdirSync(dir).sort())
    if (config.plugins[name] !== false && existsSync(join(dir, name, "index.ts")))
      found[name] = (await import(join(dir, name, "index.ts"))).default;
  return found;
}

export async function openZorro(options: {
  config: Config;
  home: string;
  models: Models;
  plugins: Record<string, Plugin>;
  persona: string;
}) {
  const { config, home } = options;
  const ctx = BACKGROUND_CONTEXT;
  const registry = createRegistry();
  const shared: Extension[] = [];
  const parts: PluginParts[] = [];
  let harness: Harness | undefined;
  let main: Conversation | undefined;

  const opened = <T>(value: T | undefined): T => {
    if (value === undefined) throw new Error("Not open yet: use this from start(), a tool or a hook");
    return value;
  };
  const zorro: Zorro = {
    config,
    home,
    ctx,
    services: {},
    get harness() {
      return opened(harness);
    },
    get main() {
      return opened(main);
    },
    now: () =>
      new Date().toLocaleString("en-US", {
        timeZone: config.timezone,
        weekday: "short",
        year: "numeric",
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      }),
    message: (text, source) => ({
      type: "input",
      content: `[${zorro.now()}] ${text}`,
      entry: { kind: "zorro.message", data: { text, source, at: Date.now() } },
    }),
    async conversation(name, agent?: AgentChange) {
      const known = (await zorro.harness.snapshot(Conversations, ctx))?.ids[name];
      const existing = known && (await zorro.harness.conversation(known as Conversation["id"], ctx));
      if (existing) {
        if (agent) await existing.configure(agent, ctx);
        return existing;
      }
      return zorro.harness.createConversation(
        {
          ownership: { kind: "ownerless" },
          agent,
          init: async (tx, id) => {
            (await tx.doc(Conversations)).ids[name] = id;
          },
        },
        ctx,
      );
    },
    log: (plugin, message) => console.log(`${new Date().toISOString()} ${plugin}: ${message}`),
  };

  for (const [name, plugin] of Object.entries(options.plugins)) {
    const made = await plugin(zorro, config.plugins[name] || {});
    parts.push(made);
    if (made.extension) {
      const extension = { ...made.extension, name };
      registry.install(extension);
      shared.push(extension);
    }
    if (made.privateExtension) registry.install(made.privateExtension);
  }

  harness = await Harness.open(
    await openNodeSqliteStorage(join(home, "zorro.sqlite")),
    {
      models: options.models,
      registry,
      settings: { extensions: shared, steeringMode: "all", afterFailedRun: "continue" },
      identity: { attribution: null },
      onReport: (report) => zorro.log("harness", `${report.kind}: ${String(report.error)}`),
    },
    ctx,
  );
  const slash = config.model.indexOf("/");
  const agent: AgentChange = {
    model: { provider: config.model.slice(0, slash), modelId: config.model.slice(slash + 1) },
    thinkingLevel: config.thinking,
    instructions: options.persona,
  };
  main = await harness.root(ctx, { agent });
  await main.configure(agent, ctx);
  for (const part of parts) await part.start?.();
  harness.resume();

  const routes = Object.assign({}, ...parts.map((part) => part.routes ?? {})) as NonNullable<
    PluginParts["routes"]
  >;
  return {
    zorro,
    /** Settles when the harness has closed; a storage error closes it by itself. */
    closed: harness.closed,
    fetch: (request: Request) =>
      routes[`${request.method} ${new URL(request.url).pathname}`]?.(request) ??
      new Response("Not found", { status: 404 }),
    async close() {
      for (const part of [...parts].reverse()) await part.stop?.();
      await harness?.close(ctx);
    },
  };
}
