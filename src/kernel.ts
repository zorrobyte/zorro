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
import { clientPages } from "./server.ts";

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

/**
 * The web client's files for the combined service. An API-only backend has none and never looks for them, so app/ need
 * not be installed there. Keep this import dynamic: it is the backend's only reference to app/.
 */
async function loadClient(): Promise<Record<string, () => Response>> {
  if (process.env.ZORRO_API_ONLY === "1") return {};
  try {
    return (await import("../app/assets.ts")).clientRoutes();
  } catch (cause) {
    throw new Error("Could not load the web client from app/. Set ZORRO_API_ONLY=1 to run without it.", {
      cause,
    });
  }
}

export async function openZorro(options: {
  config: Config;
  home: string;
  models: Models;
  plugins: Record<string, Plugin>;
  persona: string;
}) {
  const { config, home } = options;
  // First, so that a missing client stops the start before anything is open.
  const pages = await loadClient();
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
  let conversationQueue = Promise.resolve();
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
      const pending = conversationQueue.then(async () => {
        if (!name || Object.hasOwn(Object.prototype, name)) throw new Error("Invalid conversation name");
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
      });
      conversationQueue = pending.then(
        () => {},
        () => {},
      );
      return pending;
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
  const started: PluginParts[] = [];
  let closing: Promise<void> | undefined;
  async function shutdown() {
    const errors: unknown[] = [];
    for (const part of started.reverse()) {
      try {
        await part.stop?.();
      } catch (error) {
        errors.push(error);
      }
    }
    await harness?.close(ctx);
    if (errors.length) throw new AggregateError(errors, "Plugin shutdown failed");
  }
  const close = () => (closing ??= shutdown());
  try {
    main = await harness.root(ctx, { agent });
    await main.configure(agent, ctx);
    for (const part of parts) {
      started.push(part);
      await part.start?.();
    }
    harness.resume();
  } catch (error) {
    await close().catch((cleanup) => console.error("Startup cleanup failed", cleanup));
    throw error;
  }

  const routes = Object.assign({}, ...parts.map((part) => part.routes ?? {})) as NonNullable<
    PluginParts["routes"]
  >;
  const serves = (path: string) => Object.hasOwn(routes, `GET ${path}`);
  const client = clientPages(pages, serves);
  return {
    zorro,
    /** Settles when the harness has closed; a storage error closes it by itself. */
    closed: harness.closed,
    fetch: (request: Request) => {
      const { pathname } = new URL(request.url);
      const route = routes[`${request.method} ${pathname}`];
      if (route) return route(request);
      // HEAD only tells whether a page is there. Its handler does not run, so asking costs nothing.
      if (request.method === "HEAD" && serves(pathname)) return new Response(null);
      return client(request) ?? new Response("Not found", { status: 404 });
    },
    close,
  };
}
