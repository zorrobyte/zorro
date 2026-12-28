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
import { disabledContext } from "./disabled-context.ts";
import { acquireLease } from "./lease.ts";
import { createTeardown, during, STOP_DEADLINE, within } from "./lifecycle.ts";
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
      try {
        found[name] = (await import(join(dir, name, "index.ts"))).default;
      } catch (error) {
        throw during(`importing plugin ${name}`, error);
      }
  return found;
}

type Handler = NonNullable<PluginParts["routes"]>[string];
type Routes = Map<string, { plugin: string; handle: Handler }>;

/** The routes of all plugins. Two plugins on the same one are a mistake, and all such mistakes are told at once. */
function mergeRoutes(parts: Map<string, PluginParts>): Routes {
  const routes: Routes = new Map();
  const conflicts: string[] = [];
  for (const [plugin, { routes: own = {} }] of parts)
    for (const [route, handle] of Object.entries(own)) {
      const first = routes.get(route);
      if (first) conflicts.push(`${route} (${first.plugin} and ${plugin})`);
      else routes.set(route, { plugin, handle });
    }
  if (conflicts.length) throw new Error(`Plugins serve the same route: ${conflicts.join(", ")}`);
  return routes;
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
  // Hooks run in this order, and this one has to run before those of the plugins.
  const shared: Extension[] = [disabledContext];
  registry.install(disabledContext);
  const parts = new Map<string, PluginParts>();
  let routes: Routes;
  /** The same routes, but only from when every plugin has started until the first one stops. */
  let live: Routes | undefined;
  let storage: Awaited<ReturnType<typeof openNodeSqliteStorage>> | undefined;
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
    // The path has to be a route's exact key. So it cannot name another method, host or file, and nothing resolves it.
    get(path) {
      if (!live) throw new Error("Zorro is not running: use get() once every plugin has started");
      return live.get(`GET ${path}`)?.handle(new Request(`http://localhost${path}`));
    },
    log: (plugin, message) => console.log(`${new Date().toISOString()} ${plugin}: ${message}`),
  };

  // Before any plugin runs, since those may already touch the home.
  const release = acquireLease(home);
  const teardown = createTeardown();
  // Runs last. If closing fails, the database may still be in use, so the lease then stays until the process ends.
  teardown.add(async () => {
    await (harness ?? storage)?.close(ctx);
    release();
  });
  try {
    for (const [name, plugin] of Object.entries(options.plugins)) {
      try {
        const made = await plugin(zorro, config.plugins[name] || {});
        parts.set(name, made);
        teardown.add(() => made.stop?.());
        if (made.extension) {
          const extension = { ...made.extension, name };
          registry.install(extension);
          shared.push(extension);
        }
        if (made.privateExtension) registry.install(made.privateExtension);
      } catch (error) {
        throw during(`loading plugin ${name}`, error);
      }
    }
    routes = mergeRoutes(parts);
    for (const [route, { plugin }] of routes)
      if (Object.hasOwn(pages, route))
        zorro.log("kernel", `${route} comes from plugin ${plugin} instead of the web client`);

    try {
      storage = await openNodeSqliteStorage(join(home, "zorro.sqlite"));
      harness = await Harness.open(
        storage,
        {
          models: options.models,
          registry,
          settings: { extensions: shared, steeringMode: "all", afterFailedRun: "continue" },
          identity: { attribution: null },
          onReport: (report) => zorro.log("harness", `${report.kind}: ${String(report.error)}`),
        },
        ctx,
      );
    } catch (error) {
      throw during("opening zorro.sqlite", error);
    }
    const slash = config.model.indexOf("/");
    const agent: AgentChange = {
      model: { provider: config.model.slice(0, slash), modelId: config.model.slice(slash + 1) },
      thinkingLevel: config.thinking,
      instructions: options.persona,
    };
    main = await harness.root(ctx, { agent });
    await main.configure(agent, ctx);
    for (const [name, part] of parts) {
      try {
        await part.start?.();
      } catch (error) {
        throw during(`starting plugin ${name}`, error);
      }
    }
    live = routes;
    const retire = () => {
      live = undefined;
    };
    teardown.add(retire);
    harness.closed.then(retire, retire);
    harness.resume();
  } catch (error) {
    await within(teardown.run(), STOP_DEADLINE).catch((cleanup) =>
      console.error("Startup cleanup failed", cleanup),
    );
    throw error;
  }

  const serves = (path: string) => routes.has(`GET ${path}`);
  const client = clientPages(pages, serves);
  return {
    zorro,
    /** Settles when the harness has closed; a storage error closes it by itself. */
    closed: harness.closed,
    fetch: (request: Request) => {
      const { pathname } = new URL(request.url);
      const route = routes.get(`${request.method} ${pathname}`);
      if (route) return route.handle(request);
      // HEAD only tells whether a page is there. Its handler does not run, so asking costs nothing.
      if (request.method === "HEAD" && serves(pathname)) return new Response(null);
      return client(request) ?? new Response("Not found", { status: 404 });
    },
    close: teardown.run,
  };
}
